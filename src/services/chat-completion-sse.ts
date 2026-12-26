import OpenAI from 'openai';
import { Stream, _iterSSEMessages } from 'openai/core/streaming';
import { ProviderStreamIdleTimeoutError } from './provider-resilience/error-classifier';

/**
 * A tool call as it arrives on the wire, which is not the same thing as a
 * finished tool call: every field can be absent because the provider streams
 * the name and the JSON arguments across many chunks.
 */
interface WireToolCallDelta {
  index?: number;
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: string };
}

/**
 * A streaming chunk as it actually arrives.
 *
 * The spec puts incremental output in `choices[].delta`, but several
 * OpenAI-compatible gateways also emit a complete `choices[].message` on the
 * final chunk instead — the SDK's `ChatCompletionChunk` does not model that,
 * so the shared stream collector models both wire shapes.
 */
export interface WireStreamChunk {
  id?: string;
  model?: string;
  usage?: unknown;
  end_turn?: boolean | null;
  choices?: Array<{
    delta?: {
      content?: string | null;
      /** 推理模型思考通道（DeepSeek/Qwen/GLM/Kimi 等网关惯例） */
      reasoning_content?: string | null;
      tool_calls?: WireToolCallDelta[];
    };
    message?: {
      content?: string | null;
      tool_calls?: WireToolCallDelta[];
    };
    finish_reason?: string | null;
    end_turn?: boolean | null;
  }>;
}

function hasStreamProgress(chunk: WireStreamChunk): boolean {
  const choice = chunk.choices?.[0];
  return Boolean(
    choice?.delta?.content ||
    choice?.delta?.reasoning_content ||
    choice?.message?.content ||
    choice?.delta?.tool_calls?.length ||
    choice?.message?.tool_calls?.length ||
    (typeof choice?.finish_reason === 'string' && choice.finish_reason.trim()) ||
    typeof choice?.end_turn === 'boolean' ||
    typeof chunk.end_turn === 'boolean' ||
    chunk.usage != null
  );
}

/** Keep the SDK's SSE framing while exposing the Chat Completions end marker. */
export class ChatCompletionSseStream<Chunk> extends Stream<Chunk> {
  private doneEvent = false;
  private bodyInterrupted = false;
  private idleTimeoutMs = 0;

  get sawDoneEvent(): boolean {
    return this.doneEvent;
  }

  get wasBodyInterrupted(): boolean {
    return this.bodyInterrupted;
  }

  setIdleTimeout(timeoutMs: number): void {
    this.idleTimeoutMs = timeoutMs;
  }

  static override fromSSEResponse<Item>(
    response: Response,
    controller: AbortController,
    client?: OpenAI
  ): ChatCompletionSseStream<Item> {
    let consumed = false;
    async function* chunks(): AsyncGenerator<Item> {
      if (consumed)
        throw new OpenAI.OpenAIError('Cannot iterate over a consumed completion stream.');
      consumed = true;
      let exhaustedBody = false;
      let idleExpired = false;
      const armIdleTimer = () => {
        if (stream.idleTimeoutMs <= 0) return undefined;
        return setTimeout(() => {
          if (controller.signal.aborted) return;
          idleExpired = true;
          controller.abort();
        }, stream.idleTimeoutMs);
      };
      let idleTimer = armIdleTimer();
      try {
        for await (const event of _iterSSEMessages(response, controller)) {
          const isErrorEvent = event.event === 'error';
          if (!isErrorEvent && event.data.trim() === '[DONE]') {
            stream.doneEvent = true;
            return;
          }
          let data: { error?: object } | null;
          try {
            data = JSON.parse(event.data) as typeof data;
          } catch (error) {
            if (!isErrorEvent) throw error;
            throw new OpenAI.APIError(
              undefined,
              undefined,
              'Provider sent an invalid SSE error event.',
              response.headers
            );
          }
          if (isErrorEvent || data?.error) {
            const errorBody = data?.error ?? (data && typeof data === 'object' ? data : undefined);
            throw new OpenAI.APIError(
              undefined,
              errorBody,
              'Provider sent an SSE error event.',
              response.headers
            );
          }
          if (!data || typeof data !== 'object') continue;
          const chunk = data as Item;
          const progressed = hasStreamProgress(data as WireStreamChunk);
          // A heartbeat must leave the original inactivity deadline in place.
          if (progressed) clearTimeout(idleTimer);
          yield chunk;
          if (progressed) idleTimer = armIdleTimer();
        }
        exhaustedBody = !idleExpired;
      } catch (error) {
        // Node fetch reports a broken HTTP response body as a TypeError. Keep
        // API error frames and JSON parse errors distinguishable from a reset.
        if (!idleExpired) {
          stream.bodyInterrupted = error instanceof TypeError;
          throw error;
        }
      } finally {
        clearTimeout(idleTimer);
        if (!exhaustedBody && !stream.doneEvent) controller.abort();
      }
      if (idleExpired) {
        stream.bodyInterrupted = true;
        throw new ProviderStreamIdleTimeoutError();
      }
    }
    const stream = new ChatCompletionSseStream<Item>(chunks, controller, client);
    return stream;
  }
}
