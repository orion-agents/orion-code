import OpenAI from 'openai';
import { Stream, _iterSSEMessages } from 'openai/core/streaming';
import { ProviderStreamIdleTimeoutError } from './provider-resilience/error-classifier';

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
          clearTimeout(idleTimer);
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
          if (data && typeof data === 'object') yield data as Item;
          idleTimer = armIdleTimer();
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
