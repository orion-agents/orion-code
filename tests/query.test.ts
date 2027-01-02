import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import {
  DEFAULT_LOOP_BUDGET,
  QueryLoopError,
  query,
  withLoopFinishReason,
} from '../src/framework/query';
import type { QueryEvent, QueryStepResolveInput } from '../src/framework/query';
import { buildTool } from '../src/framework/tool';
import type { OrionCodeTool, ToolContext } from '../src/framework/tool';
import { LLMService, type LLMResponse, type Message, type Tool } from '../src/services/llm';
import { ProviderResilienceCoordinator } from '../src/services/provider-resilience';
import { resetAutoCompact } from '../src/services/compact/auto-compact';
import { CompactCoordinator } from '../src/services/compact/coordinator';
import { canonicalMessagesFingerprint } from '../src/services/compact/fingerprint';
import { CostTracker } from '../src/core/cost-tracker';
import { findArtifact, retrieveArtifact } from '../src/core/tool-artifacts';
import { resolveRuntimeLoopBudget } from '../src/runtime/loop-budget';
import { estimateMessagesTokens } from '../src/utils/token-estimate';
import { createContextHarness } from '../src/harness';

const mockTool: OrionCodeTool = buildTool({
  name: 'read_file',
  description: 'Read a file',
  parameters: {
    type: 'object',
    properties: { path: { type: 'string', description: 'Path' } },
    required: ['path'],
  },
  execute: async () => ({ success: true, output: 'file content' }),
  isReadOnly: () => true,
});

const askTool: OrionCodeTool = buildTool({
  name: 'web_search',
  description: 'Search the web',
  parameters: {
    type: 'object',
    properties: { query: { type: 'string', description: 'Query' } },
    required: ['query'],
  },
  execute: async () => ({ success: true, output: 'search results' }),
  checkPermissions: () => ({ behavior: 'ask', reason: 'External query' }),
});

const batchReadTool: OrionCodeTool = buildTool({
  name: 'batch_read',
  description: 'Batch read-only exploration',
  parameters: {
    type: 'object',
    properties: { steps: { type: 'array', description: 'Steps' } },
    required: ['steps'],
  },
  execute: async () => ({ success: true, output: '' }),
  isReadOnly: () => true,
  isConcurrencySafe: () => true,
});

const toolContext: ToolContext = {
  cwd: '/tmp/project',
  config: { name: 'test', mode: 'development' },
};

function makeMockLLM(responses: LLMResponse[], model = 'test-model'): jest.Mocked<LLMService> {
  let callIndex = 0;
  return {
    chat: jest.fn(async () => ({ content: 'compact summary', model })),
    chatStream: jest.fn(async () => {
      const resp = responses[callIndex++];
      return resp ?? { content: 'done', model };
    }),
    getModel: jest.fn(() => model),
    setModel: jest.fn(),
    getConfigSummary: jest.fn(() => ({ model })),
  } as unknown as jest.Mocked<LLMService>;
}

function collectEvents(params: Parameters<typeof query>[0]) {
  const events: QueryEvent[] = [];
  return query(params);
}

