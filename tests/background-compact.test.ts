import type OpenAI from 'openai';
import { query, type QueryEvent } from '../src/framework/query';
import { AutoCompact } from '../src/services/compact/auto-compact';
import { CompactCoordinator } from '../src/services/compact/coordinator';
import { canonicalMessagesFingerprint } from '../src/services/compact/fingerprint';
import { LLMService, type LLMResponse, type Message } from '../src/services/llm';
import { ProviderRequestGate } from '../src/services/provider-resilience/request-gate';
import { estimateMessagesTokens } from '../src/utils/token-estimate';

const eventLoopStep = () => new Promise<void>(resolve => setImmediate(resolve));
const summaryResponse: LLMResponse = {
  content: 'prepared summary from the selected model',
  model: 'gpt-4o',
};

function history(count = 28, width = 160): Message[] {
  return Array.from({ length: count }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    content: `History ${index} ${'x'.repeat(width)}`,
  }));
}

function deferredSummary() {
  let finish!: (response: LLMResponse) => void;
  const chat = jest.fn<ReturnType<LLMService['chat']>, Parameters<LLMService['chat']>>(
    () =>
      new Promise(resolve => {
        finish = resolve;
      })
  );
  return { chat, complete: (response = summaryResponse) => finish(response) };
}

function createAutomatic(chat: LLMService['chat'], getRevision = () => 1) {
  return new AutoCompact({
    modelId: 'gpt-4o',
    maxMessages: 6,
    preCompactThreshold: 0.68,
    backgroundSummaryTransport: () => ({ revision: getRevision(), llm: { chat } }),
  });
}

function atPressure(auto: AutoCompact, fraction: number) {
  return Math.ceil(auto.getStats().safeInputBudget * fraction);
}

