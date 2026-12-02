import { LLMService } from '../src/services/llm';
import { ProviderResilienceCoordinator } from '../src/services/provider-resilience';
import { ModelClientPool } from '../src/services/model-client-pool';
import { buildRegistry, type ProviderConfig } from '../src/services/model-registry';
import type { ReasoningCapability } from '../src/services/effort';

describe('provider fallback resilience', () => {
  it('switches the actual request model once and records exact fallback usage', async () => {
    const llm = new LLMService({
      apiKey: 'test-key',
      model: 'primary-model',
      fallbackModel: 'fallback-model',
    });
    llm.resilience = new ProviderResilienceCoordinator({
      maxTotalAttempts: 3,
      baseDelayMs: 0,
      maxDelayMs: 0,
    });

    const create = jest
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error('rate limit'), { status: 429 }))
      .mockResolvedValueOnce({
        id: 'fallback-request',
        model: 'fallback-model',
        choices: [{ message: { content: 'ok' } }],
        usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
      });
    (llm as any).client = { chat: { completions: { create } } };

    const response = await llm.chat([{ role: 'user', content: 'hello' }]);

    expect(response).toMatchObject({ content: 'ok', model: 'fallback-model' });
    expect(create.mock.calls.map(call => call[0].model)).toEqual([
      'primary-model',
      'fallback-model',
    ]);
    expect(llm.getLastRequestDiagnostics()).toMatchObject({
      fallbackTriggered: true,
      fallbackFromModel: 'primary-model',
      fallbackToModel: 'fallback-model',
      finalModel: 'fallback-model',
      usingFallback: true,
    });
  });

  it('binds fallback endpoint, output limit and effort after primary selection changes', async () => {
    const reasoningCapability: ReasoningCapability = {
      kind: 'effort-level',
      adapter: 'openai-chat-reasoning-effort',
      supportedLevels: ['high'],
      defaultLevel: 'high',
      source: 'config',
    };
    const providers: ProviderConfig[] = ['primary', 'fallback'].map(id => ({
      id,
      apiKey: `fixture-${id}`,
      baseUrl: `https://${id}.example/v1`,
      protocol: 'openai-completions',
    }));
    const built = buildRegistry({
      providers,
      defaultModel: 'one',
      fallbackModel: 'backup',
      models: [
        {
          id: 'one',
          model: 'same-wire-name',
          provider: 'primary',
          contextWindow: 32_768,
          maxOutputTokens: 512,
        },
        {
          id: 'two',
          model: 'another-wire-name',
          provider: 'primary',
          contextWindow: 65_536,
          maxOutputTokens: 768,
          reasoningCapability,
        },
        {
          id: 'backup',
          model: 'same-wire-name',
          provider: 'fallback',
          contextWindow: 64_000,
          maxOutputTokens: 1024,
          reasoningCapability,
        },
      ],
    });
    expect(built.errors).toEqual([]);
    const registry = built.registry!;
    const pool = new ModelClientPool();
    const primaryClient = pool.getClient(providers[0]);
    const fallbackClient = pool.getClient(providers[1]);
    const primaryRequest = jest
      .spyOn(primaryClient.chat.completions, 'create')
      .mockRejectedValue(Object.assign(new Error('overloaded'), { status: 529 }));
    const fallbackRequest = jest
      .spyOn(fallbackClient.chat.completions, 'create')
      .mockImplementation(
        (payload: any) =>
          (payload.stream
            ? (async function* () {
                yield {
                  id: 'stream',
                  model: 'same-wire-name',
                  choices: [{ delta: { content: 'fallback reply' }, finish_reason: 'stop' }],
                };
              })()
            : {
                model: 'same-wire-name',
                choices: [{ message: { content: 'fallback reply' }, finish_reason: 'stop' }],
              }) as never
      );

    const llm = new LLMService({ apiKey: 'fixture-primary', model: 'same-wire-name' });
    llm.resilience = new ProviderResilienceCoordinator({ maxTotalAttempts: 2 });
    pool.bindModel(llm, registry, registry.defaultProfile!, 'auto');
    expect(llm.getContextWindow()).toBe(32_768);
    await expect(llm.chat([{ role: 'user', content: 'reply once' }])).resolves.toMatchObject({
      content: 'fallback reply',
    });
    expect(llm.getLastRequestDiagnostics()).toMatchObject({
      fallbackFromProvider: 'primary',
      fallbackToProvider: 'fallback',
      finalProvider: 'fallback',
    });

    pool.bindModel(llm, registry, registry.profiles.get('two')!, 'high');
    expect(llm.getContextWindow()).toBe(65_536);
    await expect(llm.chatStream([{ role: 'user', content: 'reply once' }])).resolves.toMatchObject({
      content: 'fallback reply',
    });
    expect(primaryRequest.mock.calls.map(([params]) => [params.model, params.max_tokens])).toEqual([
      ['same-wire-name', 512],
      ['another-wire-name', 768],
    ]);
    expect(
      fallbackRequest.mock.calls.map(([params]) => [
        params.model,
        params.max_tokens,
        params.reasoning_effort,
      ])
    ).toEqual([
      ['same-wire-name', 1024, undefined],
      ['same-wire-name', 1024, 'high'],
    ]);
  });
});