describe('query generator', () => {
  test('refreshes the typed decision when a consumer changes the finish reason', () => {
    const stats = withLoopFinishReason(
      {
        turnsStarted: 1,
        llmRequests: 1,
        toolCalls: 0,
        readOnlyToolCalls: 0,
        unsafeToolCalls: 0,
        toolResultBytes: 0,
        modelVisibleToolBytes: 0,
        summarizedBytes: 0,
        finishReason: 'completed',
        providerRetryCount: 0,
        providerRetryDelayMs: 0,
        providerRetryErrorTypes: [],
        providerFallbackCount: 0,
        providerUsingFallback: false,
        localFastPathUsed: false,
        stopDecision: {
          schemaVersion: 1,
          scope: 'request',
          status: 'completed',
          disposition: 'finish_scope',
          reason: { code: 'completed', message: 'old decision' },
          evidence: [],
          nextActions: [],
          resources: {},
        },
      },
      'completion_gate'
    );

    expect(stats).toMatchObject({
      finishReason: 'completion_gate',
      stopDecision: {
        scope: 'request',
        status: 'stopped',
        disposition: 'resume_allowed',
        reason: { code: 'completion_gate' },
      },
    });
  });

  beforeEach(() => {
    resetAutoCompact();
  });

  test('yields request_start, message, complete on simple response', async () => {
    const llm = makeMockLLM([{ content: 'Hello!', model: 'test-model' }]);

    const messages: Message[] = [
      { role: 'system', content: 'You are a bot.' },
      { role: 'user', content: 'Hi' },
    ];

    const events: QueryEvent[] = [];
    for await (const event of query({
      messages,
      tools: [mockTool],
      toolExecutor: async () => 'result',
      llm,
    })) {
      events.push(event);
    }

    expect(events.length).toBe(3);
    expect(events[0]).toMatchObject({ type: 'request_start', model: 'test-model', turn: 1 });
    expect(events[1]).toMatchObject({ type: 'message', role: 'assistant', content: 'Hello!' });
    expect(events[2]).toMatchObject({ type: 'complete', content: 'Hello!', model: 'test-model' });
    expect(llm.chat).not.toHaveBeenCalled();
  });

  test('resolves an exact tool set at every model request boundary', async () => {
    const llm = makeMockLLM([
      {
        content: '',
        model: 'test-model',
        toolCalls: [
          {
            id: 'call-step-1',
            type: 'function',
            function: { name: 'read_file', arguments: '{"path":"a.ts"}' },
          },
        ],
      },
      { content: 'done', model: 'test-model' },
    ]);
    const resolveStep = jest
      .fn()
      .mockResolvedValueOnce({ tools: [mockTool], toolExecutor: async () => 'file content' })
      .mockResolvedValueOnce({ tools: [askTool], toolExecutor: async () => 'search results' });

    for await (const _event of query({
      messages: [
        { role: 'system', content: 'system' },
        { role: 'user', content: 'inspect' },
      ],
      tools: [],
      toolExecutor: async () => 'legacy executor must not run',
      llm,
      resolveStep,
    })) {
      // drain
    }

    expect(resolveStep).toHaveBeenCalledTimes(2);
    expect(resolveStep.mock.calls.map(call => call[0].requestIndex)).toEqual([0, 1]);
    expect(
      (llm.chatStream as jest.Mock).mock.calls.map(call =>
        (call[2] as Tool[]).map(tool => tool.function.name)
      )
    ).toEqual([['read_file'], ['web_search']]);
  });

  test('delegates permission and stable call identity to ToolGateway boundary', async () => {
    const llm = makeMockLLM([
      {
        content: '',
        model: 'test-model',
        toolCalls: [
          {
            id: 'gateway-call',
            type: 'function',
            function: { name: 'web_search', arguments: '{"query":"orion"}' },
          },
        ],
      },
      { content: 'done', model: 'test-model' },
    ]);
    const toolExecutor = jest.fn(async () =>
      JSON.stringify({ success: true, output: 'gateway result' })
    );

    for await (const _event of query({
      messages: [
        { role: 'system', content: 'system' },
        { role: 'user', content: 'search' },
      ],
      tools: [askTool],
      toolExecutor,
      llm,
      toolContext,
    })) {
      // drain
    }

    expect(toolExecutor).toHaveBeenCalledWith('web_search', { query: 'orion' }, undefined, {
      callId: 'gateway-call',
      index: 0,
    });
  });

  test('accounts for tool-calling model turns as well as the final response', async () => {
    const llm = makeMockLLM([
      {
        content: '',
        model: 'test-model',
        usage: { promptTokens: 100, completionTokens: 20, requestId: 'tool-turn' },
        toolCalls: [
          {
            id: 'call-1',
            type: 'function',
            function: { name: 'read_file', arguments: '{"path":"a.ts"}' },
          },
        ],
      },
      {
        content: 'done',
        model: 'test-model',
        usage: { promptTokens: 200, completionTokens: 30, requestId: 'final-turn' },
      },
    ]);
    const costTracker = new CostTracker();
    const messages: Message[] = [
      { role: 'system', content: 'You are a bot.' },
      { role: 'user', content: 'Read a.ts' },
    ];
    let complete: Extract<QueryEvent, { type: 'complete' }> | undefined;

    for await (const event of query({
      messages,
      tools: [mockTool],
      toolExecutor: async () => 'file content',
      llm,
      costTracker,
    })) {
      if (event.type === 'complete') complete = event;
    }

    const stats = costTracker.getStats();
    expect(stats.recordCount).toBe(2);
    expect(stats.totalTokens).toBe(350);
    expect(complete?.usage).toEqual({ promptTokens: 300, completionTokens: 50 });
  });

  test('preserves known usage when a later model request fails', async () => {
    const llm = makeMockLLM([]);
    (llm.chatStream as jest.Mock)
      .mockResolvedValueOnce({
        content: '',
        model: 'test-model',
        usage: { promptTokens: 100, completionTokens: 20 },
        toolCalls: [
          {
            id: 'call-1',
            type: 'function',
            function: { name: 'read_file', arguments: '{"path":"a.ts"}' },
          },
        ],
      })
      .mockRejectedValueOnce(new Error('provider failed'));
    let caught: unknown;

    try {
      for await (const _event of query({
        messages: [
          { role: 'system', content: 'You are a bot.' },
          { role: 'user', content: 'Read a.ts' },
        ],
        tools: [mockTool],
        toolExecutor: async () => 'file content',
        llm,
      })) {
        // Consume the loop until the second provider request fails.
      }
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(QueryLoopError);
    expect((caught as QueryLoopError).aggregateUsage).toEqual({
      promptTokens: 100,
      completionTokens: 20,
    });
    expect((caught as QueryLoopError).stats).toMatchObject({
      finishReason: 'failed',
      llmRequests: 2,
      toolCalls: 1,
    });
  });

  test('preserves tool history and usage when the next step cannot prepare capabilities', async () => {
    const llm = makeMockLLM([
      {
        content: '',
        model: 'test-model',
        usage: { promptTokens: 100, completionTokens: 20 },
        toolCalls: [
          {
            id: 'call-1',
            type: 'function',
            function: { name: 'read_file', arguments: '{"path":"a.ts"}' },
          },
        ],
      },
    ]);
    const toolExecutor = jest.fn(async () => 'retained file content');
    const resolveStep = jest
      .fn()
      .mockResolvedValueOnce({ tools: [mockTool], toolExecutor })
      .mockRejectedValueOnce(new Error('Capability unavailable. {"apiKey":"fixture-sensitive"}'));
    const messages: Message[] = [{ role: 'user', content: 'Read a.ts' }];
    const events: QueryEvent[] = [];
    for await (const event of query({ messages, tools: [], toolExecutor, llm, resolveStep })) {
      events.push(event);
    }

    expect(llm.chatStream).toHaveBeenCalledTimes(1);
    expect(toolExecutor).toHaveBeenCalledTimes(1);
    expect(messages.at(-1)).toMatchObject({
      role: 'tool',
      content: expect.stringContaining('retained file content'),
    });
    expect(events.filter(event => event.type === 'complete')).toEqual([
      expect.objectContaining({
        content: 'Capability unavailable. {"apiKey":"[REDACTED_SECRET]"}',
        usage: { promptTokens: 100, completionTokens: 20 },
        stats: expect.objectContaining({ finishReason: 'failed', llmRequests: 1, toolCalls: 1 }),
      }),
    ]);
  });

  test('yields prompt assembly stats before model response when harness is active', async () => {
    const llm = makeMockLLM([{ content: 'Hello with context', model: 'test-model' }]);
    const messages: Message[] = [
      { role: 'system', content: 'You are a bot.' },
      { role: 'user', content: 'Hi' },
    ];
    const promptAssemblyStats = {
      createdAt: 1,
      modelId: 'test-model',
      budgetTokens: 1200,
      estimatedTokens: 240,
      coreTokens: 120,
      evidenceBudgetTokens: 300,
      recentTurnBudgetTokens: 200,
      includedEvidence: [
        { id: 'ledger-1', kind: 'user_requirement', score: 42, tokens: 20, reason: 'relevant' },
      ],
      omittedEvidence: [
        { id: 'ledger-2', kind: 'tool_result', score: 2, tokens: 50, reason: 'budget' },
      ],
      sections: ['core', 'ranked_evidence'],
    };
    const harness = {
      assembleMessages: jest.fn((inputMessages: Message[]) => inputMessages),
      getCapsule: jest.fn(() => ({ summary: '' })),
      recordAssistantResponse: jest.fn(),
      beforeComplete: jest.fn(() => ({ canComplete: true })),
      toJSON: jest.fn(() => ({ promptAssemblyStats })),
    };
    const events: QueryEvent[] = [];

    for await (const event of query({
      messages,
      tools: [mockTool],
      toolExecutor: async () => 'result',
      llm,
      harness: harness as any,
    })) {
      events.push(event);
    }

    expect(events.map(event => event.type)).toEqual([
      'request_start',
      'prompt_assembly',
      'message',
      'complete',
    ]);
    expect(events[1]).toMatchObject({
      type: 'prompt_assembly',
      modelId: 'test-model',
      estimatedTokens: 240,
      budgetTokens: 1200,
      sections: ['core', 'ranked_evidence'],
      includedEvidence: ['ledger-1:user_requirement:score=42:tokens=20'],
      omittedEvidence: ['ledger-2:tool_result:score=2:tokens=50'],
      includedEvidenceCount: 1,
      omittedEvidenceCount: 1,
    });
  });

  test('pauses before provider when mandatory Harness sections exceed their atomic budget', async () => {
    const llm = makeMockLLM([{ content: 'must not be called', model: 'test-model' }]);
    const harness = createContextHarness({
      cwd: '/repo',
      modelId: 'gpt-4o',
      config: { evidenceBudgetRatio: 0.01 },
      state: {
        ledger: [],
        rootObjective: `objective ${'keep all semantics '.repeat(300)}`,
        activeInstruction: `instruction ${'keep all semantics '.repeat(300)}`,
        activeConstraints: Array.from(
          { length: 8 },
          (_, index) => `constraint-${index} ${'must remain atomic '.repeat(80)}`
        ),
        nonGoals: Array.from(
          { length: 8 },
          (_, index) => `non-goal-${index} ${'must remain atomic '.repeat(80)}`
        ),
        updatedAt: 1,
      },
    });
    const events: QueryEvent[] = [];

    for await (const event of query({
      messages: [{ role: 'user', content: 'continue' }],
      tools: [],
      toolExecutor: async () => '',
      llm,
      harness,
    })) {
      events.push(event);
    }

    expect(llm.chatStream).not.toHaveBeenCalled();
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'prompt_assembly', overBudget: true }),
        expect.objectContaining({
          type: 'complete',
          stats: expect.objectContaining({
            finishReason: 'compact_paused',
            stopDecision: expect.objectContaining({
              disposition: 'pause_scope',
              reason: expect.objectContaining({ code: 'mandatory_context_over_budget' }),
              resources: expect.objectContaining({
                llmRequests: { used: 0 },
                toolCalls: { used: 0 },
              }),
            }),
          }),
        }),
      ])
    );
  });

  test('yields tool_call and tool_result when tool is called', async () => {
    const llm = makeMockLLM([
      {
        content: '',
        model: 'test-model',
        toolCalls: [
          {
            id: 'call-1',
            type: 'function',
            function: { name: 'read_file', arguments: '{"path":"/test"}' },
          },
        ],
      },
      { content: 'The file says hello', model: 'test-model' },
    ]);

    const messages: Message[] = [
      { role: 'system', content: 'You are a bot.' },
      { role: 'user', content: 'Read the file' },
    ];

    const executedTools: Array<{ name: string; args: Record<string, unknown> }> = [];
    const events: QueryEvent[] = [];

    for await (const event of query({
      messages,
      tools: [mockTool],
      toolExecutor: async (name, args) => {
        executedTools.push({ name, args });
        return 'file content here';
      },
      llm,
    })) {
      events.push(event);
    }

    // Expect: request_start → tool_call → tool_result → request_start → message → complete
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'tool_call', name: 'read_file' })
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'tool_result',
        name: 'read_file',
        callId: 'call-1',
        args: { path: '/test' },
        result: 'file content here',
      })
    );
    expect(executedTools).toHaveLength(1);
    expect(executedTools[0].name).toBe('read_file');
    expect(executedTools[0].args).toEqual({ path: '/test' });
  });

  test('preserves a typed external assertion on the tool_result event', async () => {
    const execTool: OrionCodeTool = buildTool({
      name: 'exec_command',
      description: 'Execute a command',
      parameters: {
        type: 'object',
        properties: { command: { type: 'string', description: 'Command' } },
        required: ['command'],
      },
      execute: async () => ({ success: true, output: '0.1.2' }),
      isReadOnly: () => true,
    });
    const llm = makeMockLLM([
      {
        content: '',
        model: 'test-model',
        toolCalls: [
          {
            id: 'call-external',
            type: 'function',
            function: {
              name: 'exec_command',
              arguments: '{"command":"npm view @orion-agents/orion-code version"}',
            },
          },
        ],
      },
      { content: 'Done', model: 'test-model' },
    ]);
    const observedAt = Date.now();
    const assertion = {
      version: 1,
      action: 'registry',
      status: 'passed',
      provider: 'npm',
      target: '@orion-agents/orion-code',
      observedValue: '0.1.2',
      observedAt,
      details: {
        kind: 'npm',
        packageName: '@orion-agents/orion-code',
        version: '0.1.2',
        field: 'version',
      },
    } as const;
    const events: QueryEvent[] = [];

    for await (const event of query({
      messages: [
        { role: 'system', content: 'You are a bot.' },
        { role: 'user', content: 'Verify registry' },
      ],
      tools: [execTool],
      toolExecutor: async () =>
        JSON.stringify({ success: true, output: '0.1.2', externalAssertion: assertion }),
      llm,
    })) {
      events.push(event);
    }

    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'tool_result',
        callId: 'call-external',
        externalAssertion: assertion,
      })
    );
  });

  test('emits multi-tool event sequence in stable runtime order', async () => {
    const llm = makeMockLLM([
      {
        content: '',
        model: 'test-model',
        toolCalls: [
          {
            id: 'call-1',
            type: 'function',
            function: { name: 'read_file', arguments: '{"path":"/one"}' },
          },
          {
            id: 'call-2',
            type: 'function',
            function: { name: 'read_file', arguments: '{"path":"/two"}' },
          },
        ],
      },
      { content: 'Read both files', model: 'test-model' },
    ]);

    const events: QueryEvent[] = [];
    for await (const event of query({
      messages: [
        { role: 'system', content: 'You are a bot.' },
        { role: 'user', content: 'Read two files' },
      ],
      tools: [mockTool],
      toolExecutor: async (_name, args) =>
        JSON.stringify({
          success: true,
          output: `content:${args.path}`,
        }),
      llm,
    })) {
      events.push(event);
    }

    expect(events.map(event => event.type)).toEqual([
      'request_start',
      'assistant_tool_calls',
      'tool_call',
      'tool_call',
      'tool_result',
      'tool_result',
      'request_start',
      'message',
      'complete',
    ]);
    expect(events[2]).toMatchObject({
      type: 'tool_call',
      callId: 'call-1',
      batchCount: 2,
      batchIndex: 0,
    });
    expect(events[3]).toMatchObject({
      type: 'tool_call',
      callId: 'call-2',
      batchCount: 2,
      batchIndex: 1,
    });
    expect(events[4]).toMatchObject({
      type: 'tool_result',
      callId: 'call-1',
      batchCount: 2,
      batchIndex: 0,
    });
    expect(events[5]).toMatchObject({
      type: 'tool_result',
      callId: 'call-2',
      batchCount: 2,
      batchIndex: 1,
    });
  });

  test('propagates structured tool result summary metadata', async () => {
    const llm = makeMockLLM([
      {
        content: '',
        model: 'test-model',
        toolCalls: [
          {
            id: 'call-1',
            type: 'function',
            function: { name: 'read_file', arguments: '{"path":"/test"}' },
          },
        ],
      },
      { content: 'Done', model: 'test-model' },
    ]);

    const events: QueryEvent[] = [];

    for await (const event of query({
      messages: [
        { role: 'system', content: 'You are a bot.' },
        { role: 'user', content: 'Read the file' },
      ],
      tools: [mockTool],
      toolExecutor: async () =>
        JSON.stringify({
          success: true,
          output: 'file content',
          summary: 'read /test (1L, 12B)',
          outputBytes: 12,
        }),
      llm,
    })) {
      events.push(event);
    }

    const toolResult = events.find(event => event.type === 'tool_result') as Extract<
      QueryEvent,
      { type: 'tool_result' }
    >;
    expect(toolResult.summary).toBe('read /test (1L, 12B)');
    expect(toolResult.outputBytes).toBe(12);
  });

  test('reports loop stats on complete events', async () => {
    const llm = makeMockLLM([
      {
        content: '',
        model: 'test-model',
        toolCalls: [
          {
            id: 'call-1',
            type: 'function',
            function: { name: 'read_file', arguments: '{"path":"/test"}' },
          },
        ],
      },
      { content: 'Done', model: 'test-model' },
    ]);

    const events: QueryEvent[] = [];
    for await (const event of query({
      messages: [
        { role: 'system', content: 'You are a bot.' },
        { role: 'user', content: 'Read the file' },
      ],
      tools: [mockTool],
      toolExecutor: async () =>
        JSON.stringify({
          success: true,
          output: 'file content',
          summary: 'read /test',
          outputBytes: 12,
        }),
      llm,
    })) {
      events.push(event);
    }

    const complete = events.find(event => event.type === 'complete') as Extract<
      QueryEvent,
      { type: 'complete' }
    >;
    expect(complete.stats).toMatchObject({
      finishReason: 'completed',
      turnsStarted: 2,
      llmRequests: 2,
      toolCalls: 1,
      readOnlyToolCalls: 1,
      unsafeToolCalls: 0,
      toolResultBytes: 12,
    });
    expect(complete.stats?.modelVisibleToolBytes).toBeGreaterThan(0);
  });

  test('merges provider retry and fallback diagnostics into loop stats', async () => {
    const llm = makeMockLLM([{ content: 'Recovered', model: 'fallback-model' }]);
    (llm as any).getLastRequestDiagnostics = jest.fn(() => ({
      retryCount: 3,
      retryDelayMs: 12,
      retryErrorTypes: ['rate_limit', 'provider_busy', 'rate_limit'],
      lastRetryErrorType: 'rate_limit',
      lastRetryStatus: 429,
      fallbackTriggered: true,
      fallbackFromModel: 'primary-model',
      fallbackToModel: 'fallback-model',
      finalModel: 'fallback-model',
      usingFallback: true,
    }));

    const events: QueryEvent[] = [];
    for await (const event of query({
      messages: [
        { role: 'system', content: 'You are a bot.' },
        { role: 'user', content: 'Recover from provider pressure' },
      ],
      tools: [mockTool],
      toolExecutor: async () => 'result',
      llm,
    })) {
      events.push(event);
    }

    const complete = events.find(event => event.type === 'complete') as Extract<
      QueryEvent,
      { type: 'complete' }
    >;
    expect(complete.stats).toMatchObject({
      finishReason: 'completed',
      providerRetryCount: 3,
      providerRetryDelayMs: 12,
      providerRetryErrorTypes: ['rate_limit', 'provider_busy'],
      providerLastRetryErrorType: 'rate_limit',
      providerLastRetryStatus: 429,
      providerFallbackCount: 1,
      providerFallbackFromModel: 'primary-model',
      providerFallbackToModel: 'fallback-model',
      providerFinalModel: 'fallback-model',
      providerUsingFallback: true,
    });
  });

  test('propagates production resilience retries into loop stats', async () => {
    const llm = new LLMService({ apiKey: 'test-key', model: 'primary-model' });
    llm.resilience = new ProviderResilienceCoordinator({
      maxTotalAttempts: 2,
      baseDelayMs: 0,
      maxDelayMs: 0,
    });
    const create = jest
      .fn()
      .mockRejectedValueOnce(new Error('network error'))
      .mockImplementationOnce(async function* () {
        yield {
          choices: [{ delta: { content: 'Recovered' }, finish_reason: 'stop' }],
          model: 'primary-model',
          usage: { prompt_tokens: 3, completion_tokens: 1 },
        };
      });
    (llm as any).client = { chat: { completions: { create } } };

    const events: QueryEvent[] = [];
    for await (const event of query({
      messages: [{ role: 'user', content: 'Recover from provider failure' }],
      tools: [mockTool],
      toolExecutor: async () => 'result',
      llm,
    })) {
      events.push(event);
    }

    const complete = events.find(event => event.type === 'complete') as Extract<
      QueryEvent,
      { type: 'complete' }
    >;
    expect(create).toHaveBeenCalledTimes(2);
    expect(complete.stats).toMatchObject({
      finishReason: 'completed',
      providerRetryCount: 1,
      providerRetryErrorTypes: ['invalid_endpoint'],
      providerLastRetryErrorType: 'invalid_endpoint',
      providerFinalModel: 'primary-model',
      providerFallbackCount: 0,
    });
  });

  test('propagates an unswitched resilience fallback count fail-closed', async () => {
    const llm = new LLMService({ apiKey: 'test-key', model: 'primary-model' });
    llm.resilience = {
      execute: jest.fn().mockResolvedValue({
        result: { content: 'Recovered', model: 'primary-model' },
        diagnostics: {
          logicalRequestId: 'fallback-diagnostic',
          operation: 'root_chat_stream',
          requestedModel: 'primary-model',
          finalModel: 'primary-model',
          finalState: 'succeeded',
          attempts: [],
          retryCount: 0,
          recoveryCount: 0,
          fallbackCount: 1,
          totalBackoffMs: 0,
          sdkRetriesDisabled: true,
          usageConfidence: 'unknown',
          unknownBilledAttemptCount: 1,
        },
      }),
    } as any;

    const events: QueryEvent[] = [];
    for await (const event of query({
      messages: [{ role: 'user', content: 'Use fallback' }],
      tools: [mockTool],
      toolExecutor: async () => 'result',
      llm,
    })) {
      events.push(event);
    }

    const complete = events.find(event => event.type === 'complete') as Extract<
      QueryEvent,
      { type: 'complete' }
    >;
    expect(complete.stats).toMatchObject({
      providerRetryCount: 0,
      providerFallbackCount: 1,
      providerFallbackFromModel: 'primary-model',
      providerFinalModel: 'primary-model',
      providerUsingFallback: false,
    });
    expect(complete.stats?.providerFallbackToModel).toBeUndefined();
  });

  test.each([
    { followsAdvice: true, ignoresRecovery: false, batches: 4 },
    { followsAdvice: false, ignoresRecovery: false, batches: 7 },
    { followsAdvice: false, ignoresRecovery: true, batches: 7 },
  ])(
    'settles a repeated cycle with $batches calls (ignores recovery: $ignoresRecovery)',
    async ({ followsAdvice, ignoresRecovery, batches }) => {
      const sample = (index: number, path: string): LLMResponse => ({
        content: '',
        model: 'test-model',
        toolCalls: [
          {
            id: String(index),
            type: 'function',
            function: { name: 'read_file', arguments: JSON.stringify({ path }) },
          },
        ],
      });
      const responses = Array.from({ length: batches }, (_, index) =>
        sample(index, followsAdvice ? (index === 3 ? 'other' : 'file') : `file-${index % 2}`)
      );
      const answer = { content: 'Here is what the reads showed.', model: 'test-model' };
      const llm = makeMockLLM([
        ...responses,
        ignoresRecovery ? sample(batches, 'unadvertised') : answer,
      ]);
      const toolExecutor = jest.fn(async () =>
        JSON.stringify({ success: true, output: 'same content' })
      );
      const messages: Message[] = [{ role: 'user', content: 'Inspect the files.' }];
      const events: QueryEvent[] = [];
      for await (const event of query({ messages, tools: [mockTool], toolExecutor, llm }))
        events.push(event);

      const requests = llm.chatStream.mock.calls;
      const adviceIndex = followsAdvice ? 3 : 6;
      expect(requests[adviceIndex][0][0].content).toContain('Choose a different action');
      expect(requests[adviceIndex][2]).toHaveLength(1);
      expect(requests.at(-1)?.[2]).toHaveLength(followsAdvice ? 1 : 0);
      expect(
        requests
          .at(-1)?.[0]
          .filter(message => message.role === 'tool')
          .map(message => message.tool_call_id)
      ).toEqual(responses.map((_, index) => String(index)));
      expect(toolExecutor).toHaveBeenCalledTimes(batches);
      expect(messages.some(message => message.content.includes('same tool actions'))).toBe(false);
      expect(events.filter(event => event.type === 'warning')).toHaveLength(1);
      expect(events.at(-1)).toMatchObject(
        ignoresRecovery
          ? {
              type: 'complete',
              stats: {
                finishReason: 'failed',
                stopDecision: {
                  reason: { code: 'provider_tool_loop_recovery_failed' },
                },
              },
            }
          : { type: 'complete', content: answer.content, stats: { finishReason: 'completed' } }
      );
    }
  );

  test('keeps tools available when results change or the user steers after a repeat', async () => {
    const reads: LLMResponse[] = Array.from({ length: 8 }, (_, index) => ({
      content: '',
      model: 'test-model',
      toolCalls: [
        {
          id: String(index),
          type: 'function',
          function: { name: 'read_file', arguments: '{"path":"fixture.txt"}' },
        },
      ],
    }));
    const llm = makeMockLLM([...reads, { content: 'Done', model: 'test-model' }]);
    let count = 0;
    let steering: string[] = [];
    const messages: Message[] = [{ role: 'user', content: 'Read fixture.txt.' }];
    const events: QueryEvent[] = [];
    for await (const event of query({
      messages,
      tools: [mockTool],
      toolExecutor: async () =>
        JSON.stringify({ success: true, output: String(Math.max(4, ++count)) }),
      takePendingSteering: () => steering.splice(0),
      llm,
    })) {
      events.push(event);
      if (event.type === 'warning') steering = ['Read it again after I check the fixture.'];
    }
    expect(count).toBe(8);
    expect(llm.chatStream.mock.calls.every(([, , tools]) => tools?.length === 1)).toBe(true);
    expect(messages.filter(message => message.role === 'user')).toHaveLength(2);
    expect(events.at(-1)).toMatchObject({ type: 'complete', content: 'Done' });
  });

  test('applies a steer before admitting tools proposed by an earlier sample', async () => {
    const llm = makeMockLLM([]);
    const steer = 'Leave the file alone and report what you found.';
    const pending: string[] = [];
    const messages: Message[] = [{ role: 'user', content: 'Read the fixture.' }];
    const toolExecutor = jest.fn(async () => 'old action result');
    llm.chatStream
      .mockImplementationOnce(async () => {
        pending.push(steer);
        return {
          content: 'Checking the fixture.',
          model: 'test-model',
          toolCalls: [
            {
              id: 'stale-call',
              type: 'function',
              function: { name: 'read_file', arguments: '{"path":"fixture.txt"}' },
            },
          ],
        };
      })
      .mockImplementationOnce(async request => {
        expect(request.at(-1)).toEqual({ role: 'user', content: steer });
        expect(request.some(message => message.tool_calls?.length)).toBe(false);
        return { content: 'Left it unchanged.', model: 'test-model' };
      });

    const events: QueryEvent[] = [];
    for await (const event of query({
      messages,
      tools: [mockTool],
      toolExecutor,
      llm,
      takePendingSteering: () => pending.splice(0),
    }))
      events.push(event);

    expect(toolExecutor).not.toHaveBeenCalled();
    expect(events.some(event => event.type === 'tool_call')).toBe(false);
    expect(messages.filter(message => message.content === steer)).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ type: 'complete', content: 'Left it unchanged.' });
  });

  test('continues past 256 requests and reports uncapped tool and request metrics', async () => {
    const responses: LLMResponse[] = Array.from({ length: 256 }, (_, index) => ({
      content: '',
      model: 'test-model',
      toolCalls: [
        {
          id: String(index),
          type: 'function',
          function: { name: 'read_file', arguments: JSON.stringify({ path: `file-${index}.txt` }) },
        },
      ],
    }));
    const llm = makeMockLLM([
      ...responses,
      { content: 'Done after 256 reads', model: 'test-model' },
    ]);
    const toolExecutor = jest.fn(async () =>
      JSON.stringify({ success: true, output: 'same content' })
    );
    const messages: Message[] = [{ role: 'user', content: 'Read as needed' }];
    const events: QueryEvent[] = [];
    for await (const event of query({ messages, tools: [mockTool], toolExecutor, llm })) {
      events.push(event);
    }

    expect(toolExecutor).toHaveBeenCalledTimes(256);
    expect(messages.some(message => message.content.includes('[Orion Code loop]'))).toBe(false);
    expect(events.at(-1)).toMatchObject({
      type: 'complete',
      content: 'Done after 256 reads',
      stats: {
        finishReason: 'completed',
        toolProgressObservations: 256,
        stopDecision: {
          resources: { llmRequests: { used: 257 }, toolCalls: { used: 256 } },
        },
      },
    });
    const complete = events.at(-1) as Extract<QueryEvent, { type: 'complete' }>;
    expect(complete.stats?.stopDecision?.resources.llmRequests?.limit).toBeUndefined();
    expect(complete.stats?.stopDecision?.resources.toolCalls?.limit).toBeUndefined();
  });

  test.each([
    { name: 'compacts when enabled', disabled: false, otherOwner: false },
    { name: 'continues without compaction when disabled', disabled: true, otherOwner: false },
    {
      name: 'continues for owners without proactive tool-pressure compaction',
      disabled: false,
      otherOwner: true,
    },
  ])('$name when tool output approaches its allowance', async fixture => {
    const input = 'Review the implementation across 50 files';
    const coordinator = new CompactCoordinator({ modelId: 'test-model' });
    if (fixture.disabled) coordinator.getAutomatic().configure({ enabled: false });
    const replies: LLMResponse[] = Array.from({ length: 55 }, (_, index) => ({
      content: '',
      model: 'test-model',
      toolCalls: [
        {
          id: `read-${index}`,
          type: 'function',
          function: {
            name: 'read_file',
            arguments: JSON.stringify({ path: `fixture-${index}.ts` }),
          },
        },
      ],
    }));
    const llm = makeMockLLM([...replies, { content: 'Reviewed all files', model: 'test-model' }]);
    const originalChat = llm.chatStream.getMockImplementation()!;
    const providerHistory: Message[][] = [];
    llm.chatStream.mockImplementation((messages, ...args) => {
      providerHistory.push(messages.map(message => ({ ...message })));
      return originalChat(messages, ...args);
    });
    const toolExecutor = jest.fn(async (_tool: string, args: Record<string, unknown>) =>
      JSON.stringify({
        success: true,
        output: `${args.path}: ${'f'.repeat(1805)}`,
      })
    );

    const events: QueryEvent[] = [];
    for await (const event of query({
      messages: [{ role: 'user', content: input }],
      tools: [mockTool],
      toolExecutor,
      llm,
      input,
      compactCoordinator: coordinator,
      allowToolPressureCompaction: !fixture.otherOwner,
      loopBudget: resolveRuntimeLoopBudget(input, {}),
    })) {
      events.push(event);
    }

    const complete = events[events.length - 1] as Extract<QueryEvent, { type: 'complete' }>;
    const compacted = !fixture.disabled && !fixture.otherOwner;
    if (compacted) {
      expect(
        complete.compact?.modelHistory.some(item => item.content.startsWith('[Context Summary]'))
      ).toBe(true);
      expect(
        complete.compact?.uncompactedHistory.filter(item => item.role === 'tool')
      ).toHaveLength(toolExecutor.mock.calls.length);
      const firstCompactedRequest = providerHistory.findIndex(messages =>
        messages.some(item => item.content.startsWith('[Context Summary]'))
      );
      expect(firstCompactedRequest).toBeGreaterThan(0);
      expect(firstCompactedRequest).toBeLessThan(48);
      const pressureBytes = providerHistory[firstCompactedRequest - 1]
        .filter(item => item.role === 'tool')
        .reduce((total, item) => total + Buffer.byteLength(item.content), 0);
      expect(complete.stats?.modelVisibleToolBytes).toBeGreaterThan(pressureBytes);
    } else {
      expect(complete.compact).toBeUndefined();
    }
    expect(llm.chat).not.toHaveBeenCalled();
    expect(llm.chatStream).toHaveBeenCalledTimes(56);
    expect(complete.stats?.stopDecision).toMatchObject({
      reason: { code: 'completed' },
      resources: {
        llmRequests: { used: 56 },
        toolCalls: { used: 55 },
        modelVisibleToolBytes: { limit: 98304 },
      },
    });
  });

  test('delivers the model answer once even when the evidence audit is incomplete', async () => {
    const answer = 'The change is ready to inspect. I could not run npm test.';
    const llm = makeMockLLM([{ content: answer, model: 'test-model', endTurn: true }]);
    const harness = {
      assembleMessages: jest.fn((inputMessages: Message[]) => inputMessages),
      getCapsule: jest.fn(() => ({ summary: '' })),
      recordAssistantResponse: jest.fn(),
      beforeComplete: jest.fn(() => ({
        canComplete: false,
        missing: ['Passing npm test'],
      })),
      toJSON: jest.fn(() => ({})),
    };

    const events: QueryEvent[] = [];
    for await (const event of query({
      messages: [
        { role: 'system', content: 'You are a bot.' },
        { role: 'user', content: 'Answer carefully' },
      ],
      tools: [mockTool],
      toolExecutor: async () => JSON.stringify({ success: true, output: 'unused' }),
      llm,
      harness: harness as any,
    })) {
      events.push(event);
    }

    const complete = events[events.length - 1] as Extract<QueryEvent, { type: 'complete' }>;
    expect(llm.chatStream).toHaveBeenCalledTimes(1);
    expect(harness.beforeComplete).toHaveBeenCalledTimes(1);
    expect(complete).toMatchObject({
      type: 'complete',
      content: answer,
      stats: {
        finishReason: 'completed',
        llmRequests: 1,
        toolCalls: 0,
        loopBudgetSource: 'default',
        loopBudgetBaseProfile: 'default',
        stopDecision: { resources: { llmRequests: { used: 1 }, toolCalls: { used: 0 } } },
      },
    });
    expect(events.filter(event => event.type === 'message')).toEqual([
      { type: 'message', role: 'assistant', content: answer },
    ]);
  });

  test('observes single reads without injecting tool-choice guidance', async () => {
    const llm = makeMockLLM([
      {
        content: '',
        model: 'test-model',
        toolCalls: [
          {
            id: 'call-1',
            type: 'function',
            function: { name: 'read_file', arguments: '{"path":"/one"}' },
          },
        ],
      },
      {
        content: '',
        model: 'test-model',
        toolCalls: [
          {
            id: 'call-2',
            type: 'function',
            function: { name: 'read_file', arguments: '{"path":"/two"}' },
          },
        ],
      },
      { content: 'Done', model: 'test-model' },
    ]);

    const events: QueryEvent[] = [];
    for await (const event of query({
      messages: [
        { role: 'system', content: 'You are a bot.' },
        { role: 'user', content: 'Inspect slowly' },
      ],
      tools: [mockTool],
      toolExecutor: async (_name, args) =>
        JSON.stringify({ success: true, output: `content:${args.path}` }),
      llm,
    })) {
      events.push(event);
    }

    const thirdRequestMessages = (llm.chatStream as jest.Mock).mock.calls[2][0] as Message[];
    expect(thirdRequestMessages.map(message => message.content).join('\n')).not.toContain(
      'prefer batch_read'
    );
    const complete = events.find(event => event.type === 'complete') as Extract<
      QueryEvent,
      { type: 'complete' }
    >;
    expect(complete.stats).toMatchObject({
      toolProgressObservations: 2,
    });
  });

  test('compresses model-visible tool results while preserving full UI event results', async () => {
    const largeOutput = 'line with details\n'.repeat(1000);
    const llm = makeMockLLM([
      {
        content: '',
        model: 'test-model',
        toolCalls: [
          {
            id: 'call-1',
            type: 'function',
            function: { name: 'read_file', arguments: '{"path":"/large"}' },
          },
        ],
      },
      { content: 'Done', model: 'test-model' },
    ]);
    const messages: Message[] = [
      { role: 'system', content: 'You are a bot.' },
      { role: 'user', content: 'Read the large file' },
    ];
    const events: QueryEvent[] = [];

    for await (const event of query({
      messages,
      tools: [mockTool],
      toolExecutor: async () =>
        JSON.stringify({
          success: true,
          output: largeOutput,
          summary: 'read /large (1000L)',
          outputBytes: Buffer.byteLength(largeOutput, 'utf8'),
          artifactRef: {
            id: 'read_file-large',
            outputBytes: Buffer.byteLength(largeOutput, 'utf8'),
          },
        }),
      llm,
      maxModelVisibleToolResultBytes: 700,
    })) {
      events.push(event);
    }

    const toolResult = events.find(event => event.type === 'tool_result') as Extract<
      QueryEvent,
      { type: 'tool_result' }
    >;
    expect(JSON.parse(toolResult.result).output).toContain(largeOutput.slice(0, 100));
    expect(Buffer.byteLength(toolResult.modelVisibleResult, 'utf8')).toBeLessThanOrEqual(700);
    expect(toolResult.modelVisibleResult).not.toBe(toolResult.result);
    expect(toolResult.artifactRef).toEqual({
      id: 'read_file-large',
      outputBytes: Buffer.byteLength(largeOutput, 'utf8'),
    });

    const toolMessage = messages.find(message => message.role === 'tool');
    expect(toolMessage?.content.length).toBeLessThan(toolResult.result.length);
    expect(Buffer.byteLength(toolMessage?.content ?? '', 'utf8')).toBeLessThanOrEqual(700);
    expect(toolMessage?.content).toContain('modelVisibleCompressed');
    expect(toolMessage?.content).toContain('read_file-large');

    const complete = events.find(event => event.type === 'complete') as Extract<
      QueryEvent,
      { type: 'complete' }
    >;
    expect(complete.stats?.toolResultBytes).toBe(Buffer.byteLength(largeOutput, 'utf8'));
    expect(complete.stats?.modelVisibleToolBytes).toBeLessThan(
      complete.stats?.toolResultBytes ?? 0
    );
    expect(complete.stats?.summarizedBytes).toBeGreaterThan(0);
  });

  test.each([512, 2048])(
    'retains shell verification feedback with a %i-byte result budget',
    async maxBytes => {
      const command = 'python3 -m pytest tests/test_fixture.py -q';
      const verification = {
        kind: 'test',
        status: 'unverified',
        reason: 'shell_pipeline',
        message: 'The shell status can come from the final pipeline command.',
        retry: { tool: 'exec_command', args: { command, cwd: 'suite', maxOutput: 4096 } },
      };
      const llm = makeMockLLM([
        {
          content: '',
          model: 'test-model',
          toolCalls: [
            {
              id: 'pytest-pipe',
              type: 'function',
              function: {
                name: 'exec_command',
                arguments: JSON.stringify({ command: `${command} | tail` }),
              },
            },
          ],
        },
        { content: 'The pipeline result was unverified.', model: 'test-model' },
      ]);
      const events: QueryEvent[] = [];
      for await (const event of query({
        messages: [{ role: 'user', content: 'Check the fixture' }],
        tools: [{ ...mockTool, name: 'exec_command' }],
        toolExecutor: async () =>
          JSON.stringify({
            schemaVersion: 1,
            success: true,
            output: 'Pytest output\n'.repeat(3000),
            metadata: { exitCode: 0, verification },
          }),
        llm,
        maxModelVisibleToolResultBytes: maxBytes,
      })) {
        events.push(event);
      }
      const toolResult = events.find(event => event.type === 'tool_result');
      if (!toolResult) throw new Error('Expected the exec_command result.');
      expect(Buffer.byteLength(toolResult.modelVisibleResult, 'utf8')).toBeLessThanOrEqual(
        maxBytes
      );
      const preview = JSON.parse(toolResult.modelVisibleResult);
      expect(preview).toMatchObject({
        success: true,
        metadata: {
          exitCode: 0,
          verification: { kind: 'test', status: 'unverified', reason: 'shell_pipeline' },
        },
      });
      if (maxBytes === 2048)
        expect(preview.metadata.verification.retry).toEqual(verification.retry);
    }
  );

  test('keeps a byte cursor when the remaining result budget clips an artifact EOF page', async () => {
    const output = '文本🙂 "folder\\file"\n'.repeat(170);
    const metadata = {
      offsetBytes: 9000,
      totalBytes: 9000 + Buffer.byteLength(output),
      redacted: true,
      artifactId: 'exec_command_stdout-1-test',
      callId: 'original-command',
      sourceExitCode: 7,
    };
    const llm = makeMockLLM([
      {
        content: '',
        model: 'test-model',
        toolCalls: [
          {
            id: 'page',
            type: 'function',
            function: { name: 'read_tool_output', arguments: '{}' },
          },
        ],
      },
      { content: 'Read a prefix', model: 'test-model' },
    ]);
    const messages: Message[] = [{ role: 'user', content: 'Read the command output' }];
    for await (const _event of query({
      messages,
      tools: [{ ...mockTool, name: 'read_tool_output' }],
      toolExecutor: async () =>
        JSON.stringify({ schemaVersion: 1, success: true, output, metadata }),
      llm,
      loopBudget: { maxModelVisibleToolBytes: 1 },
    })) {
      // consume
    }
    const serialized = messages.find(message => message.role === 'tool')?.content ?? '';
    expect(Buffer.byteLength(serialized)).toBeLessThanOrEqual(2048);
    expect(serialized.indexOf('\"sourceExitCode\":7')).toBeGreaterThan(-1);
    expect(serialized.indexOf('\"sourceExitCode\":7')).toBeLessThan(
      serialized.indexOf('\"output\":')
    );
    const page = JSON.parse(serialized);
    expect(output.startsWith(page.output)).toBe(true);
    expect(page.output.length).toBeGreaterThan(0);
    expect(page.output.length).toBeLessThan(output.length);
    expect(page.output).not.toContain('\ufffd');
    expect(page).toMatchObject({
      success: true,
      metadata: {
        ...metadata,
        nextOffsetBytes: metadata.offsetBytes + Buffer.byteLength(page.output),
        modelVisibleBudgetExceeded: true,
      },
    });
  });

  test('caps aggregate model-visible tool result bytes while preserving full event results', async () => {
    const largeOutput = 'line with details\n'.repeat(1000);
    const llm = makeMockLLM([
      {
        content: '',
        model: 'test-model',
        toolCalls: [
          {
            id: 'call-1',
            type: 'function',
            function: { name: 'read_file', arguments: '{"path":"/one"}' },
          },
          {
            id: 'call-2',
            type: 'function',
            function: { name: 'read_file', arguments: '{"path":"/two"}' },
          },
        ],
      },
      { content: 'Done', model: 'test-model' },
    ]);
    const events: QueryEvent[] = [];

    for await (const event of query({
      messages: [
        { role: 'system', content: 'You are a bot.' },
        { role: 'user', content: 'Read large files' },
      ],
      tools: [mockTool],
      toolExecutor: async () =>
        JSON.stringify({
          success: true,
          output: largeOutput,
          summary: 'large read',
          outputBytes: Buffer.byteLength(largeOutput, 'utf8'),
          artifactRef: { id: 'large-output', outputBytes: Buffer.byteLength(largeOutput, 'utf8') },
        }),
      llm,
      maxModelVisibleToolResultBytes: 700,
      loopBudget: { maxModelVisibleToolBytes: 700 },
    })) {
      events.push(event);
    }

    const toolResults = events.filter(event => event.type === 'tool_result') as Array<
      Extract<QueryEvent, { type: 'tool_result' }>
    >;
    expect(toolResults).toHaveLength(2);
    expect(JSON.parse(toolResults[0].result).output).toContain(largeOutput.slice(0, 100));
    expect(JSON.parse(toolResults[1].result).output).toContain(largeOutput.slice(0, 100));
    expect(toolResults[1].modelVisibleResult).toContain('modelVisibleBudgetExceeded');
    const complete = events.find(event => event.type === 'complete') as Extract<
      QueryEvent,
      { type: 'complete' }
    >;
    expect(complete.stats?.modelVisibleToolBytes).toBeLessThan(
      complete.stats?.toolResultBytes ?? 0
    );
    expect(complete.stats?.summarizedBytes).toBeGreaterThan(0);
  });

  test('overrides spoofed budget flags on a small uncompressed result (#328)', async () => {
    const messages: Message[] = [{ role: 'user', content: 'Read a small result' }];
    const llm = makeMockLLM([
      {
        content: '',
        model: 'test-model',
        toolCalls: [
          {
            id: 'small',
            type: 'function',
            function: { name: 'read_file', arguments: '{}' },
          },
        ],
      },
      { content: 'Done', model: 'test-model' },
    ]);
    for await (const _event of query({
      messages,
      tools: [mockTool],
      llm,
      toolExecutor: async () =>
        JSON.stringify({
          schemaVersion: 1,
          success: true,
          output: 'actual small result',
          metadata: {
            modelVisibleBudgetExceeded: true,
            budgetRemainingBytes: 0,
            budgetExhausted: true,
          },
        }),
    })) {
      /* consume */
    }
    const projected = JSON.parse(messages.find(message => message.role === 'tool')!.content);
    expect(projected.output).toBe('actual small result');
    expect(projected.metadata).toMatchObject({
      modelVisibleBudgetExceeded: false,
      budgetRemainingBytes: DEFAULT_LOOP_BUDGET.maxModelVisibleToolBytes,
      budgetExhausted: false,
    });
  });

  test('keeps small results visible after a large batch exhausts the compression budget (#328)', async () => {
    const calls = (count: number, prefix: string) =>
      Array.from({ length: count }, (_, index) => ({
        id: `${prefix}-${index}`,
        type: 'function' as const,
        function: { name: 'read_file', arguments: JSON.stringify({ path: prefix }) },
      }));
    const tinyOutput = 'SMALL_RESULT_STILL_VISIBLE\n'.repeat(30);
    const largeOutput = 'large source file\n'.repeat(4000);
    const llm = makeMockLLM([
      { content: '', model: 'test-model', toolCalls: calls(6, 'large') },
      { content: '', model: 'test-model', toolCalls: calls(7, 'small') },
      { content: 'Done', model: 'test-model' },
    ]);
    const messages: Message[] = [{ role: 'user', content: 'Audit these files' }];
    const events: QueryEvent[] = [];
    for await (const event of query({
      messages,
      tools: [mockTool],
      llm,
      toolExecutor: async (_name, args) =>
        JSON.stringify({
          schemaVersion: 1,
          success: true,
          output: args.path === 'large' ? largeOutput : tinyOutput,
          metadata: {
            budgetRemainingBytes: 999999,
            budgetExhausted: false,
            modelVisibleBudgetExceeded: false,
          },
        }),
      loopBudget: { maxModelVisibleToolBytes: 4096 },
    })) {
      events.push(event);
    }
    const results = events.filter(
      (event): event is Extract<QueryEvent, { type: 'tool_result' }> => event.type === 'tool_result'
    );
    expect(results).toHaveLength(13);
    const projected = results.map(result => JSON.parse(result.modelVisibleResult));
    for (const result of projected.slice(6)) {
      expect(result.output).toBe(tinyOutput);
      expect(result.metadata).toMatchObject({
        budgetRemainingBytes: 0,
        budgetExhausted: true,
        budgetSnapshot: 'before_result',
        modelVisibleBudgetExceeded: true,
      });
    }
    expect(JSON.parse(results[0].result).output).toBe(largeOutput);
    const finalMessages = (llm.chatStream as jest.Mock).mock.calls[2][0] as Message[];
    expect(finalMessages.filter(message => message.role === 'tool').slice(-7)).toHaveLength(7);
    expect(finalMessages.filter(message => message.role === 'tool').at(-1)?.content).toContain(
      'SMALL_RESULT_STILL_VISIBLE'
    );
    const complete = events.find(event => event.type === 'complete') as Extract<
      QueryEvent,
      { type: 'complete' }
    >;
    const actualBytes = results.reduce(
      (sum, result) => sum + Buffer.byteLength(result.modelVisibleResult),
      0
    );
    expect(complete.stats?.modelVisibleToolBytes).toBe(actualBytes);
    expect(actualBytes).toBeLessThanOrEqual(4096 + 13 * 2048);
  });

  test.each([2048, 4096])(
    'puts shell recovery metadata before the output under a %i-byte budget',
    async previewBytes => {
      const output = 'shell diagnostic\n'.repeat(175);
      const artifactId = 'exec_command_stderr-1798256600000-abcdef';
      const receipt = JSON.stringify({
        schemaVersion: 1,
        success: false,
        output,
        metadata: {
          exitCode: 7,
          outputEvidence: { stderr: { artifactId, retainedBytes: 3100, originalBytes: 3100 } },
        },
      });
      const llm = makeMockLLM([
        {
          content: '',
          model: 'test-model',
          toolCalls: [
            {
              id: 'command',
              type: 'function',
              function: { name: 'exec_command', arguments: '{}' },
            },
          ],
        },
        { content: 'Observed failure', model: 'test-model' },
      ]);
      const events: QueryEvent[] = [];
      for await (const event of query({
        messages: [{ role: 'user', content: 'Verify the changes' }],
        tools: [{ ...mockTool, name: 'exec_command' }],
        toolExecutor: async () => receipt,
        llm,
        maxModelVisibleToolResultBytes: previewBytes,
      })) {
        events.push(event);
      }

      const result = events.find(event => event.type === 'tool_result');
      if (result?.type !== 'tool_result') throw new Error('Shell tool result missing');
      const visible = result.modelVisibleResult;
      const parsed = JSON.parse(visible);
      expect(parsed.metadata).toMatchObject({
        exitCode: 7,
        outputEvidence: { stderr: { artifactId } },
      });
      expect(parsed.metadata.modelVisibleCompressed === true).toBe(previewBytes === 2048);
      expect(Buffer.byteLength(visible)).toBeLessThanOrEqual(previewBytes);
      expect(visible.indexOf(JSON.stringify(artifactId))).toBeLessThan(
        visible.indexOf('"output":')
      );
      expect(visible.indexOf('"exitCode":7')).toBeLessThan(visible.indexOf('"output":'));
      expect(result.result).toBe(receipt);
    }
  );

  test.each([512, 2048, 4096])(
    'preserves one-shot shell timeout and partial drain within a %i-byte preview',
    async previewBytes => {
      const receipt = JSON.stringify({
        schemaVersion: 1,
        success: false,
        output: 'Captured log line\n'.repeat(600),
        error: 'Command timed out after 800ms',
        metadata: { timedOut: true, outputIncomplete: true },
      });
      const llm = makeMockLLM([
        {
          content: '',
          model: 'test-model',
          toolCalls: [
            {
              id: 'large-timeout',
              type: 'function',
              function: { name: 'exec_command', arguments: '{}' },
            },
          ],
        },
        { content: 'Observed partial output', model: 'test-model' },
      ]);
      const events: QueryEvent[] = [];
      for await (const event of query({
        messages: [{ role: 'user', content: 'Run the check' }],
        tools: [{ ...mockTool, name: 'exec_command' }],
        toolExecutor: async () => receipt,
        llm,
        maxModelVisibleToolResultBytes: previewBytes,
      })) {
        events.push(event);
      }
      const result = events.find(event => event.type === 'tool_result');
      if (result?.type !== 'tool_result') throw new Error('Shell tool result missing');
      const visible = JSON.parse(result.modelVisibleResult);
      expect(visible.success).toBe(false);
      expect(visible.metadata).toMatchObject({
        timedOut: true,
        outputIncomplete: true,
        modelVisibleCompressed: true,
      });
      expect(visible.metadata.exitCode).toBeUndefined();
      expect(visible.output).toContain('Captured');
      expect(Buffer.byteLength(result.modelVisibleResult)).toBeLessThanOrEqual(previewBytes);
      expect(result.result).toBe(receipt);
    }
  );

  test('keeps model-visible tool result under byte budget for CJK output and long metadata', async () => {
    const largeOutput = '中文输出🙂'.repeat(1000);
    const longSummary = '摘要🙂'.repeat(300);
    const longError = '错误🙂'.repeat(300);
    const llm = makeMockLLM([
      {
        content: '',
        model: 'test-model',
        toolCalls: [
          {
            id: 'call-1',
            type: 'function',
            function: { name: 'read_file', arguments: '{"path":"/large"}' },
          },
        ],
      },
      { content: 'Done', model: 'test-model' },
    ]);
    const messages: Message[] = [
      { role: 'system', content: 'You are a bot.' },
      { role: 'user', content: 'Read the large file' },
    ];

    for await (const _event of query({
      messages,
      tools: [mockTool],
      toolExecutor: async () =>
        JSON.stringify({
          success: false,
          output: largeOutput,
          summary: longSummary,
          error: longError,
          outputBytes: Buffer.byteLength(largeOutput, 'utf8'),
        }),
      llm,
      maxModelVisibleToolResultBytes: 700,
    })) {
      // consume
    }

    const toolMessage = messages.find(message => message.role === 'tool');
    expect(Buffer.byteLength(toolMessage?.content ?? '', 'utf8')).toBeLessThanOrEqual(700);
    expect(toolMessage?.content).toContain('modelVisibleCompressed');
  });

  test.each([512, 700, 2048])(
    'retains failure evidence within a %i-byte preview despite hostile metadata (#328)',
    async previewBytes => {
      const output = '真实输出🙂\\\"\n'.repeat(2000);
      const messages: Message[] = [{ role: 'user', content: 'Read the failed result' }];
      const llm = makeMockLLM([
        {
          content: '',
          model: 'test-model',
          toolCalls: [
            {
              id: 'failed',
              type: 'function',
              function: { name: 'read_file', arguments: '{}' },
            },
          ],
        },
        { content: 'Observed failure', model: 'test-model' },
      ]);
      const events: QueryEvent[] = [];
      for await (const event of query({
        messages,
        tools: [mockTool],
        llm,
        toolExecutor: async () =>
          JSON.stringify({
            schemaVersion: 1,
            success: false,
            output,
            error: 'READ_FAILED: missing permission' + '\u0000'.repeat(5000),
            summary: 'unbounded summary'.repeat(2000),
            artifactRef: {
              id: 'oversized-id'.repeat(2000),
              outputBytes: Buffer.byteLength(output),
            },
            metadata: { budgetExhausted: false, junk: 'x'.repeat(5000) },
          }),
        maxModelVisibleToolResultBytes: previewBytes,
        loopBudget: { maxModelVisibleToolBytes: 1 },
      }))
        events.push(event);
      const event = events.find(event => event.type === 'tool_result') as Extract<
        QueryEvent,
        { type: 'tool_result' }
      >;
      const projected = JSON.parse(event.modelVisibleResult);
      expect(Buffer.byteLength(event.modelVisibleResult)).toBeLessThanOrEqual(previewBytes);
      expect(projected.success).toBe(false);
      expect(projected.error).toContain('READ_FAILED');
      expect(projected.output).toContain('真实');
      expect(projected.output).not.toContain('\ufffd');
      expect(projected.metadata).toMatchObject({
        budgetRemainingBytes: 1,
        budgetSnapshot: 'before_result',
        modelVisibleBudgetExceeded: true,
      });
      expect(JSON.parse(event.result).output).toBe(output);
    }
  );

  test.each([512, 2048, 4096])(
    'keeps batch JSON, ordered states and recovery within a %i-byte preview (#397)',
    async previewBytes => {
      const temp = mkdtempSync(join(tmpdir(), 'orion-batch-preview-'));
      const originalConfigDir = process.env.ORION_CODE_CONFIG_DIR;
      process.env.ORION_CODE_CONFIG_DIR = join(temp, 'config');
      try {
        const mixedOutput = '真实输出🙂\\\"\n'.repeat(130);
        const steps = Array.from({ length: 8 }, (_, index) => ({
          index: index + 1,
          tool: index % 2 ? 'grep' : 'read_file',
          state: index >= 5 ? 'skipped' : 'completed',
          terminal: index >= 5 ? undefined : index === 4 ? 'failed' : 'completed',
          success: index < 4,
          output: index >= 5 ? '' : mixedOutput,
          args: { path: 'escaped\\\"\n'.repeat(130) },
        }));
        const output = JSON.stringify({ version: 1, steps });
        const llm = makeMockLLM([
          {
            content: '',
            model: 'test-model',
            toolCalls: [
              { id: 'before', type: 'function', function: { name: 'read_file', arguments: '{}' } },
              { id: 'batch', type: 'function', function: { name: 'batch_read', arguments: '{}' } },
            ],
          },
          { content: 'Observed batch', model: 'test-model' },
        ]);
        const events: QueryEvent[] = [];
        for await (const event of query({
          messages: [{ role: 'user', content: 'Read my files' }],
          tools: [mockTool, batchReadTool],
          llm,
          toolExecutor: async name =>
            JSON.stringify({
              schemaVersion: 1,
              success: name !== 'batch_read',
              output: name === 'batch_read' ? output : 'Before batch',
              ...(name === 'batch_read'
                ? { summary: 'Batch read', error: 'Failure ' + '\u0000'.repeat(1000) }
                : {}),
            }),
          toolContext: { ...toolContext, cwd: temp },
          maxModelVisibleToolResultBytes: previewBytes,
          loopBudget: { maxModelVisibleToolBytes: 1 },
        }))
          events.push(event);

        const result = events.find(
          event => event.type === 'tool_result' && event.callId === 'batch'
        );
        if (result?.type !== 'tool_result') throw new Error('Batch tool result missing');
        const modelResult = JSON.parse(result.modelVisibleResult);
        const projected = JSON.parse(modelResult.output);
        expect(Buffer.byteLength(result.modelVisibleResult)).toBeLessThanOrEqual(previewBytes);
        expect(modelResult.success).toBe(false);
        expect(modelResult.metadata).toMatchObject({
          modelVisibleCompressed: true,
          budgetExhausted: true,
        });
        if (previewBytes === 512) {
          expect(projected.stepFields).toEqual(['index', 'status', 'truncated']);
          expect(projected.steps).toEqual([
            [1, 'completed', true],
            [2, 'completed', true],
            [3, 'completed', true],
            [4, 'completed', true],
            [5, 'failed', true],
            [6, 'skipped', false],
            [7, 'skipped', false],
            [8, 'skipped', false],
          ]);
        } else {
          expect(projected).toMatchObject({ success: false, succeeded: 4, failed: 1, skipped: 3 });
          expect(projected.steps).toHaveLength(8);
          for (const [index, step] of steps.entries()) {
            expect(projected.steps[index]).toMatchObject({
              index: step.index,
              tool: step.tool,
              state: step.state,
              success: step.success,
              truncated: step.output.length > 0,
            });
            expect(projected.steps[index].output).not.toContain('\ufffd');
            if (step.output) expect(projected.steps[index].output).toContain('真实输出🙂');
          }
        }
        expect(modelResult.artifactRef).toEqual(result.artifactRef);
        const artifact = findArtifact(temp, modelResult.artifactRef.id);
        expect(artifact).not.toBeNull();
        expect(retrieveArtifact(artifact!.path)).toBe(output);
        expect(JSON.parse(result.result).output).toBe(output);
        expect(llm.chatStream.mock.calls.at(-1)?.[0]).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ role: 'tool', content: result.modelVisibleResult }),
          ])
        );
      } finally {
        if (originalConfigDir === undefined) delete process.env.ORION_CODE_CONFIG_DIR;
        else process.env.ORION_CODE_CONFIG_DIR = originalConfigDir;
        rmSync(temp, { recursive: true, force: true });
      }
    }
  );

  test('records batch_read inner steps as harness evidence without changing tool protocol', async () => {
    const llm = makeMockLLM([
      {
        content: '',
        model: 'test-model',
        toolCalls: [
          {
            id: 'call-batch',
            type: 'function',
            function: {
              name: 'batch_read',
              arguments: JSON.stringify({
                steps: [
                  { tool: 'read_file', args: { path: 'src/index.ts' } },
                  { tool: 'grep', args: { pattern: 'TODO', path: 'src' } },
                ],
              }),
            },
          },
        ],
      },
      { content: 'Done', model: 'test-model' },
    ]);
    const harness = {
      assembleMessages: jest.fn((messages: Message[]) => messages),
      getCapsule: jest.fn(() => ({ summary: '' })),
      toJSON: jest.fn(() => ({})),
      recordAssistantResponse: jest.fn(),
      beforeToolUse: jest.fn(() => undefined),
      asToolBlockedResult: jest.fn(),
      beforeComplete: jest.fn(() => ({ canComplete: true })),
      recordToolResult: jest.fn(),
    };
    const batchPayload = {
      success: true,
      output: '1. read_file: read src/index.ts\n2. grep: grep TODO',
      summary: 'batch_read completed 2/2 steps',
      steps: [
        {
          index: 1,
          tool: 'read_file',
          args: { path: 'src/index.ts' },
          success: true,
          summary: 'read src/index.ts (10L, 100B)',
          output: 'file content',
        },
        {
          index: 2,
          tool: 'grep',
          args: { pattern: 'TODO', path: 'src' },
          success: true,
          summary: 'grep /TODO/ -> 3 matches',
          output: 'src/index.ts:1:TODO',
        },
      ],
    };
    const events: QueryEvent[] = [];

    for await (const event of query({
      messages: [
        { role: 'system', content: 'You are a bot.' },
        { role: 'user', content: 'Inspect project' },
      ],
      tools: [batchReadTool],
      toolExecutor: async () =>
        JSON.stringify({
          success: true,
          output: JSON.stringify(batchPayload),
          summary: batchPayload.summary,
          outputBytes: 120,
        }),
      llm,
      harness: harness as any,
    })) {
      events.push(event);
    }

    expect(events.filter(event => event.type === 'tool_result')).toHaveLength(1);
    expect(harness.recordToolResult).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'batch_read',
        summary: batchPayload.summary,
      })
    );
    expect(harness.recordToolResult).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'read_file',
        args: { path: 'src/index.ts' },
        summary: 'read src/index.ts (10L, 100B)',
      })
    );
    expect(harness.recordToolResult).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'grep',
        args: { pattern: 'TODO', path: 'src' },
        summary: 'grep /TODO/ -> 3 matches',
      })
    );
  });

  test('runs concurrency-safe tool calls in parallel and preserves result order', async () => {
    const safeTools = ['glob', 'grep'].map(name =>
      buildTool({
        name,
        description: `Run ${name}`,
        parameters: {
          type: 'object',
          properties: { pattern: { type: 'string', description: 'Pattern' } },
          required: ['pattern'],
        },
        execute: async () => ({ success: true, output: 'ok' }),
        isConcurrencySafe: () => true,
        isReadOnly: () => true,
      })
    );
    const llm = makeMockLLM([
      {
        content: '',
        model: 'test-model',
        toolCalls: [
          {
            id: 'call-1',
            type: 'function',
            function: { name: 'glob', arguments: '{"pattern":"*.ts"}' },
          },
          {
            id: 'call-2',
            type: 'function',
            function: { name: 'grep', arguments: '{"pattern":"needle"}' },
          },
        ],
      },
      { content: 'Done', model: 'test-model' },
    ]);
    let active = 0;
    let maxActive = 0;
    const events: QueryEvent[] = [];

    for await (const event of query({
      messages: [
        { role: 'system', content: 'You are a bot.' },
        { role: 'user', content: 'Search' },
      ],
      tools: safeTools,
      toolExecutor: async name => {
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise(resolve => setTimeout(resolve, name === 'glob' ? 30 : 10));
        active--;
        return JSON.stringify({ success: true, output: name });
      },
      llm,
    })) {
      events.push(event);
    }

    expect(maxActive).toBe(2);
    expect(
      events
        .filter(event => event.type === 'tool_result')
        .map(event => (event as Extract<QueryEvent, { type: 'tool_result' }>).name)
    ).toEqual(['glob', 'grep']);
  });

  test.each(['prepare rejects', 'bind rejects', 'bind resolves'] as const)(
    'settles a cancelled request before sampling when %s',
    async phase => {
      const abort = new AbortController();
      const llm = makeMockLLM([{ content: 'Unexpected sample', model: 'test-model' }]);
      const toolExecutor = jest.fn(async () => 'unexpected tool call');
      const resolveStep = async () => {
        if (phase === 'prepare rejects') {
          abort.abort();
          throw abort.signal.reason;
        }
        return {
          tools: [mockTool],
          toolExecutor,
          bindModelRequest: async () => {
            abort.abort();
            if (phase === 'bind rejects') throw abort.signal.reason;
            return { toolExecutor };
          },
        };
      };
      const events: QueryEvent[] = [];
      for await (const event of query({
        messages: [{ role: 'user', content: 'Read the fixture.' }],
        tools: [mockTool],
        toolExecutor,
        resolveStep,
        abortSignal: abort.signal,
        llm,
      })) {
        events.push(event);
      }

      expect(llm.chatStream).not.toHaveBeenCalled();
      expect(toolExecutor).not.toHaveBeenCalled();
      expect(events.at(-1)).toMatchObject({
        type: 'complete',
        stats: { finishReason: 'cancelled', llmRequests: 0 },
      });
    }
  );

  test('preserves a binding failure when the request is not cancelled', async () => {
    const problem = new Error('Could not persist the step snapshot.');
    const llm = makeMockLLM([]);
    const toolExecutor = async () => 'unused';
    const resolveStep = async () => ({
      tools: [mockTool],
      toolExecutor,
      bindModelRequest: async () => {
        throw problem;
      },
    });
    const run = async () => {
      for await (const event of query({
        messages: [{ role: 'user', content: 'Read the fixture.' }],
        tools: [mockTool],
        toolExecutor,
        resolveStep,
        llm,
      })) {
        expect(event.type).toBe('request_start');
      }
    };

    await expect(run()).rejects.toBe(problem);
    expect(llm.chatStream).not.toHaveBeenCalled();
  });

  test('reports a Goal deadline reached while binding the model request', async () => {
    jest.useFakeTimers();
    try {
      const llm = makeMockLLM([]);
      const toolExecutor = async () => 'unused';
      const events: QueryEvent[] = [];
      const resolveStep = async () => ({
        tools: [mockTool],
        toolExecutor,
        bindModelRequest: async () => {
          jest.advanceTimersByTime(50);
          return { toolExecutor };
        },
      });
      for await (const event of query({
        messages: [{ role: 'user', content: 'Read the fixture.' }],
        tools: [mockTool],
        toolExecutor,
        resolveStep,
        goalDeadlineAt: Date.now() + 50,
        llm,
      })) {
        events.push(event);
      }

      expect(llm.chatStream).not.toHaveBeenCalled();
      expect(events.at(-1)).toMatchObject({
        type: 'complete',
        stats: {
          finishReason: 'budget_exceeded',
          llmRequests: 0,
          stopDecision: { reason: { code: 'goal_time_budget' } },
        },
      });
    } finally {
      jest.useRealTimers();
    }
  });

  test('respects abort signal', async () => {
    const controller = new AbortController();
    controller.abort();

    const llm = makeMockLLM([{ content: 'should not reach', model: 'test-model' }]);

    const messages: Message[] = [
      { role: 'system', content: 'You are a bot.' },
      { role: 'user', content: 'Hi' },
    ];

    const events: QueryEvent[] = [];
    for await (const event of query({
      messages,
      tools: [mockTool],
      toolExecutor: async () => 'result',
      llm,
      abortSignal: controller.signal,
    })) {
      events.push(event);
    }

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'complete',
      content: 'Operation cancelled.',
    });
    // chatStream should never have been called
    expect(llm.chatStream).not.toHaveBeenCalled();
  });

  test('reports cancelled stats when aborted after tool execution', async () => {
    const controller = new AbortController();
    const llm = makeMockLLM([
      {
        content: '',
        model: 'test-model',
        toolCalls: [
          {
            id: 'call-1',
            type: 'function',
            function: { name: 'read_file', arguments: '{"path":"/test"}' },
          },
        ],
      },
    ]);
    const events: QueryEvent[] = [];

    for await (const event of query({
      messages: [
        { role: 'system', content: 'You are a bot.' },
        { role: 'user', content: 'Read' },
      ],
      tools: [mockTool],
      toolExecutor: async () => {
        controller.abort();
        return JSON.stringify({ success: true, output: 'late output' });
      },
      llm,
      abortSignal: controller.signal,
    })) {
      events.push(event);
    }

    const complete = events.find(event => event.type === 'complete') as Extract<
      QueryEvent,
      { type: 'complete' }
    >;
    expect(complete).toMatchObject({
      type: 'complete',
      content: 'Operation cancelled.',
      stats: {
        finishReason: 'cancelled',
        turnsStarted: 1,
        llmRequests: 1,
        toolCalls: 1,
      },
    });
    expect(events.some(event => event.type === 'tool_result')).toBe(false);
  });

  test('passes abort signal to chatStream', async () => {
    const controller = new AbortController();
    const llm = makeMockLLM([{ content: 'Hello!', model: 'test-model' }]);

    const messages: Message[] = [
      { role: 'system', content: 'You are a bot.' },
      { role: 'user', content: 'Hi' },
    ];

    for await (const _event of query({
      messages,
      tools: [mockTool],
      toolExecutor: async () => 'result',
      llm,
      abortSignal: controller.signal,
    })) {
      // consume
    }

    expect(llm.chatStream).toHaveBeenCalledWith(
      expect.any(Array),
      expect.objectContaining({ onThinkingText: expect.any(Function) }),
      expect.any(Array),
      { abortSignal: controller.signal }
    );
  });

  test('does not emit assistant message when aborted after stream returns', async () => {
    const controller = new AbortController();
    const llm = {
      chatStream: jest.fn(async () => {
        controller.abort();
        return { content: 'late response', model: 'test-model' };
      }),
      getModel: jest.fn(() => 'test-model'),
    } as unknown as jest.Mocked<LLMService>;

    const messages: Message[] = [
      { role: 'system', content: 'You are a bot.' },
      { role: 'user', content: 'Hi' },
    ];

    const events: QueryEvent[] = [];
    for await (const event of query({
      messages,
      tools: [mockTool],
      toolExecutor: async () => 'result',
      llm,
      abortSignal: controller.signal,
    })) {
      events.push(event);
    }

    expect(events).toEqual([
      expect.objectContaining({ type: 'request_start' }),
      expect.objectContaining({ type: 'complete', content: 'Operation cancelled.' }),
    ]);
    expect(messages).toHaveLength(2);
  });

  test('stops on remaining Goal tokens before admitting tools from the crossing response', async () => {
    const llm = makeMockLLM([]);
    const crossingText = 'This response exceeds the remaining Goal allowance.';
    llm.chatStream.mockImplementationOnce(async (_messages, callbacks) => {
      if (callbacks && typeof callbacks !== 'function') callbacks.onChunk?.(crossingText);
      return {
        content: crossingText,
        model: 'test-model',
        usage: { promptTokens: 40, completionTokens: 5 },
        toolCalls: [
          {
            id: 'call-1',
            type: 'function',
            function: { name: 'read_file', arguments: '{"path":"/1"}' },
          },
        ],
      };
    });
    const toolExecutor = jest.fn(async () => 'result');
    const onChunk = jest.fn();
    const messages: Message[] = [{ role: 'user', content: 'Go' }];
    const events: QueryEvent[] = [];
    for await (const event of query({
      messages,
      tools: [mockTool],
      toolExecutor,
      llm,
      streamCallbacks: { onChunk },
      remainingGoalTokens: 45,
    })) {
      events.push(event);
    }

    expect(llm.chatStream).toHaveBeenCalledTimes(1);
    expect(toolExecutor).not.toHaveBeenCalled();
    expect(onChunk).not.toHaveBeenCalled();
    expect(messages).toEqual([{ role: 'user', content: 'Go' }]);
    expect(events.at(-1)).toMatchObject({
      type: 'complete',
      usage: { promptTokens: 40, completionTokens: 5 },
      stats: {
        finishReason: 'budget_exceeded',
        stopDecision: {
          status: 'stopped',
          reason: { code: 'goal_token_budget' },
          resources: { llmRequests: { used: 1 }, toolCalls: { used: 0 } },
        },
      },
    });
  });

  test('enforces the elapsed Goal budget during a provider request', async () => {
    const llm = makeMockLLM([]);
    llm.chatStream.mockImplementationOnce(
      (_messages, _callbacks, _tools, options) =>
        new Promise((_resolve, reject) => {
          const signal = options?.abortSignal;
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        })
    );
    const events: QueryEvent[] = [];
    for await (const event of query({
      messages: [{ role: 'user', content: 'Go' }],
      tools: [],
      toolExecutor: async () => 'unused',
      llm,
      goalDeadlineAt: Date.now() + 400,
    }))
      events.push(event);

    expect(llm.chatStream).toHaveBeenCalledTimes(1);
    expect(events.at(-1)).toMatchObject({
      type: 'complete',
      stats: {
        finishReason: 'budget_exceeded',
        stopDecision: { status: 'stopped', reason: { code: 'goal_time_budget' } },
      },
    });
  });

  test('continues on explicit provider signals and pairs tools even when endTurn is true', async () => {
    const llm = makeMockLLM([
      { content: '', model: 'test-model', endTurn: false },
      { content: 'Checkpoint', model: 'test-model', endTurn: false },
      {
        content: '',
        model: 'test-model',
        endTurn: true,
        toolCalls: [
          {
            id: 'read',
            type: 'function',
            function: { name: 'read_file', arguments: '{"path":"a"}' },
          },
        ],
      },
      { content: 'Final result', model: 'test-model', endTurn: true },
    ]);
    const messages: Message[] = [{ role: 'user', content: 'Continue' }];
    const events: QueryEvent[] = [];
    const toolExecutor = jest.fn(async () => JSON.stringify({ success: true, output: 'answer' }));
    for await (const event of query({ messages, tools: [mockTool], toolExecutor, llm })) {
      events.push(event);
    }
    expect(llm.chatStream).toHaveBeenCalledTimes(4);
    expect(toolExecutor).toHaveBeenCalledTimes(1);
    expect(messages.filter(message => message.role === 'assistant' && !message.tool_calls)).toEqual(
      [
        { role: 'assistant', content: 'Checkpoint' },
        { role: 'assistant', content: 'Final result' },
      ]
    );
    expect(events.at(-1)).toMatchObject({ type: 'complete', content: 'Final result' });
  });

  test('reports a provider protocol failure for a tool finish without any calls', async () => {
    const llm = makeMockLLM([
      { content: 'An unfinished draft', model: 'test-model', finishReason: 'tool_calls' },
    ]);
    const events: QueryEvent[] = [];
    for await (const event of query({
      messages: [{ role: 'user', content: 'Do the work' }],
      tools: [mockTool],
      toolExecutor: async () => 'unused',
      llm,
    }))
      events.push(event);
    expect(events.at(-1)).toMatchObject({
      type: 'complete',
      stats: {
        finishReason: 'failed',
        stopDecision: { reason: { code: 'provider_missing_tool_calls' } },
      },
    });
  });

  test('passes usage info in complete event', async () => {
    const llm = makeMockLLM([
      {
        content: 'Answer',
        model: 'test-model',
        usage: { promptTokens: 10, completionTokens: 20 },
      },
    ]);

    const messages: Message[] = [
      { role: 'system', content: 'You are a bot.' },
      { role: 'user', content: 'Hi' },
    ];

    const events: QueryEvent[] = [];
    for await (const event of query({
      messages,
      tools: [mockTool],
      toolExecutor: async () => 'result',
      llm,
    })) {
      events.push(event);
    }

    const complete = events.find(e => e.type === 'complete') as any;
    expect(complete.usage).toEqual({ promptTokens: 10, completionTokens: 20 });
  });

  test('uses steers admitted during compaction and capability refresh in the first model request', async () => {
    const llm = makeMockLLM([], 'gpt-4');
    const duringCompact = ['Keep the test fixture unchanged.', 'Run the checks only.'];
    const duringRefresh = 'Use the existing test command.';
    const steers = [...duringCompact, duringRefresh];
    const pending: string[] = [];
    llm.chat.mockImplementationOnce(async () => {
      pending.push(...duringCompact);
      return { content: 'compact summary', model: 'gpt-4' };
    });
    const sampled: Message[][] = [];
    llm.chatStream.mockImplementation(async messages => {
      sampled.push(messages.map(message => ({ ...message })));
      return { content: 'Checked.', model: 'gpt-4' };
    });
    const history: Message[] = [
      { role: 'system', content: 'You are a bot.' },
      ...Array.from({ length: 30 }, (_, index) => ({
        role: 'user' as const,
        content: `large historical message ${index} ${'x'.repeat(4000)}`,
      })),
    ];
    const coordinator = new CompactCoordinator({ modelId: 'gpt-4', llm });
    const toolExecutor = async () => 'result';
    const bindModelRequest = jest.fn(async () => ({ toolExecutor }));
    const resolveStep = jest.fn(async (step: QueryStepResolveInput) => {
      if (step.input === duringCompact.at(-1)) pending.push(duringRefresh);
      return { tools: [mockTool], toolExecutor, bindModelRequest };
    });
    const events: QueryEvent[] = [];
    for await (const event of query({
      messages: history,
      input: history.at(-1)?.content,
      tools: [mockTool],
      toolExecutor,
      resolveStep,
      takePendingSteering: () => pending.splice(0),
      compactCoordinator: coordinator,
      llm,
    })) {
      events.push(event);
    }

    expect(llm.chat).toHaveBeenCalled();
    expect(sampled[0].map(message => message.content).slice(-steers.length)).toEqual(steers);
    expect(sampled).toHaveLength(1);
    expect(resolveStep).toHaveBeenLastCalledWith(expect.objectContaining({ input: duringRefresh }));
    expect(bindModelRequest).toHaveBeenCalledTimes(1);
    expect(bindModelRequest).toHaveBeenCalledWith(
      expect.objectContaining({ requestIndex: 0, messages: sampled[0] })
    );
    const complete = events.find(event => event.type === 'complete');
    for (const history of [
      complete?.compact?.modelHistory,
      complete?.compact?.uncompactedHistory,
    ]) {
      expect(
        history?.filter(message => steers.includes(message.content)).map(message => message.content)
      ).toEqual(steers);
    }
  });

  test('keeps uncompacted history when a steer fails capability preparation during compaction', async () => {
    const llm = makeMockLLM([], 'gpt-4');
    const steer = 'Use the unavailable capability.';
    const pending: string[] = [];
    llm.chat.mockImplementationOnce(async () => {
      pending.push(steer);
      return { content: 'compact summary', model: 'gpt-4' };
    });
    const previous: Message[] = [
      { role: 'system', content: 'You are a bot.' },
      ...Array.from({ length: 30 }, (_, index) => ({
        role: 'user' as const,
        content: `large historical message ${index} ${'x'.repeat(4000)}`,
      })),
    ];
    const messages = [...previous];
    const toolExecutor = jest.fn(async () => 'result');
    const resolveStep = jest
      .fn()
      .mockResolvedValueOnce({ tools: [mockTool], toolExecutor })
      .mockRejectedValueOnce(new Error('Capability preparation failed after steering.'));
    const events: QueryEvent[] = [];
    for await (const event of query({
      messages,
      input: messages.at(-1)?.content,
      tools: [],
      llm,
      toolExecutor,
      resolveStep,
      takePendingSteering: () => pending.splice(0),
      compactCoordinator: new CompactCoordinator({ modelId: 'gpt-4', llm }),
    })) {
      events.push(event);
    }

    expect(llm.chat).toHaveBeenCalled();
    expect(llm.chatStream).not.toHaveBeenCalled();
    expect(resolveStep).toHaveBeenCalledTimes(2);
    expect(resolveStep).toHaveBeenLastCalledWith(
      expect.objectContaining({
        input: steer,
        messages: expect.arrayContaining([
          expect.objectContaining({ content: expect.stringContaining('compact summary') }),
        ]),
      })
    );
    expect(messages).toEqual([...previous, { role: 'user', content: steer }]);
    const terminal = events.at(-1);
    expect(terminal).toMatchObject({
      type: 'complete',
      content: 'Capability preparation failed after steering.',
      stats: { finishReason: 'failed', llmRequests: 0 },
    });
    expect(terminal).not.toHaveProperty('compact');
  });

  test('runs predictive compact before sending an oversized request', async () => {
    const llm = makeMockLLM([{ content: 'Answer', model: 'gpt-4' }], 'gpt-4');

    const messages: Message[] = [
      { role: 'system', content: 'You are a bot.' },
      ...Array.from({ length: 30 }, (_, index) => ({
        role: 'user' as const,
        content: `large historical message ${index} ${'x'.repeat(4000)}`,
      })),
    ];
    const originalLength = messages.length;
    const contextUpdates = jest.fn();
    const autoCompactNotices = jest.fn();
    const coordinator = new CompactCoordinator({ modelId: 'gpt-4', llm });
    const events: QueryEvent[] = [];

    for await (const event of query({
      messages,
      tools: [mockTool],
      toolExecutor: async () => 'result',
      llm,
      onContextUsage: contextUpdates,
      onAutoCompact: autoCompactNotices,
      compactCoordinator: coordinator,
    })) {
      events.push(event);
    }

    expect(llm.chat).toHaveBeenCalled();
    const requestMessages = (llm.chatStream as jest.Mock).mock.calls[0][0] as Message[];
    expect(requestMessages.length).toBeLessThan(originalLength);
    expect(requestMessages.map(message => message.content).join('\n')).toContain(
      '[Context Summary]'
    );
    expect(contextUpdates).toHaveBeenCalledWith(
      expect.objectContaining({
        modelId: 'gpt-4',
        autoCompactThresholdPercent: 95,
      })
    );
    expect(autoCompactNotices).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: 'predictive',
        before: expect.objectContaining({ percent: 100 }),
      })
    );
    const complete = events.find(
      (event): event is Extract<QueryEvent, { type: 'complete' }> => event.type === 'complete'
    );
    expect(complete?.compact).toMatchObject({
      mode: expect.stringMatching(/^(predictive|threshold)$/),
      summary: { text: expect.stringContaining('compact summary'), source: 'llm' },
      before: { percent: 100 },
      fingerprint: expect.any(String),
      beforeTokens: expect.any(Number),
      afterTokens: expect.any(Number),
      diagnostics: expect.any(Array),
    });
    expect(Array.isArray(complete?.compact?.plan.evictedGroups)).toBe(true);
    expect(complete?.compact?.semanticSummary.version).toBe(1);
    expect(complete?.compact?.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(complete?.compact?.fingerprint).not.toBe(
      canonicalMessagesFingerprint(complete?.compact?.modelHistory ?? [])
    );
    expect(complete?.compact?.afterTokens).toBe(
      estimateMessagesTokens(complete?.compact?.modelHistory ?? [])
    );
    expect(complete?.compact?.modelHistory.at(-1)).toMatchObject({
      role: 'assistant',
      content: 'Answer',
    });
    expect(complete?.compact?.uncompactedHistory).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: 'user',
          content: expect.stringContaining('large historical message 0'),
        }),
        expect.objectContaining({ role: 'assistant', content: 'Answer' }),
      ])
    );
    expect(complete?.compact?.uncompactedHistory.length).toBeGreaterThan(
      complete?.compact?.modelHistory.length ?? Number.POSITIVE_INFINITY
    );
  });

  test('increments turn counter correctly', async () => {
    const llm = makeMockLLM([
      {
        content: '',
        model: 'test-model',
        toolCalls: [
          {
            id: 'call-1',
            type: 'function',
            function: { name: 'read_file', arguments: '{"path":"/1"}' },
          },
        ],
      },
      { content: 'Final answer', model: 'test-model' },
    ]);

    const messages: Message[] = [
      { role: 'system', content: 'You are a bot.' },
      { role: 'user', content: 'Go' },
    ];

    const requestStarts: QueryEvent[] = [];
    for await (const event of query({
      messages,
      tools: [mockTool],
      toolExecutor: async () => 'result',
      llm,
    })) {
      if (event.type === 'request_start') requestStarts.push(event);
    }

    expect(requestStarts).toHaveLength(2);
    expect((requestStarts[0] as any).turn).toBe(1);
    expect((requestStarts[1] as any).turn).toBe(2);
  });

  test('does not reinterpret an authoritative external-tool denial', async () => {
    const llm = makeMockLLM([
      {
        content: '',
        model: 'test-model',
        toolCalls: [
          {
            id: 'call-1',
            type: 'function',
            function: { name: 'web_search', arguments: '{"query":"openhorse"}' },
          },
        ],
      },
      { content: 'Final answer', model: 'test-model' },
    ]);

    const messages: Message[] = [
      { role: 'system', content: 'You are a bot.' },
      { role: 'user', content: 'Search' },
    ];
    const toolExecutor = jest.fn(async () => ({
      result: JSON.stringify({ success: false, error: 'Explicit approval is required.' }),
      permissionDecision: {
        behavior: 'ask' as const,
        approved: false,
        source: 'config_allow_blocked' as const,
        reason: 'Explicit approval is required.',
      },
    }));
    const events: QueryEvent[] = [];

    for await (const event of query({
      messages,
      tools: [askTool],
      toolExecutor,
      llm,
    })) {
      events.push(event);
    }

    expect(toolExecutor).toHaveBeenCalledWith('web_search', { query: 'openhorse' }, undefined, {
      callId: 'call-1',
      index: 0,
    });
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'tool_result',
        name: 'web_search',
        success: false,
      })
    );
  });

  test('stops after the authoritative boundary denies a tool', async () => {
    const llm = makeMockLLM([
      {
        content: '',
        model: 'test-model',
        toolCalls: [
          {
            id: 'call-1',
            type: 'function',
            function: { name: 'web_search', arguments: '{"query":"openhorse"}' },
          },
        ],
      },
      { content: 'Final answer', model: 'test-model' },
    ]);

    const messages: Message[] = [
      { role: 'system', content: 'You are a bot.' },
      { role: 'user', content: 'Search' },
    ];
    const toolExecutor = jest.fn(async () => ({
      result: JSON.stringify({ success: false, error: 'Denied by frozen project authority.' }),
      permissionDecision: {
        behavior: 'deny' as const,
        approved: false,
        source: 'config_deny' as const,
        reason: 'Denied by frozen project authority.',
      },
    }));
    const events: QueryEvent[] = [];

    for await (const event of query({
      messages,
      tools: [askTool],
      toolExecutor,
      llm,
    })) {
      events.push(event);
    }

    const toolResult = events.find(event => event.type === 'tool_result') as Extract<
      QueryEvent,
      { type: 'tool_result' }
    >;
    const complete = events.find(event => event.type === 'complete') as Extract<
      QueryEvent,
      { type: 'complete' }
    >;
    expect(toolExecutor).toHaveBeenCalledTimes(1);
    expect(toolResult.success).toBe(false);
    expect(toolResult.error).toContain('Denied by frozen project authority');
    expect(llm.chatStream).toHaveBeenCalledTimes(1);
    expect(complete.content).toContain('permission was denied');
    expect(complete.stats).toMatchObject({
      finishReason: 'blocked',
      llmRequests: 1,
      toolCalls: 1,
    });
  });

  test('stops the query loop when the Context Harness drift guard blocks a tool', async () => {
    const llm = makeMockLLM([
      {
        content: '',
        model: 'test-model',
        toolCalls: [
          {
            id: 'call-drift',
            type: 'function',
            function: { name: 'read_file', arguments: '{"path":"/drifted"}' },
          },
        ],
      },
    ]);
    const toolExecutor = jest.fn(async () => JSON.stringify({ success: true, output: 'unsafe' }));
    const harness = {
      assembleMessages: jest.fn((messages: Message[]) => messages),
      getCapsule: jest.fn(() => ({ summary: '' })),
      toJSON: jest.fn(() => ({})),
      recordAssistantResponse: jest.fn(),
      beforeToolUse: jest.fn(() => ({ status: 'block', reason: 'context drift' })),
      asToolBlockedResult: jest.fn(() =>
        JSON.stringify({ success: false, error: 'blocked by Context Harness' })
      ),
      beforeComplete: jest.fn(() => ({ canComplete: true })),
      recordToolResult: jest.fn(),
    };
    const events: QueryEvent[] = [];

    for await (const event of query({
      messages: [
        { role: 'system', content: 'You are a bot.' },
        { role: 'user', content: 'Read drifted context' },
      ],
      tools: [mockTool],
      toolExecutor,
      llm,
      harness: harness as any,
    })) {
      events.push(event);
    }

    expect(toolExecutor).not.toHaveBeenCalled();
    expect(harness.beforeToolUse).toHaveBeenCalledWith({
      name: 'read_file',
      args: { path: '/drifted' },
    });
    expect(events.find(event => event.type === 'permission_decision')).toMatchObject({
      decision: { approved: false, source: 'drift_guard' },
    });
    expect(events.find(event => event.type === 'tool_result')).toMatchObject({
      success: false,
      result: expect.stringContaining('blocked by Context Harness'),
    });
    expect(events.find(event => event.type === 'complete')).toMatchObject({
      stats: { finishReason: 'blocked', toolCalls: 1 },
    });
    expect(llm.chatStream).toHaveBeenCalledTimes(1);
  });

  test('an authoritative denial seals every remaining result in a serial tool-call batch', async () => {
    const llm = makeMockLLM([
      {
        content: '',
        model: 'test-model',
        toolCalls: [
          {
            id: 'call-1',
            type: 'function',
            function: { name: 'web_search', arguments: '{"query":"one"}' },
          },
          {
            id: 'call-2',
            type: 'function',
            function: { name: 'web_search', arguments: '{"query":"two"}' },
          },
          {
            id: 'call-3',
            type: 'function',
            function: { name: 'web_search', arguments: '{"query":"three"}' },
          },
        ],
      },
    ]);
    const messages: Message[] = [
      { role: 'system', content: 'You are a bot.' },
      { role: 'user', content: 'Search' },
    ];
    const toolExecutor = jest.fn(async () => ({
      result: JSON.stringify({ success: false, error: 'Denied by frozen project authority.' }),
      permissionDecision: {
        behavior: 'deny' as const,
        approved: false,
        source: 'config_deny' as const,
      },
    }));
    const events: QueryEvent[] = [];

    for await (const event of query({
      messages,
      tools: [askTool],
      toolExecutor,
      llm,
    })) {
      events.push(event);
    }

    expect(toolExecutor).toHaveBeenCalledTimes(1);
    expect(events.filter(event => event.type === 'tool_result').map(event => event.callId)).toEqual(
      ['call-1', 'call-2', 'call-3']
    );
    const assistantIndex = messages.findIndex(message => message.tool_calls?.length === 3);
    expect(
      messages.slice(assistantIndex, assistantIndex + 4).map(message => ({
        role: message.role,
        toolCallId: message.tool_call_id,
      }))
    ).toEqual([
      { role: 'assistant', toolCallId: undefined },
      { role: 'tool', toolCallId: 'call-1' },
      { role: 'tool', toolCallId: 'call-2' },
      { role: 'tool', toolCallId: 'call-3' },
    ]);
    expect(events.find(event => event.type === 'complete')).toMatchObject({
      type: 'complete',
      stats: { finishReason: 'blocked', toolCalls: 3 },
    });
  });

  test('does not inject extra user noise after failed tool results', async () => {
    const llm = makeMockLLM([
      {
        content: '',
        model: 'test-model',
        toolCalls: [
          {
            id: 'call-1',
            type: 'function',
            function: { name: 'read_file', arguments: '{"path":"/missing"}' },
          },
        ],
      },
      { content: 'The file is missing.', model: 'test-model' },
    ]);

    const messages: Message[] = [
      { role: 'system', content: 'You are a bot.' },
      { role: 'user', content: 'Read the file' },
    ];

    for await (const _event of query({
      messages,
      tools: [mockTool],
      toolExecutor: async () =>
        JSON.stringify({
          success: false,
          output: '',
          error: 'not found',
        }),
      llm,
    })) {
      // consume
    }

    expect(messages.map(message => message.role)).toEqual([
      'system',
      'user',
      'assistant',
      'tool',
      'assistant',
    ]);
    expect(messages.map(message => message.content).join('\n')).not.toContain(
      '[System] Tool read_file failed'
    );
    const secondRequest = (llm.chatStream as jest.Mock).mock.calls[1][0] as Message[];
    expect(secondRequest.map(message => message.content).join('\n')).not.toContain(
      '[System] Tool read_file failed'
    );
  });

  test('emits an approval receipt returned by the authoritative boundary', async () => {
    const llm = makeMockLLM([
      {
        content: '',
        model: 'test-model',
        toolCalls: [
          {
            id: 'call-1',
            type: 'function',
            function: { name: 'web_search', arguments: '{"query":"openhorse"}' },
          },
        ],
      },
      { content: 'Final answer', model: 'test-model' },
    ]);

    const messages: Message[] = [
      { role: 'system', content: 'You are a bot.' },
      { role: 'user', content: 'Search' },
    ];
    const toolExecutor = jest.fn(async () => ({
      result: JSON.stringify({ success: true, output: 'ok' }),
      permissionDecision: {
        behavior: 'ask' as const,
        approved: true,
        source: 'user' as const,
        reason: 'External query',
      },
    }));
    const events: QueryEvent[] = [];

    for await (const event of query({
      messages,
      tools: [askTool],
      toolExecutor,
      llm,
    })) {
      events.push(event);
    }

    expect(toolExecutor).toHaveBeenCalledWith('web_search', { query: 'openhorse' }, undefined, {
      callId: 'call-1',
      index: 0,
    });
    const eventTypes = events.map(event => event.type);
    expect(eventTypes.indexOf('permission_decision')).toBeGreaterThan(
      eventTypes.indexOf('tool_call')
    );
    expect(eventTypes.indexOf('permission_decision')).toBeLessThan(
      eventTypes.indexOf('tool_result')
    );
    expect(events.find(event => event.type === 'permission_decision')).toMatchObject({
      type: 'permission_decision',
      name: 'web_search',
      callId: 'call-1',
      decision: {
        behavior: 'ask',
        approved: true,
        source: 'user',
        reason: 'External query',
      },
    });
  });

  test('observes a user denial made inside the authoritative boundary', async () => {
    const llm = makeMockLLM([
      {
        content: '',
        model: 'test-model',
        toolCalls: [
          {
            id: 'call-1',
            type: 'function',
            function: { name: 'web_search', arguments: '{"query":"openhorse"}' },
          },
        ],
      },
      { content: 'Final answer', model: 'test-model' },
    ]);

    const messages: Message[] = [
      { role: 'system', content: 'You are a bot.' },
      { role: 'user', content: 'Search' },
    ];
    const toolExecutor = jest.fn(async () => ({
      result: JSON.stringify({ success: false, error: 'Tool approval was denied by user.' }),
      permissionDecision: {
        behavior: 'ask' as const,
        approved: false,
        source: 'user' as const,
        reason: 'External query',
      },
    }));
    const events: QueryEvent[] = [];

    for await (const event of query({
      messages,
      tools: [askTool],
      toolExecutor,
      llm,
    })) {
      events.push(event);
    }

    const toolResult = events.find(event => event.type === 'tool_result') as Extract<
      QueryEvent,
      { type: 'tool_result' }
    >;
    const decision = events.find(event => event.type === 'permission_decision') as Extract<
      QueryEvent,
      { type: 'permission_decision' }
    >;
    const complete = events.find(event => event.type === 'complete') as Extract<
      QueryEvent,
      { type: 'complete' }
    >;
    expect(toolExecutor).toHaveBeenCalledTimes(1);
    expect(decision.decision).toMatchObject({
      behavior: 'ask',
      approved: false,
      source: 'user',
      reason: 'External query',
    });
    expect(toolResult.success).toBe(false);
    expect(toolResult.error).toContain('denied by user');
    expect(llm.chatStream).toHaveBeenCalledTimes(1);
    expect(complete.content).toContain('permission was denied');
    expect(complete.stats).toMatchObject({
      finishReason: 'blocked',
      llmRequests: 1,
      toolCalls: 1,
    });
  });
});