describe('background compact checkpoints', () => {
  it('starts from an answer that raises context pressure before the next request', async () => {
    const provider = deferredSummary();
    const auto = createAutomatic(provider.chat);
    const historyAfterAnswer = history();
    const belowHardLimit = await auto.checkAndCompactOutcome(
      historyAfterAnswer,
      atPressure(auto, 0.72)
    );
    expect(belowHardLimit.status).toBe('not_needed');
    await eventLoopStep();
    expect(provider.chat).toHaveBeenCalledTimes(1);
    expect(auto.getStats().backgroundCompact).toMatchObject({
      state: 'preparing',
      summaryAttempts: 1,
      summaryResponses: 0,
    });
    provider.complete({
      ...summaryResponse,
      usage: { promptTokens: 300, completionTokens: 18 },
    });
    await eventLoopStep();
    expect(auto.getStats().backgroundCompact).toMatchObject({
      state: 'ready',
      summaryAttempts: 1,
      summaryResponses: 1,
      summaryRoute: 'llm',
      promptTokens: 300,
      completionTokens: 18,
    });
    const incoming: Message = { role: 'user', content: 'Read the next issue and continue.' };
    const next = await auto.checkPredictiveCompactOutcome(
      [...historyAfterAnswer, incoming],
      atPressure(auto, 0.98)
    );
    expect(next).toMatchObject({ status: 'compacted', result: { summarySource: 'llm' } });
    expect(next.messages.at(-1)).toEqual(incoming);
    expect(auto.getStats().backgroundCompact?.state).toBe('adopted');
    expect(provider.chat).toHaveBeenCalledTimes(1);
  });

  it('allows a foreground query to start during preparation and commits a fresh checkpoint after the answer', async () => {
    const provider = deferredSummary();
    const coordinator = new CompactCoordinator({
      modelId: 'gpt-4',
      backgroundSummaryTransport: () => ({ revision: 1, llm: { chat: provider.chat } }),
    });
    const auto = coordinator.getAutomatic();
    const safeBudget = auto.getStats().safeInputBudget;
    const messages = history(24, 32);
    const target = Math.floor(safeBudget * 0.73);
    messages[0].content += 'x'.repeat((target - estimateMessagesTokens(messages)) * 4);
    const rawHistoryFingerprint = canonicalMessagesFingerprint(messages);
    const chatStream = jest.fn(async () => {
      await eventLoopStep();
      expect(provider.chat).toHaveBeenCalledTimes(1);
      expect(auto.getStats().backgroundCompact?.state).toBe('preparing');
      provider.complete();
      await eventLoopStep();
      return {
        content: 'foreground answer after speculative work',
        model: 'gpt-4',
        usage: { promptTokens: Math.ceil(safeBudget * 0.97), completionTokens: 5 },
      };
    });
    const llm = { getModel: () => 'gpt-4', chatStream } as unknown as LLMService;
    const events: QueryEvent[] = [];
    for await (const event of query({
      messages,
      tools: [],
      toolExecutor: () => Promise.resolve(''),
      llm,
      compactCoordinator: coordinator,
    }))
      events.push(event);

    const completed = events.find(event => event.type === 'complete');
    expect(completed).toMatchObject({
      content: 'foreground answer after speculative work',
      stats: { finishReason: 'completed', llmRequests: 1 },
      compact: { summary: { source: 'llm', text: summaryResponse.content } },
    });
    if (completed?.type !== 'complete' || !completed.compact) throw new Error('Missing compact.');
    expect(canonicalMessagesFingerprint(completed.compact.uncompactedHistory.slice(0, -1))).toBe(
      rawHistoryFingerprint
    );
    expect(completed.compact.modelHistory.at(-1)?.content).toBe(completed.content);
    expect(
      completed.compact.diagnostics.some(item => item.code === 'background_summary_reused')
    ).toBe(true);
    expect(chatStream).toHaveBeenCalledTimes(1);
  });

  it('prepares once without blocking and adopts only its prefix with the complete new tool group', async () => {
    const provider = deferredSummary();
    const auto = createAutomatic(provider.chat);
    const seed = history();
    const started = await auto.checkPredictiveCompactOutcome(seed, atPressure(auto, 0.7));
    expect(started).toMatchObject({ status: 'not_needed', messages: seed });
    await eventLoopStep();
    const duplicate = await auto.checkPredictiveCompactOutcome(seed, atPressure(auto, 0.75));
    expect(duplicate.status).toBe('not_needed');
    expect(provider.chat).toHaveBeenCalledTimes(1);
    expect(auto.getStats().backgroundCompact).toMatchObject({ state: 'preparing' });

    provider.complete();
    await eventLoopStep();
    expect(auto.getStats().backgroundCompact).toMatchObject({ state: 'ready' });

    const suffix: Message[] = [
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          {
            type: 'function',
            id: 'read-1',
            function: { name: 'read_file', arguments: '{}' },
          },
        ],
      },
      { role: 'tool', content: 'verified new evidence', tool_call_id: 'read-1' },
      { role: 'assistant', content: 'new answer' },
    ];
    const before = canonicalMessagesFingerprint(seed);
    const result = await auto.checkPredictiveCompactOutcome(
      [...seed, ...suffix],
      atPressure(auto, 1)
    );
    expect(result.status).toBe('compacted');
    if (result.status !== 'compacted') throw new Error('Expected compacted history.');
    expect(result.messages.slice(-suffix.length)).toEqual(suffix);
    expect(result.result.semanticSummary.coverage.groupIds).toEqual(
      result.result.plan.evictedGroups.map(group => group.id)
    );
    expect(result.result.summary).toBe(summaryResponse.content);
    expect(result.result.diagnostics.map(item => item.code)).toContain('background_summary_reused');
    expect(auto.getStats().backgroundCompact?.state).toBe('adopted');
    expect(canonicalMessagesFingerprint(seed)).toBe(before);
  });

  it.each(['history', 'auth'] as const)(
    'discards an incompatible %s and uses current data',
    async change => {
      const provider = deferredSummary();
      let revision = 1;
      const auto = createAutomatic(provider.chat, () => revision);
      const seed = history();
      await auto.checkPredictiveCompactOutcome(seed, atPressure(auto, 0.7));
      await eventLoopStep();
      provider.complete();
      await eventLoopStep();
      const changed =
        change === 'history'
          ? [{ ...seed[0], content: seed[0].content.replace(/x/g, 'y') }, ...seed.slice(1)]
          : seed;
      if (change === 'auth') revision++;
      const result = await auto.checkPredictiveCompactOutcome(changed, atPressure(auto, 1));
      expect(result.status).toBe('compacted');
      if (result.status !== 'compacted') throw new Error('Expected local compaction.');
      expect(result.result.summary).not.toBe(summaryResponse.content);
      expect(result.result.summarySource).toBe('heuristic');
      expect(auto.getStats().backgroundCompact).toMatchObject({
        state: 'foreground',
        reason: 'source_changed',
      });
      expect(provider.chat).toHaveBeenCalledTimes(1);
    }
  );

  it('cancels speculative work at the foreground boundary and retains the pending turn', async () => {
    const provider = deferredSummary();
    const auto = createAutomatic(provider.chat);
    const seed = history();
    await auto.checkPredictiveCompactOutcome(seed, atPressure(auto, 0.7));
    await eventLoopStep();
    const providerSignal = provider.chat.mock.calls[0]?.[2]?.abortSignal;
    const pending: Message = { role: 'user', content: 'pending user task' };
    const result = await auto.checkAndCompactOutcome([...seed, pending], atPressure(auto, 1));
    expect(result.status).toBe('compacted');
    expect(result.messages.at(-1)).toEqual(pending);
    expect(providerSignal?.aborted).toBe(true);
    provider.complete();
    await eventLoopStep();
    expect(auto.getStats().backgroundCompact).toMatchObject({
      state: 'foreground',
      reason: 'foreground_required',
    });
  });

  it('invalidates optimistic results when assembled context has inadequate headroom', async () => {
    const provider = deferredSummary();
    const auto = createAutomatic(provider.chat);
    const seed = history();
    await auto.checkPredictiveCompactOutcome(seed, atPressure(auto, 0.7));
    await eventLoopStep();
    provider.complete();
    await eventLoopStep();
    const result = await auto.checkPredictiveCompactOutcome(seed, atPressure(auto, 1), compacted =>
      compacted.summary === summaryResponse.content
        ? {
            valid: false,
            code: 'no_headroom',
            message: 'assembled prompt too large',
            observedTokens: 110_000,
            targetTokens: 70_000,
          }
        : { valid: true, observedTokens: 20, targetTokens: 70_000 }
    );
    expect(result.status).toBe('compacted');
    expect(auto.getStats().backgroundCompact).toMatchObject({
      state: 'foreground',
      reason: 'candidate_revalidation',
    });
  });

  it('uses a bounded local summary for long histories and permits compatible manual reuse', async () => {
    const chat = jest.fn<ReturnType<LLMService['chat']>, Parameters<LLMService['chat']>>();
    const compact = new CompactCoordinator({
      modelId: 'gpt-4o',
      backgroundSummaryTransport: () => ({ revision: 1, llm: { chat } }),
    });
    const auto = compact.getAutomatic();
    const seed = history(396, 900);
    await auto.checkPredictiveCompactOutcome(seed, atPressure(auto, 0.7));
    await eventLoopStep();
    expect(auto.getStats().backgroundCompact).toMatchObject({ state: 'ready' });
    const manual = await compact.compactManual(seed, 20);
    expect(chat).not.toHaveBeenCalled();
    expect(manual.diagnostics.map(entry => entry.code)).toEqual(
      expect.arrayContaining(['llm_summary_budget', 'background_summary_reused'])
    );
    expect(manual.semanticSummary.coverage.groupCount).toBe(376);
    expect(manual.messages.at(-1)).toEqual(seed.at(-1));
  });

  it('keeps a focused manual request on the provider route within a single summary attempt', async () => {
    const chat = jest.fn(async () => summaryResponse);
    const compact = new CompactCoordinator({
      modelId: 'gpt-4o',
      backgroundSummaryTransport: () => ({ revision: 1, llm: { chat } }),
    });
    const manual = await compact.compactManual(history(), 6, 'Keep verification failures');
    expect(chat).toHaveBeenCalledTimes(1);
    expect(chat).toHaveBeenCalledWith(
      [{ role: 'user', content: expect.stringContaining('Keep verification failures') }],
      undefined,
      { abortSignal: expect.any(AbortSignal) }
    );
    expect(manual.summarySource).toBe('llm');
    expect(manual.summary).toContain(summaryResponse.content);
    expect(manual.semanticSummary.requestedFocus).toBe('Keep verification failures');
  });

  it('falls back locally when the manual summary deadline expires', async () => {
    const timer = new AbortController();
    const timeout = jest.spyOn(AbortSignal, 'timeout').mockReturnValue(timer.signal);
    const chat = jest.fn(async () => {
      timer.abort();
      throw new Error('summary deadline');
    });
    const compact = new CompactCoordinator({
      modelId: 'gpt-4o',
      backgroundSummaryTransport: () => ({ revision: 1, llm: { chat } }),
    });
    try {
      const result = await compact.compactManual(history(), 6, 'Keep verification failures');
      expect(timeout).toHaveBeenCalledWith(8_000);
      expect(result.summarySource).toBe('heuristic');
      expect(result.diagnostics[0]?.code).toBe('deterministic_projection');
      expect(compact.getAutomatic().getStats().backgroundCompact?.reason).toBe('summary_timeout');
    } finally {
      timeout.mockRestore();
    }
  });

  it('cancels on turn abort, policy or model switch, and session shutdown', async () => {
    const provider = deferredSummary();
    const auto = createAutomatic(provider.chat);
    const signal = new AbortController();
    const seed = history();
    await auto.checkPredictiveCompactOutcome(seed, atPressure(auto, 0.7), undefined, signal.signal);
    await eventLoopStep();
    signal.abort();
    expect(provider.chat.mock.calls[0]?.[2]?.abortSignal?.aborted).toBe(true);
    expect(auto.getStats().backgroundCompact?.reason).toBe('cancelled');

    await auto.checkPredictiveCompactOutcome(history(30), atPressure(auto, 0.7));
    await eventLoopStep();
    auto.setModel('gpt-4');
    expect(provider.chat.mock.calls[1]?.[2]?.abortSignal?.aborted).toBe(true);
    expect(auto.getStats().backgroundCompact?.reason).toBe('policy_changed');

    await auto.checkPredictiveCompactOutcome(history(30), atPressure(auto, 0.7));
    await eventLoopStep();
    auto.cancelBackground('shutdown');
    expect(provider.chat.mock.calls[2]?.[2]?.abortSignal?.aborted).toBe(true);
    expect(auto.getStats().backgroundCompact?.reason).toBe('shutdown');
  });
});

