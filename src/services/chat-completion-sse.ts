import OpenAI from 'openai';
import { Stream, _iterSSEMessages } from 'openai/core/streaming';

/** Keep the SDK's SSE framing while exposing the Chat Completions end marker. */
export class ChatCompletionSseStream<Chunk> extends Stream<Chunk> {
  private doneEvent = false;
  private bodyInterrupted = false;

  get sawDoneEvent(): boolean {
    return this.doneEvent;
  }

  get wasBodyInterrupted(): boolean {
    return this.bodyInterrupted;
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
      try {
        for await (const event of _iterSSEMessages(response, controller)) {
          if (event.data.trim() === '[DONE]') {
            stream.doneEvent = true;
            return;
          }
          const data = JSON.parse(event.data) as { error?: object } | null;
          if (data?.error) {
            throw new OpenAI.APIError(undefined, data.error, undefined, response.headers);
          }
          if (data && typeof data === 'object') yield data as Item;
        }
        exhaustedBody = true;
      } catch (error) {
        // Node fetch reports a broken HTTP response body as a TypeError. Keep
        // API error frames and JSON parse errors distinguishable from a reset.
        stream.bodyInterrupted = error instanceof TypeError;
        throw error;
      } finally {
        if (!exhaustedBody && !stream.doneEvent) controller.abort();
      }
    }
    const stream = new ChatCompletionSseStream<Item>(chunks, controller, client);
    return stream;
  }
}