describe('isolated compact summary transport', () => {
  function mockClient(create: jest.Mock): OpenAI {
    return { chat: { completions: { create } } } as unknown as OpenAI;
  }

  it('pins auth/model, applies a strict timeout and no retries, and tracks separate usage', async () => {
    const gate = new ProviderRequestGate({ maxConcurrent: 2 });
    const llm = new LLMService({ apiKey: 'synthetic', model: 'gpt-4o' });
    const create = jest.fn().mockResolvedValue({
      id: 'fixture-1',
      model: 'gpt-4o',
      choices: [{ message: { content: 'model summary' } }],
      usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 },
    });
    llm.setProviderClient(mockClient(create));
    const captured = llm.captureCompactSummaryTransport(gate);
    const listened = jest.fn();
    const unsubscribe = llm.subscribeUsage(listened);
    const messages: Message[] = [{ role: 'user', content: 'bounded summary' }];
    await expect(captured.llm.chat(messages)).resolves.toMatchObject({ content: 'model summary' });
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'gpt-4o',
        max_tokens: 768,
      }),
      expect.objectContaining({ timeout: 8_000, maxRetries: 0 })
    );
    expect(listened).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'compact_summary' })
    );
    expect(gate.snapshot().activeCount).toBe(0);

    const replacement = jest.fn();
    llm.setProviderClient(mockClient(replacement));
    await expect(captured.llm.chat(messages)).rejects.toThrow('provider changed');
    expect(replacement).not.toHaveBeenCalled();
    const newAuth = llm.captureCompactSummaryTransport(gate);
    llm.setModel('gpt-4');
    await expect(newAuth.llm.chat(messages)).rejects.toThrow('provider changed');
    unsubscribe();
  });

  it('falls back before adopting a background summary ended by the provider token limit', async () => {
    const gate = new ProviderRequestGate({ maxConcurrent: 2 });
    const llm = new LLMService({ apiKey: 'synthetic', model: 'gpt-4o' });
    const create = jest.fn().mockResolvedValue({
      choices: [
        { message: { content: 'CLIPPED_BACKGROUND_SUMMARY' }, finish_reason: 'max_tokens' },
      ],
    });
    llm.setProviderClient(mockClient(create));
    const auto = new AutoCompact({
      modelId: 'gpt-4o',
      maxMessages: 6,
      preCompactThreshold: 0.68,
      backgroundSummaryTransport: () => llm.captureCompactSummaryTransport(gate),
    });
    const seed = history();

    await auto.checkAndCompactOutcome(seed, atPressure(auto, 0.72));
    await eventLoopStep();
    expect(auto.getStats().backgroundCompact).toMatchObject({
      state: 'ready',
      reason: 'llm_incomplete_response',
      summaryRoute: 'heuristic',
    });

    const result = await auto.checkPredictiveCompactOutcome(seed, atPressure(auto, 0.98));
    expect(create).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ status: 'compacted', result: { summarySource: 'heuristic' } });
    expect(result.messages.map(message => message.content).join('\n')).not.toContain(
      'CLIPPED_BACKGROUND_SUMMARY'
    );
  });

  it('preserves a foreground slot and never starts through provider cooldown', async () => {
    const gate = new ProviderRequestGate({ maxConcurrent: 2 });
    const speculative = gate.tryAcquireSpeculative('default');
    expect(speculative).toBeDefined();
    expect(gate.tryAcquireSpeculative('default')).toBeUndefined();
    const foreground = await gate.acquire({ priority: 0, providerKey: 'default' });
    expect(gate.snapshot().activeCount).toBe(2);
    speculative?.release();
    foreground.release();
    gate.enterCooldown('default', Date.now() + 1000, 'fixture');
    expect(gate.tryAcquireSpeculative('default')).toBeUndefined();
  });
});
