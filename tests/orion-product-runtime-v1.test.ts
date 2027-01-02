import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { execFileSync } from 'child_process';
import { tmpdir } from 'os';
import { join } from 'path';

import { Store } from '../src/framework/store';
import { AgentModeLifecycleController } from '../src/framework/agent-mode';
import type { OrionCodeTool } from '../src/framework/tool';
import type { HarnessState } from '../src/harness/types';
import { createBuiltinToolCatalogV1 } from '../src/runtime/builtin-tool-provider';
import { createFirstPartyCoreToolProviderV1 } from '../src/runtime/first-party-core-provider';
import { getProjectThreadsV2Dir } from '../src/product/paths';
import { OrionSessionRunnerV1 } from '../src/runtime/orion-session-runner';
import { createProductOrionRuntimeV1 } from '../src/runtime/product-orion-runtime';
import { isPlanReviewTurnInput, resolvePlanReviewV1 } from '../src/runtime/plan-review';
import {
  createFilesystemSkillProviderV1,
  type FilesystemSkillProviderV1,
} from '../src/runtime/skills';
import type { McpConnectionV1, McpConnectorV1 } from '../src/runtime/mcp';
import {
  materializeLegacyThreadV1,
  resolveSessionStorageV1,
} from '../src/runtime/legacy-thread-materializer';
import { ThreadEventStore } from '../src/runtime/thread-event-store';
import type { SubagentThreadReceiptV1 } from '../src/runtime/subagent-thread-runtime';
import { parsePlanReceiptV1, parseTurnCommitV1 } from '../src/runtime/turn-commit';
import type { UiEventSink } from '../src/runtime/ui-events';
import type { OrionCodeCLIConfig } from '../src/services/config';
import { CompactCoordinator } from '../src/services/compact/coordinator';
import { assertToolCallGroups } from '../src/services/compact/tool-call-groups';
import { createGoal } from '../src/services/goal-storage';
import type { LLMResponse, LLMService, Message } from '../src/services/llm';
import { createContextUsageSnapshot } from '../src/services/model-context';
import { toLLMProviderError } from '../src/services/provider-diagnostics';
import {
  appendSessionMessage,
  appendSessionMessages,
  commitSessionCompactCheckpoint,
  createSession,
  loadSessionRestoreBundle,
  loadSessionTranscriptMessages,
  type SessionMeta,
} from '../src/services/session-storage';

describe('v0.2.0 product OrionRuntime cutover', () => {
  let root: string;
  let projectPath: string;
  let previousConfigDir: string | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'orion-product-runtime-'));
    projectPath = join(root, 'project');
    mkdirSync(projectPath, { recursive: true });
    previousConfigDir = process.env.ORION_CODE_CONFIG_DIR;
    process.env.ORION_CODE_CONFIG_DIR = join(root, 'config');
  });

  afterEach(() => {
    if (previousConfigDir === undefined) delete process.env.ORION_CODE_CONFIG_DIR;
    else process.env.ORION_CODE_CONFIG_DIR = previousConfigDir;
    rmSync(root, { recursive: true, force: true });
  });

  test('imports a legacy Session and commits one model turn through the sole runtime spine', async () => {
    const session = createLegacySession('legacy context');
    const llm = createFakeLlm([{ content: 'durable answer', model: 'model-test' }]);
    const fixture = createProductFixture(llm);
    const runtime = createProductOrionRuntimeV1(fixture, session.id);

    await runtime.start();
    expect(resolveSessionStorageV1(projectPath, session.id)).toMatchObject({ kind: 'thread' });
    expect(
      runtime.thread.dispatch({
        type: 'turn.start',
        data: { input: 'continue from the imported facts', mode: 'build' },
      })
    ).toMatchObject({ status: 'started' });
    await runtime.thread.waitForIdle();

    const request = llm.chatStream.mock.calls[0]?.[0] as Message[];
    expect(request).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ role: 'user', content: 'legacy context' }),
        expect.objectContaining({ role: 'user', content: 'continue from the imported facts' }),
      ])
    );
    const projection = runtime.thread.getProjection();
    const turn = Object.values(projection.turns).find(
      value => value.input === 'continue from the imported facts'
    );
    expect(turn).toMatchObject({ status: 'completed', commit: expect.any(Object) });
    expect(
      runtime.graph.eventStore
        .replay(0)
        .events.filter(event => event.payload.type === 'capability.receipt')
    ).toHaveLength(1);
    expect(fixture.store.getSnapshot()).toMatchObject({
      conversationHistory: expect.arrayContaining([
        expect.objectContaining({ role: 'assistant', content: 'durable answer' }),
      ]),
      lastLoopStats: expect.objectContaining({ llmRequests: 1 }),
      contextUsage: expect.objectContaining({
        modelId: 'model-test',
        usedTokens: expect.any(Number),
        percent: expect.any(Number),
      }),
    });

    await runtime.close('integration complete');
    expect(runtime.state).toBe('closed');
  });

  test('starts from the exact Store verified by the typed Session activation bundle', async () => {
    const session = createLegacySession('typed activation context');
    materializeLegacyThreadV1({ projectPath, sessionId: session.id });
    const activation = loadSessionRestoreBundle(session.id).runtimeActivation;
    expect(activation).toBeDefined();
    expect(activation?.view).toMatchObject({
      sessionId: session.id,
      threadId: activation?.threadId,
      cursor: activation?.cursor,
      projectionDigest: activation?.projectionDigest,
    });
    const runtime = createProductOrionRuntimeV1(
      createProductFixture(createFakeLlm([])),
      session.id,
      activation
    );

    await runtime.start();

    expect(runtime.graph.eventStore).toBe(activation?.store);
    expect(runtime.graph.eventStore.getCursor()).toBeGreaterThanOrEqual(activation?.cursor ?? 0);
    await runtime.close('typed activation verified');
  });

  test('resumes from the active legacy compact checkpoint while keeping imported scrollback', async () => {
    const session = createLegacySession('Archived before both compactions');
    const usage = createContextUsageSnapshot({ modelId: 'model-test', usedTokens: 100 });
    const checkpoint = (sourceMessageCount: number, content: string) =>
      commitSessionCompactCheckpoint({
        sessionId: session.id,
        mode: 'threshold',
        modelId: 'model-test',
        sourceMessageCount,
        transcriptStartMessageIndex: 0,
        modelHistory: [{ role: 'user', content }],
        summary: { text: content, generatedAt: Date.now(), source: 'llm' },
        beforeUsage: usage,
        afterUsage: usage,
      });
    checkpoint(1, 'Superseded compact summary');
    appendSessionMessage(session.id, {
      role: 'assistant',
      content: 'Archived between the two compactions',
      timestamp: Date.now(),
    });
    checkpoint(2, 'Latest compact summary');
    appendSessionMessages(session.id, [
      { role: 'user', content: 'User after second compaction', timestamp: Date.now() },
      { role: 'assistant', content: 'Answer after second compaction', timestamp: Date.now() },
    ]);

    const llm = createFakeLlm([{ content: 'Durable reply', model: 'model-test' }]);
    const runtime = createProductOrionRuntimeV1(createProductFixture(llm), session.id);
    await runtime.start();
    try {
      runtime.thread.dispatch({
        type: 'turn.start',
        data: { input: 'Continue from the latest context', mode: 'build' },
      });
      await runtime.thread.waitForIdle();
      const history = llm.chatStream.mock.calls[0]?.[0].filter(
        message => message.role !== 'system'
      );
      expect(history?.map(message => message.content)).toEqual([
        'Latest compact summary',
        'User after second compaction',
        'Answer after second compaction',
        'Continue from the latest context',
      ]);
      expect(loadSessionTranscriptMessages(session.id).map(message => message.content)).toEqual(
        expect.arrayContaining([
          'Archived before both compactions',
          'Archived between the two compactions',
        ])
      );
    } finally {
      await runtime.close('compacted import verified');
    }
  });

  test.each([
    {
      label: 'empty build response',
      mode: 'build',
      content: '',
      reasoning: '',
      code: 'empty_output',
    },
    {
      label: 'reasoning-only build response',
      mode: 'build',
      content: '',
      reasoning: 'Checking history',
      code: 'no_visible_output',
    },
    {
      label: 'invisible plan response',
      mode: 'plan',
      content: '\x1b[0m\u200b \n',
      reasoning: '',
      code: 'no_visible_output',
    },
  ] as const)(
    'persists a failed turn for $label and allows recovery',
    async ({ mode, content, reasoning, code }) => {
      const session = createLegacySession('previous conversation');
      const llm = createFakeLlm([{ content: 'Recovered response', model: 'model-test' }]);
      llm.chatStream.mockImplementationOnce(async (_messages, callbacks) => {
        if (typeof callbacks !== 'function') {
          if (reasoning) callbacks?.onThinkingText?.(reasoning);
          if (content) callbacks?.onChunk?.(content);
        }
        return {
          content,
          finishReason: 'stop',
          model: 'model-test',
          usage: { promptTokens: 44, completionTokens: 12 },
        };
      });
      const fixture = createProductFixture(llm);
      const runtime = createProductOrionRuntimeV1(fixture, session.id);
      await runtime.start();
      try {
        const admission = runtime.thread.dispatch({
          type: 'turn.start',
          data: { input: 'Continue from the saved state', mode },
        });
        if (admission.status !== 'started') throw new Error('Expected a started turn');
        await runtime.thread.waitForIdle();

        expect(llm.chatStream).toHaveBeenCalledTimes(1);
        const { turnId } = admission;
        const projection = runtime.thread.getProjection();
        expect(projection.turns[turnId]).toMatchObject({
          status: 'failed',
          commit: { terminal: 'failed' },
        });
        const receipt = parseTurnCommitV1(projection.turns[turnId]!.commit!.receipt);
        expect(receipt.error).toContain('Model returned no visible response');
        expect(receipt.planReceipt).toBeUndefined();
        expect(JSON.parse(receipt.stopDecision!)).toMatchObject({
          status: 'failed',
          disposition: 'resume_allowed',
          reason: { code },
          resources: { llmRequests: { used: 1 }, toolCalls: { used: 0 } },
          nextActions: expect.arrayContaining([expect.objectContaining({ kind: 'retry' })]),
        });
        expect(
          Object.values(projection.items).filter(
            item => item.turnId === turnId && item.kind === 'message' && item.role === 'assistant'
          )
        ).toEqual([]);
        expect(
          fixture.store
            .getSnapshot()
            .conversationHistory.filter(message => message.role !== 'system')
            .map(message => message.role)
        ).toEqual(['user', 'user']);
        expect(
          runtime.graph.eventStore
            .replay(0)
            .events.filter(event => event.turnId === turnId && event.payload.type === 'turn.failed')
        ).toHaveLength(1);

        const next = runtime.thread.dispatch({
          type: 'turn.start',
          data: { input: 'Give a short checkpoint first', mode: 'build' },
        });
        if (next.status !== 'started') throw new Error('Expected a new turn after the failure');
        await runtime.thread.waitForIdle();
        expect(llm.chatStream).toHaveBeenCalledTimes(2);
        expect(runtime.thread.getProjection().turns[next.turnId]).toMatchObject({
          status: 'completed',
          commit: { terminal: 'completed' },
        });
      } finally {
        await runtime.close('empty-output regression checked');
      }
    }
  );

  test.each([
    { label: 'successful tool', success: true },
    { label: 'failed tool', success: false },
  ])('delivers the $label result before reporting empty model output', async ({ success }) => {
    const session = createSession(projectPath, 'model-test');
    const llm = createFakeLlm([
      {
        content: '',
        model: 'model-test',
        toolCalls: [
          {
            id: 'partial-tool',
            type: 'function',
            function: { name: 'read_file', arguments: '{"path":"README.md"}' },
          },
        ],
      },
      { content: '', model: 'model-test' },
    ]);
    const execute = jest.fn(async () =>
      success ? { success, output: 'read evidence' } : { success, output: '', error: 'read failed' }
    );
    const fixture = createProductFixture(llm, readFileTool(execute));
    const runtime = createProductOrionRuntimeV1(fixture, session.id);
    await runtime.start();
    try {
      const admission = runtime.thread.dispatch({
        type: 'turn.start',
        data: { input: 'Read README.md', mode: 'build' },
      });
      if (admission.status !== 'started') throw new Error('Expected a started turn');
      await runtime.thread.waitForIdle();

      expect(execute).toHaveBeenCalledTimes(1);
      expect(llm.chatStream).toHaveBeenCalledTimes(2);
      const toolResult = llm.chatStream.mock.calls[1][0].find(
        message => message.role === 'tool' && message.tool_call_id === 'partial-tool'
      );
      expect(JSON.parse(toolResult!.content)).toMatchObject({ success });
      const { turnId } = admission;
      const projection = runtime.thread.getProjection();
      expect(projection.turns[turnId]).toMatchObject({
        status: 'failed',
        commit: { terminal: 'failed' },
      });
      const receipt = parseTurnCommitV1(projection.turns[turnId]!.commit!.receipt);
      expect(JSON.parse(receipt.stopDecision!)).toMatchObject({
        status: 'failed',
        reason: { code: 'empty_output' },
        resources: { llmRequests: { used: 2 }, toolCalls: { used: 1 } },
        nextActions: expect.arrayContaining([expect.objectContaining({ kind: 'inspect' })]),
      });
      expect(
        runtime.graph.eventStore
          .replay(0)
          .events.filter(event => event.turnId === turnId && event.payload.type === 'tool.receipt')
      ).toHaveLength(1);
      const history = fixture.store.getSnapshot().conversationHistory;
      expect(history.at(-1)).toMatchObject({ role: 'tool', tool_call_id: 'partial-tool' });
      assertToolCallGroups(history);
    } finally {
      await runtime.close('partial-turn regression checked');
    }
  });

  test('repairs an interrupted imported tool group before the next provider request', async () => {
    const session = createSession(projectPath, 'model-test');
    appendSessionMessages(session.id, [
      { role: 'user', content: 'inspect both files', timestamp: Date.now() },
      {
        role: 'assistant',
        content: '',
        timestamp: Date.now(),
        tool_calls: [
          {
            id: 'call-first',
            type: 'function',
            function: { name: 'read_file', arguments: '{"path":"one.txt"}' },
          },
          {
            id: 'call-second',
            type: 'function',
            function: { name: 'read_file', arguments: '{"path":"two.txt"}' },
          },
        ],
      },
    ]);
    const llm = createFakeLlm([{ content: 'continued safely', model: 'model-test' }]);
    const runtime = createProductOrionRuntimeV1(createProductFixture(llm), session.id);

    await runtime.start();
    runtime.thread.dispatch({
      type: 'turn.start',
      data: { input: 'continue after the interruption', mode: 'build' },
    });
    await runtime.thread.waitForIdle();

    const request = llm.chatStream.mock.calls[0]?.[0] as Message[];
    expect(() =>
      assertToolCallGroups(request.filter(message => message.role !== 'system'))
    ).not.toThrow();
    expect(request).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ role: 'user', content: 'inspect both files' }),
        expect.objectContaining({ role: 'tool', tool_call_id: 'call-first' }),
        expect.objectContaining({ role: 'tool', tool_call_id: 'call-second' }),
        expect.objectContaining({ role: 'user', content: 'continue after the interruption' }),
      ])
    );
    const repairedResults = request.filter(message => message.role === 'tool');
    expect(repairedResults).toHaveLength(2);
    for (const result of repairedResults) {
      expect(JSON.parse(result.content)).toMatchObject({ success: false, status: 'cancelled' });
    }

    await runtime.close('repaired import verified');
  });

  test('persists interruption when the provider stream aborts before visible output', async () => {
    const session = createSession(projectPath, 'model-test');
    const llm = createFakeLlm([]);
    let signalStarted!: () => void;
    const started = new Promise<void>(resolve => {
      signalStarted = resolve;
    });
    llm.chatStream.mockImplementationOnce(async (_messages, _callbacks, _tools, options) => {
      const signal = options?.abortSignal;
      if (!signal) throw new Error('Expected a cancellable request');
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        signalStarted();
      });
    });
    const runtime = createProductOrionRuntimeV1(createProductFixture(llm), session.id);
    await runtime.start();
    try {
      const admission = runtime.thread.dispatch({
        type: 'turn.start',
        data: { input: 'Wait for the provider', mode: 'build' },
      });
      if (admission.status !== 'started') throw new Error('Expected a started turn');
      await started;
      runtime.thread.dispatch({ type: 'turn.interrupt', data: { reason: 'user stopped' } });
      await runtime.thread.waitForIdle();

      const turn = runtime.thread.getProjection().turns[admission.turnId]!;
      expect(turn).toMatchObject({ status: 'interrupted', commit: { terminal: 'interrupted' } });
      const receipt = parseTurnCommitV1(turn.commit!.receipt);
      expect(JSON.parse(receipt.stopDecision!)).toMatchObject({
        status: 'cancelled',
        reason: { code: 'cancelled' },
      });
    } finally {
      await runtime.close('interruption regression checked');
    }
  });

  test('switches Session ownership only after the previous Thread has drained and closed', async () => {
    const first = createLegacySession('first legacy turn');
    const second = createLegacySession('second legacy turn');
    const llm = createFakeLlm([
      { content: 'first answer', model: 'model-test' },
      { content: 'second answer', model: 'model-test' },
    ]);
    const fixture = createProductFixture(llm);
    const events = createUiSink();
    const runtimes: ReturnType<typeof createProductOrionRuntimeV1>[] = [];
    let sessionId = first.id;
    const runner = new OrionSessionRunnerV1({
      eventSink: events.sink,
      getSessionId: () => sessionId,
      createRuntime: id => {
        const runtime = createProductOrionRuntimeV1(fixture, id);
        runtimes.push(runtime);
        return runtime;
      },
      mode: 'auto',
    });

    await runner.runInput('work in first');
    expect(runtimes).toHaveLength(1);
    expect(runtimes[0].state).toBe('started');

    sessionId = second.id;
    await runner.runInput('work in second');
    expect(runtimes).toHaveLength(2);
    expect(runtimes[0].state).toBe('closed');
    expect(runtimes[1].state).toBe('started');
    expect(events.appended.filter(entry => entry.title === 'you')).toHaveLength(2);
    expect(
      llm.chatStream.mock.calls.map(
        call => (call[0] as Message[]).filter(message => message.role === 'user').at(-1)?.content
      )
    ).toEqual(['work in first', 'work in second']);

    await runner.close('test complete');
    expect(runtimes[1].state).toBe('closed');
    await expect(runner.runInput('must not restart')).rejects.toThrow('closed');
  });

  test('replays a resumed v2 Thread exactly once without starting another model turn', async () => {
    const session = createLegacySession('legacy resume context');
    const llm = createFakeLlm([{ content: 'durable resume answer', model: 'model-test' }]);
    const fixture = createProductFixture(llm);
    const events = createUiSink();
    const runtimes: ReturnType<typeof createProductOrionRuntimeV1>[] = [];
    const runner = new OrionSessionRunnerV1({
      eventSink: events.sink,
      getSessionId: () => session.id,
      createRuntime: id => {
        const runtime = createProductOrionRuntimeV1(fixture, id);
        runtimes.push(runtime);
        return runtime;
      },
      mode: 'build',
    });

    await runner.runInput('durable user request');
    events.appended.splice(0);
    await runner.restoreSession();

    expect(events.clears).toHaveLength(1);
    expect(runtimes).toHaveLength(2);
    expect(runtimes[0].state).toBe('closed');
    expect(runtimes[1].state).toBe('started');
    expect(events.appended.filter(entry => entry.content === 'durable user request')).toHaveLength(
      1
    );
    expect(events.appended.filter(entry => entry.content === 'durable resume answer')).toHaveLength(
      1
    );
    expect(llm.chatStream).toHaveBeenCalledTimes(1);

    await runner.close('resume replay complete');
  });

  test('keeps an incomplete Session Runtime close fail-closed across duplicate calls', async () => {
    const session = createLegacySession('cleanup report context');
    const llm = createFakeLlm([{ content: 'cleanup report answer', model: 'model-test' }]);
    const fixture = createProductFixture(llm);
    const events = createUiSink();
    const runtimes: ReturnType<typeof createProductOrionRuntimeV1>[] = [];
    const runner = new OrionSessionRunnerV1({
      eventSink: events.sink,
      getSessionId: () => session.id,
      createRuntime: id => {
        const runtime = createProductOrionRuntimeV1(fixture, id);
        runtimes.push(runtime);
        return runtime;
      },
    });

    await runner.runInput('start the runtime before cleanup');
    expect(runtimes).toHaveLength(1);
    runtimes[0].graph.scope.register('controlled-close-failure', () => {
      throw new Error('controlled close failure');
    });

    const first = runner.close('verified cleanup failure');
    const retry = runner.close('must not hide the first result');
    expect(retry).toBe(first);
    await expect(first).rejects.toThrow('cleanup was incomplete');
    await expect(retry).rejects.toThrow('cleanup was incomplete');
    expect(runtimes[0].state).toBe('closed');
  });

  test('preserves the bounded surface during a same-session runtime rebind', async () => {
    const session = createLegacySession('same-session rebind context');
    const llm = createFakeLlm([{ content: 'visible answer', model: 'model-test' }]);
    const fixture = createProductFixture(llm);
    const events = createUiSink();
    const runner = new OrionSessionRunnerV1({
      eventSink: events.sink,
      getSessionId: () => session.id,
      createRuntime: id => createProductOrionRuntimeV1(fixture, id),
      replayHistoryOnRestore: false,
      mode: 'build',
    });

    await runner.runInput('visible request');
    await runner.restoreSession();

    expect(events.clears).toHaveLength(0);
    expect(events.appended).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ content: 'visible request' }),
        expect.objectContaining({ content: 'visible answer' }),
      ])
    );
    expect(llm.chatStream).toHaveBeenCalledTimes(1);

    await runner.close('bounded rebind complete');
  });

  test('routes explicit compact through the active runtime maintenance turn', async () => {
    const session = createLegacySession('compact source');
    for (let index = 0; index < 8; index += 1) {
      appendSessionMessage(session.id, {
        role: 'user',
        content: `durable compact message ${index}`,
        timestamp: Date.now() + index,
      });
    }
    const llm = createFakeLlm([{ content: 'normal answer', model: 'model-test' }]);
    llm.chat.mockResolvedValue({ content: 'bounded compact summary', model: 'model-test' });
    const fixture = createProductFixture(llm);
    const runtime = createProductOrionRuntimeV1(
      {
        ...fixture,
        compactCoordinator: new CompactCoordinator({ modelId: 'model-test', llm }),
      },
      session.id
    );
    const events = createUiSink();
    const runner = new OrionSessionRunnerV1({
      eventSink: events.sink,
      getSessionId: () => session.id,
      createRuntime: () => runtime,
      mode: 'build',
    });

    await runner.runInput('establish an authoritative TurnCommit before compacting');
    const result = await runner.compact({ maxMessages: 1, focus: 'retain durable facts' });

    const compactEvents = runtime.graph.compactPersistence.listCompactEvents();
    expect({ result, compactEvents }).toMatchObject({
      result: { status: 'completed', turnId: expect.any(String) },
      compactEvents: [
        expect.objectContaining({ payload: expect.objectContaining({ type: 'compact.started' }) }),
        expect.objectContaining({
          payload: expect.objectContaining({ type: 'compact.completed' }),
        }),
      ],
    });
    expect(runtime.graph.compactPersistence.loadModelVisibleHistory()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ content: expect.stringContaining('bounded compact summary') }),
      ])
    );

    await runner.close('compact integration complete');
  });

  test('routes an ask decision through the product approval channel before executing', async () => {
    const session = createLegacySession('approval context');
    const execute = jest.fn(async () => ({ success: true, output: 'written' }));
    const tool: OrionCodeTool = {
      ...readFileTool(),
      name: 'write_file',
      description: 'Write a workspace file',
      execute,
      checkPermissions: () => ({ behavior: 'ask', reason: 'writes workspace state' }),
      isReadOnly: () => false,
      isFileEdit: () => true,
    };
    const llm = createFakeLlm([
      {
        content: '',
        model: 'model-test',
        toolCalls: [
          {
            id: 'write-call-1',
            type: 'function',
            function: {
              name: 'write_file',
              arguments: JSON.stringify({ path: 'approval.txt', content: 'approved' }),
            },
          },
        ],
      },
      { content: 'write complete', model: 'model-test' },
    ]);
    const approvalHandler = jest.fn(async () => true);
    const config: OrionCodeCLIConfig = {
      apiKey: 'test-only',
      model: 'model-test',
      toolConfirmation: 'ask',
      name: 'orion-product-test',
      mode: 'development',
      logLevel: 'error',
    };
    const store = new Store({ config, tools: [tool], currentModel: 'model-test' });
    const runtime = createProductOrionRuntimeV1(
      {
        cwd: projectPath,
        config,
        store,
        llm,
        toolCatalog: createBuiltinToolCatalogV1([tool], {
          context: { cwd: projectPath, config: { name: config.name, mode: config.mode } },
        }),
        approvalHandler,
      },
      session.id
    );

    await runtime.start();
    expect(
      runtime.thread.dispatch({
        type: 'turn.start',
        data: { input: 'Use write_file to save approval.txt', mode: 'build' },
      })
    ).toMatchObject({ status: 'started' });
    await runtime.thread.waitForIdle();

    expect(approvalHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'write_file',
        args: { path: 'approval.txt', content: 'approved' },
        reason: 'writes workspace state',
      })
    );
    expect(execute).toHaveBeenCalledTimes(1);
    const item = Object.values(runtime.thread.getProjection().items).find(
      value => value.kind === 'command' && value.name === 'write_file'
    );
    expect(item?.receipt).toBeDefined();
    expect(JSON.parse(item!.receipt!)).toMatchObject({
      terminal: 'completed',
      approval: { approved: true, source: 'user' },
    });

    await runtime.close('approval integration complete');
  });

  test('keeps an explicit deny above AUTO and records a zero-side-effect receipt', async () => {
    const session = createLegacySession('auto deny context');
    const execute = jest.fn(async () => ({ success: true, output: 'must not execute' }));
    const tool: OrionCodeTool = {
      ...readFileTool(),
      name: 'write_file',
      description: 'Write a workspace file',
      execute,
      checkPermissions: () => ({ behavior: 'ask', reason: 'writes workspace state' }),
      isReadOnly: () => false,
      isFileEdit: () => true,
    };
    const llm = createFakeLlm([
      {
        content: '',
        model: 'model-test',
        toolCalls: [
          {
            id: 'auto-deny-write-1',
            type: 'function',
            function: {
              name: 'write_file',
              arguments: JSON.stringify({ path: 'denied.txt', content: 'must not exist' }),
            },
          },
        ],
      },
      { content: 'write was denied', model: 'model-test' },
    ]);
    const config: OrionCodeCLIConfig = {
      apiKey: 'test-only',
      model: 'model-test',
      toolConfirmation: 'deny',
      name: 'orion-product-test',
      mode: 'development',
      logLevel: 'error',
    };
    const store = new Store({ config, tools: [tool], currentModel: 'model-test' });
    const runtime = createProductOrionRuntimeV1(
      {
        cwd: projectPath,
        config,
        store,
        llm,
        toolCatalog: createBuiltinToolCatalogV1([tool], {
          context: { cwd: projectPath, config: { name: config.name, mode: config.mode } },
        }),
      },
      session.id
    );

    await runtime.start();
    runtime.thread.dispatch({
      type: 'turn.start',
      data: { input: 'Try to write while AUTO is explicitly denied', mode: 'auto' },
    });
    await runtime.thread.waitForIdle();

    expect(execute).not.toHaveBeenCalled();
    expect(existsSync(join(projectPath, 'denied.txt'))).toBe(false);
    const item = Object.values(runtime.thread.getProjection().items).find(
      value => value.kind === 'command' && value.name === 'write_file'
    );
    expect(JSON.parse(item!.receipt!)).toMatchObject({
      terminal: 'failed',
      terminalPhase: 'capability',
      success: false,
    });
    const capabilityEvent = runtime.graph.eventStore
      .replay(0)
      .events.find(event => event.payload.type === 'capability.receipt');
    const capability =
      capabilityEvent?.payload.type === 'capability.receipt'
        ? JSON.parse(capabilityEvent.payload.data.receipt)
        : undefined;
    expect(capability?.hiddenToolReasons).toMatchObject({
      write_file: 'Authority denies mutating capabilities.',
    });

    await runtime.close('auto deny complete');
  });

  test('pauses autonomous Goal continuation after an empty provider response', async () => {
    const session = createSession(projectPath, 'model-test');
    const llm = createFakeLlm([
      {
        content: '',
        model: 'model-test',
        usage: { promptTokens: 10, completionTokens: 5 },
      },
    ]);
    const fixture = createProductFixture(llm);
    fixture.config.agentLoop = { continuation: 'agent' };
    const runtime = createProductOrionRuntimeV1(fixture, session.id);
    await runtime.start();
    try {
      await runtime.controlGoal({
        action: 'create',
        objective: 'Inspect the code and write a report',
      });
      await runtime.thread.waitForIdle();

      expect(llm.chatStream).toHaveBeenCalledTimes(1);
      expect(runtime.graph.goal.state).toMatchObject({
        status: 'paused',
        tokensUsed: 15,
        lastStopDecision: {
          status: 'failed',
          disposition: 'pause_scope',
          reason: { code: 'empty_output' },
        },
      });
      const turns = Object.values(runtime.thread.getProjection().turns).filter(
        turn => turn.mode === 'goal'
      );
      expect(turns).toHaveLength(1);
      expect(turns[0]).toMatchObject({ status: 'failed', commit: { terminal: 'failed' } });
    } finally {
      await runtime.close('empty Goal regression checked');
    }
  });

  test('keeps an authentication failure resumable without starting work on reopen', async () => {
    const session = createSession(projectPath, 'model-test');
    const llm = createFakeLlm([]);
    llm.chatStream.mockRejectedValue(
      toLLMProviderError(Object.assign(new Error('fixture authorization error'), { status: 401 }))
    );
    const fixture = createProductFixture(llm);
    const runtime = createProductOrionRuntimeV1(fixture, session.id);
    const paused = {
      status: 'paused',
      lastStopDecision: {
        status: 'failed',
        disposition: 'pause_scope',
        reason: { code: 'provider_auth_failed' },
      },
    };
    await runtime.start();
    try {
      await runtime.controlGoal({ action: 'create', objective: 'Verify by running npm test.' });
      await runtime.thread.waitForIdle();
      expect(runtime.graph.goal.state).toMatchObject(paused);
      expect(llm.chatStream).toHaveBeenCalledTimes(1);
      const turns = Object.values(runtime.thread.getProjection().turns).filter(
        turn => turn.mode === 'goal'
      );
      expect(turns).toHaveLength(1);
      expect(turns[0]).toMatchObject({ status: 'failed', commit: { terminal: 'failed' } });
    } finally {
      await runtime.close('provider failure recorded');
    }

    const reopened = createProductOrionRuntimeV1(fixture, session.id);
    await reopened.start();
    try {
      await reopened.thread.waitForIdle();
      expect(reopened.graph.goal.state).toMatchObject(paused);
      expect(llm.chatStream).toHaveBeenCalledTimes(1);
      await reopened.controlGoal({ action: 'resume' });
      await reopened.thread.waitForIdle();
      expect(llm.chatStream).toHaveBeenCalledTimes(2);
      expect(reopened.graph.goal.state).toMatchObject(paused);
    } finally {
      await reopened.close('explicit provider retry verified');
    }
  });

  test.each([false, true])(
    'delivers the Goal reply with or without artifact evidence (with tools: %s)',
    async withTools => {
      const session = createSession(projectPath, 'model-test');
      const usage = { promptTokens: 10, completionTokens: 5 };
      const answer = {
        content: 'I have completed the requested work.',
        model: 'model-test',
        usage,
        endTurn: true,
      };
      const toolCall = (name: string, args: Record<string, unknown>): LLMResponse => ({
        content: '',
        model: 'model-test',
        usage,
        toolCalls: [
          {
            id: name,
            type: 'function',
            function: { name, arguments: JSON.stringify(args) },
          },
        ],
      });
      const llm = createFakeLlm(
        withTools
          ? [
              toolCall('write_file', { path: 'proof.txt', content: 'TARGET_COMPLETE\n' }),
              toolCall('read_file', { path: './proof.txt' }),
              answer,
            ]
          : [answer]
      );
      const fixture = createProductFixture(llm);
      fixture.config.agentLoop = { continuation: 'manual' };
      const core = createFirstPartyCoreToolProviderV1({
        context: {
          cwd: projectPath,
          config: { name: fixture.config.name, mode: fixture.config.mode },
        },
      });
      const options = { ...fixture, toolCatalog: core.catalog, approvalHandler: async () => true };
      const runtime = createProductOrionRuntimeV1(options, session.id);
      await runtime.start();
      const status = withTools ? 'completed' : 'paused';
      try {
        await runtime.controlGoal({
          action: 'create',
          objective: 'Create proof.txt containing TARGET_COMPLETE.',
        });
        await runtime.thread.waitForIdle();
        const turn = Object.values(runtime.thread.getProjection().turns).find(
          item => item.mode === 'goal'
        );
        expect(turn).toMatchObject({ status: 'completed', commit: { terminal: 'completed' } });
        expect(llm.chatStream).toHaveBeenCalledTimes(withTools ? 3 : 1);
        const projection = runtime.thread.getProjection();
        expect(turn!.itemIds.map(id => projection.items[id])).toContainEqual(
          expect.objectContaining({
            role: 'assistant',
            status: 'completed',
            content: answer.content,
          })
        );
        const receipt = parseTurnCommitV1(turn!.commit!.receipt);
        expect(JSON.parse(receipt.history)).toContainEqual(
          expect.objectContaining({ role: 'assistant', content: answer.content })
        );
        expect(JSON.parse(receipt.goalState!)).toMatchObject({ status });
        const state = JSON.parse(receipt.taskContext) as HarnessState;
        expect(state.contract?.criteria).toEqual([
          expect.objectContaining({
            status: withTools ? 'passed' : 'pending',
            evidenceRefs: withTools ? [expect.any(String), expect.any(String)] : [],
          }),
        ]);
        if (withTools) {
          expect(readFileSync(join(projectPath, 'proof.txt'), 'utf8')).toBe('TARGET_COMPLETE\n');
          expect(receipt.toolReceiptDigests).toHaveLength(2);
          expect(JSON.parse(receipt.stopDecision!).evidenceRefs).toEqual(
            state.contract?.criteria?.[0].evidenceRefs
          );
        } else {
          expect(existsSync(join(projectPath, 'proof.txt'))).toBe(false);
          expect(receipt.toolReceiptDigests).toHaveLength(0);
          expect(JSON.parse(receipt.stopDecision!)).toMatchObject({
            scope: 'request',
            status: 'completed',
          });
          expect(JSON.parse(receipt.goalState!)).toMatchObject({
            lastStopDecision: {
              scope: 'goal',
              status: 'stopped',
              disposition: 'pause_scope',
              reason: { code: 'goal_verification_pending' },
            },
          });
        }
      } finally {
        await runtime.close('artifact proof checked');
      }

      const requestCount = llm.chatStream.mock.calls.length;
      const reopened = createProductOrionRuntimeV1(options, session.id);
      await reopened.start();
      try {
        expect(reopened.graph.goal.state?.status).toBe(status);
        expect(llm.chatStream).toHaveBeenCalledTimes(requestCount);
        if (withTools) {
          const previous = reopened.graph.taskContext.exportState();
          await reopened.controlGoal({ action: 'clear' });
          await reopened.thread.waitForIdle();
          const objective = 'Review the follow-up delivery.';
          await reopened.controlGoal({ action: 'create', objective });
          await reopened.thread.waitForIdle();
          const state = reopened.graph.taskContext.exportState();
          expect(reopened.graph.goal.state).toMatchObject({ status: 'paused', objective });
          expect(state.taskEpoch).toBe(previous.taskEpoch! + 1);
          expect(state.goalTaskId).not.toBe(previous.goalTaskId);
          expect(state.contract?.objective).toBe(objective);
          expect(state.contract?.criteria).toEqual([]);
        }
      } finally {
        await reopened.close('artifact proof restored');
      }
    }
  );

  test('keeps verification and subsequent tool work in one Goal turn until verified completion', async () => {
    writeFileSync(
      join(projectPath, 'package.json'),
      JSON.stringify({
        name: 'goal-checkpoint-fixture',
        private: true,
        scripts: { test: 'node verify.cjs' },
      })
    );
    writeFileSync(
      join(projectPath, 'verify.cjs'),
      "require('node:assert/strict').equal(2 + 2, 4); console.log('CHECKPOINT_TEST_OK');\n"
    );
    const session = createSession(projectPath, 'model-test');
    const llm = createFakeLlm([
      {
        content: '',
        model: 'model-test',
        usage: { promptTokens: 10, completionTokens: 5 },
        toolCalls: [
          {
            id: 'checkpoint-test',
            type: 'function',
            function: {
              name: 'exec_command',
              arguments: JSON.stringify({ command: 'npm test', cwd: '.' }),
            },
          },
        ],
      },
      {
        content: '',
        model: 'model-test',
        usage: { promptTokens: 10, completionTokens: 5 },
        toolCalls: [
          {
            id: 'checkpoint-read',
            type: 'function',
            function: {
              name: 'read_file',
              arguments: JSON.stringify({ path: 'verify.cjs' }),
            },
          },
        ],
      },
      {
        content: 'npm test passed for this fixture.',
        model: 'model-test',
        usage: { promptTokens: 10, completionTokens: 5 },
      },
    ]);
    const fixture = createProductFixture(llm);
    fixture.config.agentLoop = {
      continuation: 'agent',
      goalBudget: { maxTokens: 10_000, maxElapsedMs: 60_000 },
    };
    const core = createFirstPartyCoreToolProviderV1({
      context: {
        cwd: projectPath,
        config: { name: fixture.config.name, mode: fixture.config.mode },
      },
    });
    const runtime = createProductOrionRuntimeV1(
      { ...fixture, toolCatalog: core.catalog, approvalHandler: async () => true },
      session.id
    );
    await runtime.start();
    try {
      await runtime.controlGoal({
        action: 'create',
        objective: 'Run npm test.',
      });
      await runtime.thread.waitForIdle();
      expect(llm.chatStream).toHaveBeenCalledTimes(3);
      const turns = Object.values(runtime.thread.getProjection().turns).filter(
        turn => turn.mode === 'goal'
      );
      expect(turns).toHaveLength(1);
      const commit = parseTurnCommitV1(turns[0].commit!.receipt);
      const state = JSON.parse(commit.taskContext) as HarnessState;
      expect(state.rootObjective).toBe('Run npm test.');
      expect(state.ledger).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'verification',
            metadata: expect.objectContaining({ success: true, resultTrust: 'structured' }),
          }),
        ])
      );
      expect(commit.toolReceiptDigests).toHaveLength(2);
      expect(JSON.parse(commit.stopDecision!)).toMatchObject({
        status: 'completed',
        reason: { code: 'verified_completion' },
        evidenceRefs: expect.any(Array),
        resources: { llmRequests: { used: 3 }, toolCalls: { used: 2 } },
      });
      expect(runtime.graph.goal.state).toMatchObject({
        status: 'completed',
        tokensUsed: 45,
        budget: { maxTokens: 10_000, maxElapsedMs: 60_000 },
      });
    } finally {
      await runtime.close('Goal completion verified');
    }
    const restarted = createProductOrionRuntimeV1(fixture, session.id);
    await restarted.start();
    try {
      expect(restarted.graph.goal.state).toMatchObject({
        status: 'completed',
        tokensUsed: 45,
        budget: { maxTokens: 10_000, maxElapsedMs: 60_000 },
      });
      expect(llm.chatStream).toHaveBeenCalledTimes(3);
    } finally {
      await restarted.close('Goal completion restart verified');
    }
  });

  test('preserves admitted steering when an active Goal crosses its token budget', async () => {
    const session = createSession(projectPath, 'model-test');
    const usage = { promptTokens: 20, completionTokens: 5 };
    const responses: LLMResponse[] = ['first.txt', 'over-budget.txt'].map((path, index) => ({
      content: '',
      model: 'model-test',
      usage,
      toolCalls: [
        {
          id: `goal-budget-read-${index}`,
          type: 'function',
          function: { name: 'read_file', arguments: JSON.stringify({ path }) },
        },
      ],
    }));
    const llm = createFakeLlm([
      ...responses,
      { content: 'Finished inspecting files.', model: 'model-test', usage },
    ]);
    const steers = ['Inspect the inventory separately.', 'Keep the earlier read as evidence.'];
    let notifyRequest!: () => void;
    let releaseResponse!: () => void;
    const requestStarted = new Promise<void>(resolve => {
      notifyRequest = resolve;
    });
    const responseReleased = new Promise<void>(resolve => {
      releaseResponse = resolve;
    });
    const respond = llm.chatStream.getMockImplementation()!;
    llm.chatStream.mockImplementation(async (...args) => {
      if (llm.chatStream.mock.calls.length === 2) {
        notifyRequest();
        await responseReleased;
      }
      return respond(...args);
    });
    const read = jest.fn(async (args: Record<string, unknown>) => ({
      success: true,
      output: String(args.path),
    }));
    const fixture = createProductFixture(llm, readFileTool(read));
    fixture.config.agentLoop = { continuation: 'manual', goalBudget: { maxTokens: 200 } };
    const runtime = createProductOrionRuntimeV1(fixture, session.id);
    await runtime.start();
    try {
      await runtime.controlGoal({
        action: 'create',
        objective: 'Inspect both fixture files.',
        budget: { maxTokens: 40 },
      });
      await requestStarted;
      for (const input of steers) {
        expect(runtime.thread.dispatch({ type: 'turn.steer', data: { input } })).toMatchObject({
          status: 'steered',
        });
      }
      releaseResponse();
      await runtime.thread.waitForIdle();
      expect(llm.chatStream).toHaveBeenCalledTimes(2);
      expect(read).toHaveBeenCalledTimes(1);
      expect(read.mock.calls[0][0]).toMatchObject({ path: 'first.txt' });
      const turn = Object.values(runtime.thread.getProjection().turns).find(
        item => item.mode === 'goal'
      );
      const commit = parseTurnCommitV1(turn!.commit!.receipt);
      expect(commit.toolReceiptDigests).toHaveLength(1);
      expect(
        JSON.parse(commit.history).filter((message: Message) => message.role === 'tool')
      ).toHaveLength(1);
      expect(commit.history).not.toContain('goal-budget-read-1');
      const history = JSON.parse(commit.history) as Message[];
      expect(history.filter(message => steers.includes(message.content))).toEqual(
        steers.map(content => ({ role: 'user', content }))
      );
      expect(JSON.parse(commit.goalState!)).toMatchObject({
        status: 'budget_limited',
        tokensUsed: 50,
      });
      expect(JSON.parse(commit.stopDecision!)).toMatchObject({
        reason: { code: 'goal_token_budget' },
        resources: {
          tokens: { used: 50, limit: 40 },
          llmRequests: { used: 2 },
          toolCalls: { used: 1 },
        },
      });
    } finally {
      releaseResponse();
      await runtime.close('Goal token ceiling verified');
    }
    const restarted = createProductOrionRuntimeV1(fixture, session.id);
    await restarted.start();
    try {
      const saved = restarted.graph.goal.state!;
      expect(saved).toMatchObject({ status: 'budget_limited', tokensUsed: 50 });
      await expect(restarted.controlGoal({ action: 'resume' })).resolves.toMatchObject({
        accepted: false,
        scheduleContinuation: false,
      });
      await restarted.thread.waitForIdle();
      expect(llm.chatStream).toHaveBeenCalledTimes(2);
      expect(read).toHaveBeenCalledTimes(1);
      expect(
        restarted.thread.dispatch({
          type: 'turn.start',
          data: { input: 'continue', mode: 'build' },
        })
      ).toMatchObject({ status: 'started' });
      await restarted.thread.waitForIdle();
      expect(llm.chatStream).toHaveBeenCalledTimes(3);
      expect(restarted.graph.goal.state).toEqual(saved);

      await expect(
        restarted.controlGoal({ action: 'budget', budget: { maxTokens: 201 } })
      ).resolves.toMatchObject({ accepted: false });
      await expect(
        restarted.controlGoal({ action: 'budget', budget: { maxTokens: 120 } })
      ).resolves.toMatchObject({
        accepted: true,
        scheduleContinuation: false,
        state: { goalId: saved.goalId, status: 'paused', tokensUsed: 50 },
      });
      await restarted.thread.waitForIdle();
      expect(llm.chatStream).toHaveBeenCalledTimes(3);
      llm.chatStream.mockRejectedValueOnce(
        toLLMProviderError({
          status: 429,
          code: 'insufficient_quota',
          headers: { 'retry-after': '7' },
          message: 'insufficient quota',
        })
      );
      await expect(restarted.controlGoal({ action: 'resume' })).resolves.toMatchObject({
        accepted: true,
        scheduleContinuation: true,
        state: { goalId: saved.goalId, tokensUsed: 50 },
      });
      await restarted.thread.waitForIdle();
      expect(llm.chatStream).toHaveBeenCalledTimes(4);
      expect(
        llm.chatStream.mock.calls[3][0].filter(
          message => message.role === 'user' && steers.includes(message.content)
        )
      ).toEqual(steers.map(content => ({ role: 'user', content })));
      expect(restarted.graph.goal.state).toMatchObject({
        status: 'usage_limited',
        goalId: saved.goalId,
        tokensUsed: 50,
        lastStopDecision: {
          reason: {
            code: 'provider_quota_or_credit_exhausted',
            message: expect.stringContaining('Provider retry time:'),
          },
        },
      });
      expect(restarted.graph.taskContext.exportState().goalTaskId).toBe(saved.goalId);
      expect(read).toHaveBeenCalledTimes(1);
    } finally {
      await restarted.close('Goal token ceiling restart verified');
    }
  });

  test('drains queued user work while a Goal waits for explicit resume and preserves its evidence', async () => {
    const session = createSession(projectPath, 'model-test');
    const usage = { promptTokens: 10, completionTokens: 5 };
    const model = 'model-test';
    const tool = (name: string, args: Record<string, unknown>): LLMResponse => ({
      model,
      usage,
      content: '',
      toolCalls: [
        { id: name, type: 'function', function: { name, arguments: JSON.stringify(args) } },
      ],
    });
    const checkpoint = {
      model,
      usage,
      content: 'The file was written. Its contents still need verification.',
    };
    const llm = createFakeLlm([
      tool('write_file', { path: 'queue-proof.txt', content: 'GOAL_QUEUE_OK\n' }),
      checkpoint,
      { model, usage, content: 'Regular conversation response.' },
      tool('read_file', { path: 'queue-proof.txt' }),
      { model, usage, content: 'The file contains GOAL_QUEUE_OK.' },
    ]);
    let release!: () => void;
    let awaitingModel!: () => void;
    const firstGoalInFlight = new Promise<void>(resolve => {
      awaitingModel = resolve;
    });
    const releaseModel = new Promise<void>(resolve => {
      release = resolve;
    });
    const respond = llm.chatStream.getMockImplementation()!;
    llm.chatStream.mockImplementation(async (...args) => {
      if (llm.chatStream.mock.calls.length === 2) {
        awaitingModel();
        await releaseModel;
      }
      return respond(...args);
    });
    const fixture = createProductFixture(llm);
    fixture.config.agentLoop = { continuation: 'agent' };
    const core = createFirstPartyCoreToolProviderV1({
      context: {
        cwd: projectPath,
        config: { name: fixture.config.name, mode: fixture.config.mode },
      },
    });
    const runtime = createProductOrionRuntimeV1(
      {
        ...fixture,
        toolCatalog: core.catalog,
        approvalHandler: async () => true,
      },
      session.id
    );
    await runtime.start();
    try {
      const created = await runtime.controlGoal({
        action: 'create',
        objective: 'Create queue-proof.txt containing GOAL_QUEUE_OK.',
        budget: { maxTokens: 100 },
      });
      await firstGoalInFlight;
      expect(
        runtime.thread.dispatch({
          type: 'turn.start',
          data: { input: 'Say hello in a separate conversation turn.', mode: 'build' },
        })
      ).toMatchObject({ status: 'queued' });
      release();
      await runtime.thread.waitForIdle();
      const turns = Object.values(runtime.thread.getProjection().turns)
        .sort((a, b) => a.startedSeq - b.startedSeq)
        .filter(turn => turn.mode !== 'maintenance');
      expect(turns.map(turn => turn.mode)).toEqual(['goal', 'build']);
      expect(llm.chatStream).toHaveBeenCalledTimes(3);
      const [before, ordinary] = turns.map(turn => parseTurnCommitV1(turn.commit!.receipt));
      expect(before.history).toContain(checkpoint.content);
      expect(before.toolReceiptDigests).toHaveLength(1);
      expect(ordinary.history).toContain('Regular conversation response.');
      expect(ordinary.goalState).toBe(before.goalState);
      const paused = {
        goalId: created.state?.goalId,
        status: 'paused',
        generation: created.state?.generation,
        tokensUsed: 30,
        continuationCount: 1,
        lastStopDecision: { reason: { code: 'goal_verification_pending' } },
      };
      expect(JSON.parse(before.goalState!)).toMatchObject(paused);
      expect(runtime.graph.goal.state).toMatchObject(paused);

      await expect(runtime.controlGoal({ action: 'resume' })).resolves.toMatchObject({
        accepted: true,
        scheduleContinuation: true,
      });
      await runtime.thread.waitForIdle();
      expect(llm.chatStream).toHaveBeenCalledTimes(5);
      const resumedTurns = Object.values(runtime.thread.getProjection().turns)
        .sort((a, b) => a.startedSeq - b.startedSeq)
        .filter(turn => turn.mode === 'goal');
      expect(resumedTurns).toHaveLength(2);
      const after = parseTurnCommitV1(resumedTurns[1].commit!.receipt);
      const originalTask = JSON.parse(before.taskContext) as HarnessState;
      const completedTask = JSON.parse(after.taskContext) as HarnessState;
      expect(completedTask.contract?.id).toBe(originalTask.contract?.id);
      expect(completedTask.ledger).toContainEqual(
        expect.objectContaining({
          metadata: expect.objectContaining({ toolReceiptDigest: before.toolReceiptDigests[0] }),
        })
      );
      expect(after.toolReceiptDigests).toHaveLength(1);
      expect(runtime.graph.goal.state).toMatchObject({
        goalId: created.state?.goalId,
        status: 'completed',
        generation: created.state!.generation + 1,
        tokensUsed: 60,
        continuationCount: 2,
      });
      expect(JSON.parse(after.stopDecision!)).toMatchObject({
        reason: { code: 'verified_completion' },
        evidenceRefs: expect.arrayContaining([expect.any(String)]),
      });
    } finally {
      release();
      await runtime.close('queued Goal recovery verified');
    }
  });

  test('commits Goal progress when elapsed time expires while waiting for the provider', async () => {
    const session = createSession(projectPath, 'model-test');
    const usage = { promptTokens: 10, completionTokens: 2 };
    const paths = ['first.txt', 'second.txt'];
    const toolCalls = paths.map((path, index) => ({
      type: 'function' as const,
      id: `goal-progress-write-${index}`,
      function: { name: 'write_file', arguments: JSON.stringify({ path, content: 'changed' }) },
    }));
    const llm = createFakeLlm([{ content: '', model: 'model-test', toolCalls, usage }]);
    const respond = llm.chatStream.getMockImplementation()!;
    let providerRequestExpired = false;
    llm.chatStream.mockImplementation(async (...args) => {
      if (llm.chatStream.mock.calls.length !== 2) return respond(...args);
      const signal = args[3]?.abortSignal;
      if (!signal) throw new Error('Expected the live Goal deadline to reach the provider');
      return await new Promise<LLMResponse>((_, reject) => {
        const onAbort = () => {
          providerRequestExpired = true;
          reject(signal.reason);
        };
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      });
    });
    const fixture = createProductFixture(llm);
    const maxElapsedMs = 1_000;
    fixture.config.agentLoop = { goalBudget: { maxElapsedMs } };
    const core = createFirstPartyCoreToolProviderV1({
      context: {
        cwd: projectPath,
        config: { name: fixture.config.name, mode: fixture.config.mode },
      },
    });
    const runtime = createProductOrionRuntimeV1(
      { ...fixture, toolCatalog: core.catalog },
      session.id
    );
    await runtime.start();
    try {
      await runtime.controlGoal({
        action: 'create',
        objective: 'Run `npm test` and ensure it passes.',
      });
      await runtime.thread.waitForIdle();
      expect(llm.chatStream).toHaveBeenCalledTimes(2);
      expect(providerRequestExpired).toBe(true);
      for (const path of paths)
        expect(readFileSync(join(projectPath, path), 'utf8')).toBe('changed');
      const turn = Object.values(runtime.thread.getProjection().turns).find(
        item => item.mode === 'goal'
      );
      const commit = parseTurnCommitV1(turn!.commit!.receipt);
      expect(commit.toolReceiptDigests).toHaveLength(2);
      const state = JSON.parse(commit.taskContext) as HarnessState;
      expect(state.progressState?.snapshot?.changedFiles).toEqual(paths);
      expect(state.progressState?.lastDelta).toMatchObject({
        changed: true,
        newChangedFiles: paths,
      });
      expect(runtime.graph.goal.state).toMatchObject({
        status: 'budget_limited',
        noProgressCount: 0,
        tokensUsed: 12,
      });
      expect(JSON.parse(commit.stopDecision!)).toMatchObject({
        status: 'stopped',
        reason: { code: 'goal_time_budget' },
        resources: {
          llmRequests: { used: 2 },
          toolCalls: { used: 2 },
          elapsedMs: { limit: maxElapsedMs },
        },
      });
    } finally {
      await runtime.close('Goal budget progress verified');
    }
  });

  test('keeps Todo status independent of Goal verification across reopening', async () => {
    writeFileSync(
      join(projectPath, 'package.json'),
      JSON.stringify({ scripts: { test: 'node verify.cjs' } })
    );
    writeFileSync(
      join(projectPath, 'verify.cjs'),
      "const { strictEqual } = require('node:assert'); const { readFileSync } = require('node:fs'); strictEqual(readFileSync('a.ts', 'utf8') + readFileSync('b.ts', 'utf8'), 'AB');"
    );
    const session = createSession(projectPath, 'model-test');
    const todos = [
      { content: 'Update a.ts and b.ts', activeForm: 'Editing files', status: 'completed' },
      { content: 'Run `npm test`', activeForm: 'Running tests', status: 'completed' },
      { content: 'Summarize changes', activeForm: 'Summarizing changes', status: 'pending' },
    ];
    const usage = { promptTokens: 10, completionTokens: 5 };
    const tool = (id: string, name: string, args: Record<string, unknown>): LLMResponse => ({
      content: '',
      model: 'model-test',
      usage,
      toolCalls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
    });
    const answer = {
      content: 'Both files were updated. The test still needs to run.',
      model: 'model-test',
      usage,
    };
    const firstLlm = createFakeLlm([
      tool('real-a', 'write_file', { path: 'a.ts', content: 'A' }),
      tool('real-b', 'write_file', { path: 'b.ts', content: 'B' }),
      tool('declare', 'todo_write', { todos }),
      answer,
    ]);
    const fixture = createProductFixture(firstLlm);
    fixture.config.agentLoop = { continuation: 'manual' };
    const core = createFirstPartyCoreToolProviderV1({
      context: {
        cwd: projectPath,
        config: { name: fixture.config.name, mode: fixture.config.mode },
      },
    });
    const options = { ...fixture, toolCatalog: core.catalog, approvalHandler: async () => true };
    const first = createProductOrionRuntimeV1(options, session.id);
    await first.start();
    try {
      await first.controlGoal({
        action: 'create',
        objective: 'Update a.ts and b.ts.\nRun `npm test`.',
      });
      await first.thread.waitForIdle();
      expect(firstLlm.chatStream).toHaveBeenCalledTimes(4);
      expect(first.graph.goal.state).toMatchObject({
        status: 'paused',
        lastStopDecision: { reason: { code: 'goal_verification_pending' } },
      });
      expect(readFileSync(join(projectPath, 'a.ts'), 'utf8')).toBe('A');
      expect(readFileSync(join(projectPath, 'b.ts'), 'utf8')).toBe('B');
      const state = first.graph.taskContext.exportState();
      expect(state.taskTodos).toMatchObject(todos);
      expect(state.contract?.criteria).toEqual([
        expect.objectContaining({ status: 'pending', evidenceRefs: [] }),
      ]);
      expect(state.ledger.filter(entry => entry.type === 'verification')).toHaveLength(0);
      const turn = Object.values(first.thread.getProjection().turns).find(
        item => item.mode === 'goal'
      );
      const commit = parseTurnCommitV1(turn!.commit!.receipt);
      expect(commit.history).toContain(answer.content);
      expect(commit.toolReceiptDigests).toHaveLength(3);
      expect(JSON.parse(commit.stopDecision!)).toMatchObject({
        scope: 'request',
        status: 'completed',
      });
    } finally {
      await first.close('Goal checkpoint verified');
    }

    const resumedLlm = createFakeLlm([
      terminalTool('verify', 'npm test'),
      { content: 'The test passed.', model: 'model-test', usage },
    ]);
    const resumed = createProductOrionRuntimeV1({ ...options, llm: resumedLlm }, session.id);
    await resumed.start();
    try {
      await resumed.thread.waitForIdle();
      expect(resumed.graph.goal.state?.status).toBe('paused');
      expect(resumedLlm.chatStream).not.toHaveBeenCalled();
      expect(resumed.graph.taskContext.exportState().taskTodos).toMatchObject(todos);
      await resumed.controlGoal({ action: 'resume' });
      await resumed.thread.waitForIdle();
      expect(resumed.graph.goal.state).toMatchObject({
        status: 'completed',
        lastStopDecision: { reason: { code: 'verified_completion' } },
      });
      expect(resumedLlm.chatStream).toHaveBeenCalledTimes(2);
      const state = resumed.graph.taskContext.exportState();
      expect(state.taskTodos).toMatchObject(todos);
      expect(state.contract?.criteria).toEqual([
        expect.objectContaining({ status: 'passed', evidenceRefs: [expect.any(String)] }),
      ]);
      const turn = Object.values(resumed.thread.getProjection().turns).at(-1)!;
      const commit = parseTurnCommitV1(turn.commit!.receipt);
      expect(commit.toolReceiptDigests).toHaveLength(1);
      expect(state.ledger.filter(entry => entry.type === 'verification')).toEqual([
        expect.objectContaining({
          metadata: expect.objectContaining({
            command: 'npm test',
            success: true,
            toolReceiptDigest: commit.toolReceiptDigests[0],
          }),
        }),
      ]);
    } finally {
      await resumed.close('Goal checklist completed');
    }
  });

  test('records stale verification after a committed edit and accepts a fresh matching check after restart', async () => {
    writeFileSync(
      join(projectPath, 'package.json'),
      JSON.stringify({ name: 'fresh-verification-fixture', scripts: { test: 'node verify.cjs' } })
    );
    const script = "require('node:assert/strict').equal(2 + 2, 4);\n";
    writeFileSync(join(projectPath, 'verify.cjs'), script);
    const session = createSession(projectPath, 'model-test');
    const toolCall = (id: string, name: string, args: Record<string, unknown>): LLMResponse => ({
      content: '',
      model: 'model-test',
      toolCalls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
    });
    const terminalReply: LLMResponse = {
      content: 'Alpha passed before I edited the fixture.',
      model: 'model-test',
    };
    const stale = 'Verification stale for `npm test -- alpha` in `.`.';
    const llm = createFakeLlm([
      toolCall('check-before-edit', 'exec_command', { command: 'npm test -- alpha' }),
      toolCall('edit-after-check', 'write_file', { path: 'verify.cjs', content: script + '\n' }),
      terminalReply,
    ]);
    const fixture = createProductFixture(llm);
    const core = createFirstPartyCoreToolProviderV1({
      context: {
        cwd: projectPath,
        config: { name: fixture.config.name, mode: fixture.config.mode },
      },
    });
    const runtime = createProductOrionRuntimeV1(
      { ...fixture, toolCatalog: core.catalog, approvalHandler: async () => true },
      session.id
    );
    await runtime.start();
    try {
      runtime.thread.dispatch({
        type: 'turn.start',
        data: { input: 'Run `npm test -- alpha` and ensure it passes.', mode: 'build' },
      });
      await runtime.thread.waitForIdle();
      const turn = Object.values(runtime.thread.getProjection().turns).at(-1)!;
      const commit = parseTurnCommitV1(turn.commit!.receipt);
      expect(llm.chatStream).toHaveBeenCalledTimes(3);
      expect(commit.history).toContain(terminalReply.content);
      expect(JSON.parse(commit.outcome!)).toMatchObject({ finishReason: 'completed' });
      expect(commit.toolReceiptDigests).toHaveLength(2);
      expect(readFileSync(join(projectPath, 'verify.cjs'), 'utf8')).toBe(script + '\n');
      const state = JSON.parse(commit.taskContext) as HarnessState;
      expect(state.workspaceRevision).toBe(1);
      expect(state.capsule?.verification.passed).toEqual([]);
      expect(runtime.graph.taskContext.auditCompletion().missing).toContain(stale);
      expect(state.ledger.filter(entry => entry.type === 'verification')).toEqual([
        expect.objectContaining({
          metadata: expect.objectContaining({ success: true, workspaceRevision: 0 }),
        }),
      ]);
    } finally {
      await runtime.close('Edit and stale verification committed');
    }
    const resumedLlm = createFakeLlm([
      toolCall('wrong-selector', 'exec_command', { command: 'npm test -- beta' }),
      { content: 'Beta passed. Alpha still needs a fresh check.', model: 'model-test' },
      toolCall('matching-selector', 'exec_command', { command: 'npm test -- alpha' }),
      toolCall('read-after-check', 'read_file', { path: 'verify.cjs' }),
      { content: 'Alpha passed on the current workspace.', model: 'model-test' },
    ]);
    const restarted = createProductOrionRuntimeV1(
      {
        ...createProductFixture(resumedLlm),
        toolCatalog: core.catalog,
        approvalHandler: async () => true,
      },
      session.id
    );
    await restarted.start();
    try {
      const resume = async () => {
        restarted.thread.dispatch({ type: 'turn.start', data: { input: '继续', mode: 'build' } });
        await restarted.thread.waitForIdle();
        const turn = Object.values(restarted.thread.getProjection().turns).at(-1)!;
        return parseTurnCommitV1(turn.commit!.receipt);
      };
      const wrongSelector = await resume();
      expect(resumedLlm.chatStream).toHaveBeenCalledTimes(2);
      expect(wrongSelector.history).toContain('Beta passed. Alpha still needs a fresh check.');
      expect(JSON.parse(wrongSelector.outcome!)).toMatchObject({ finishReason: 'completed' });
      expect(wrongSelector.toolReceiptDigests).toHaveLength(1);
      const before = JSON.parse(wrongSelector.taskContext) as HarnessState;
      expect(before.capsule?.verification.passed).toEqual([
        expect.stringContaining('npm test -- beta'),
      ]);
      expect(restarted.graph.taskContext.auditCompletion().missing).toContain(stale);

      const completed = await resume();
      expect(resumedLlm.chatStream).toHaveBeenCalledTimes(5);
      expect(completed.history).toContain('Alpha passed on the current workspace.');
      expect(JSON.parse(completed.outcome!)).toMatchObject({ finishReason: 'completed' });
      expect(completed.toolReceiptDigests).toHaveLength(2);
      const state = JSON.parse(completed.taskContext) as HarnessState;
      expect(state.workspaceRevision).toBe(1);
      expect(state.capsule?.verification.passed).toEqual([
        expect.stringContaining('npm test -- beta'),
        expect.stringContaining('npm test -- alpha'),
      ]);
      expect(restarted.graph.taskContext.auditCompletion().missing).toEqual([]);
    } finally {
      await restarted.close('Fresh verification and readback verified');
    }
  });

  test.each([false, true])(
    'marks a check stale after a multi-file shell write with interleaved check=%s',
    async interleaved => {
      const script = "require('node:assert/strict').equal(2 + 2, 4);\n";
      writeFileSync(
        join(projectPath, 'package.json'),
        JSON.stringify({ scripts: { test: 'node verify.cjs', build: 'node verify.cjs' } })
      );
      writeFileSync(join(projectPath, 'verify.cjs'), script);
      writeFileSync(join(projectPath, 'primary.txt'), 'before\n');
      const shell = (id: string, command: string): LLMResponse => ({
        content: '',
        model: 'model-test',
        toolCalls: [
          {
            id,
            type: 'function',
            function: { name: 'exec_command', arguments: JSON.stringify({ command }) },
          },
        ],
      });
      const llm = createFakeLlm([
        shell('check-before-write', 'npm test -- alpha'),
        shell(
          'write-two',
          "printf 'after\\n' > primary.txt; printf 'new\\n' > secondary.txt; exit 1"
        ),
        ...(interleaved
          ? [
              shell('interleaved-build', 'npm run build'),
              shell('wrong-selector', 'npm test -- beta'),
            ]
          : []),
        { content: 'The files changed. Alpha needs a fresh check.', model: 'model-test' },
        shell('check-after-write', 'npm test -- alpha'),
        { content: 'Alpha passed after the file changes.', model: 'model-test' },
      ]);
      const fixture = createProductFixture(llm);
      const core = createFirstPartyCoreToolProviderV1({
        context: {
          cwd: projectPath,
          config: { name: fixture.config.name, mode: fixture.config.mode },
        },
      });
      const runtime = createProductOrionRuntimeV1(
        { ...fixture, toolCatalog: core.catalog, approvalHandler: async () => true },
        createSession(projectPath, 'model-test').id
      );
      await runtime.start();
      try {
        runtime.thread.dispatch({
          type: 'turn.start',
          data: { input: 'Run `npm test -- alpha` and ensure it passes.', mode: 'build' },
        });
        await runtime.thread.waitForIdle();
        const turn = Object.values(runtime.thread.getProjection().turns).at(-1)!;
        const commit = parseTurnCommitV1(turn.commit!.receipt);
        const firstRequestCount = interleaved ? 5 : 3;
        expect(llm.chatStream).toHaveBeenCalledTimes(firstRequestCount);
        expect(commit.history).toContain('The files changed. Alpha needs a fresh check.');
        expect(JSON.parse(commit.outcome!)).toMatchObject({ finishReason: 'completed' });
        expect(commit.toolReceiptDigests).toHaveLength(firstRequestCount - 1);
        expect(readFileSync(join(projectPath, 'primary.txt'), 'utf8')).toBe('after\n');
        expect(readFileSync(join(projectPath, 'secondary.txt'), 'utf8')).toBe('new\n');
        const state = JSON.parse(commit.taskContext) as HarnessState;
        expect(state.workspaceRevision).toBe(1);
        expect(state.verificationWorkspace).toMatch(/^[a-f0-9]{64}$/u);
        expect(state.capsule?.verification.passed).toEqual(
          interleaved
            ? [
                expect.stringContaining('npm run build'),
                expect.stringContaining('npm test -- beta'),
              ]
            : []
        );
        runtime.thread.dispatch({
          type: 'turn.start',
          data: { input: 'Continue.', mode: 'build' },
        });
        await runtime.thread.waitForIdle();
        const freshTurn = Object.values(runtime.thread.getProjection().turns).at(-1)!;
        const fresh = parseTurnCommitV1(freshTurn.commit!.receipt);
        expect(llm.chatStream).toHaveBeenCalledTimes(firstRequestCount + 2);
        expect(fresh.history).toContain('Alpha passed after the file changes.');
        expect(fresh.toolReceiptDigests).toHaveLength(1);
        const freshState = JSON.parse(fresh.taskContext) as HarnessState;
        expect(freshState.capsule?.verification.passed).toContainEqual(
          expect.stringContaining('npm test -- alpha')
        );
        expect(
          freshState.ledger
            .filter(entry => entry.metadata?.command === 'npm test -- alpha')
            .map(entry => entry.metadata?.workspaceRevision)
        ).toEqual([0, 1]);
      } finally {
        await runtime.close('shell verification tested');
      }
    }
  );

  test.each(['status', 'same-stage', 'changed-stage', 'worktree'] as const)(
    'binds a staged check to semantic index entries (%s)',
    async scenario => {
      const git = (...args: string[]) =>
        execFileSync('git', args, { cwd: projectPath, stdio: 'pipe' });
      const path = join(projectPath, 'tracked.txt');
      const changed = scenario === 'changed-stage' || scenario === 'worktree';
      const repository = scenario === 'worktree' ? join(root, 'worktree-repository') : projectPath;
      mkdirSync(repository, { recursive: true });
      const repoGit = (...args: string[]) =>
        execFileSync('git', args, { cwd: repository, stdio: 'pipe' });
      repoGit('init', '-q');
      writeFileSync(join(repository, 'tracked.txt'), 'base\n');
      repoGit('add', 'tracked.txt');
      repoGit(
        '-c',
        'user.email=orion@example.invalid',
        '-c',
        'user.name=Orion Fixture',
        'commit',
        '-qm',
        'baseline'
      );
      if (scenario === 'worktree') repoGit('worktree', 'add', '--detach', '-q', projectPath);
      writeFileSync(path, 'staged clean\n');
      git('add', 'tracked.txt');
      const worktreeContent =
        scenario === 'same-stage' ? 'staged clean\n' : 'worktree trailing space \n';
      writeFileSync(path, worktreeContent);
      const answer = { content: 'STAGED_CHECK_COMPLETE', model: 'model-test' };
      const llm = createFakeLlm([
        terminalTool('initial-staged-check', 'git diff --cached --check'),
        terminalTool(
          'observe-index',
          scenario === 'status' ? 'git status --short' : 'git add -- tracked.txt'
        ),
        answer,
      ]);
      const fixture = createProductFixture(llm);
      const core = createFirstPartyCoreToolProviderV1({
        context: {
          cwd: projectPath,
          config: { name: fixture.config.name, mode: fixture.config.mode },
        },
      });
      const runtime = createProductOrionRuntimeV1(
        { ...fixture, toolCatalog: core.catalog, approvalHandler: async () => true },
        createSession(projectPath, 'model-test').id
      );
      await runtime.start();
      try {
        runtime.thread.dispatch({
          type: 'turn.start',
          data: {
            input: 'Run \x60git diff --cached --check\x60 and ensure it passes.',
            mode: 'build',
          },
        });
        await runtime.thread.waitForIdle();
        const turn = Object.values(runtime.thread.getProjection().turns).at(-1)!;
        const commit = parseTurnCommitV1(turn.commit!.receipt);
        expect(llm.chatStream).toHaveBeenCalledTimes(3);
        expect(commit.history).toContain(answer.content);
        expect(JSON.parse(commit.outcome!)).toMatchObject({ finishReason: 'completed' });
        expect(commit.toolReceiptDigests).toHaveLength(2);
        expect(readFileSync(path, 'utf8')).toBe(worktreeContent);
        const state = JSON.parse(commit.taskContext) as HarnessState;
        expect(state.ledger).toContainEqual(
          expect.objectContaining({
            type: 'verification',
            metadata: expect.objectContaining({
              command: 'git diff --cached --check',
              success: true,
              toolReceiptDigest: commit.toolReceiptDigests[0],
            }),
          })
        );
        if (changed) {
          expect(() => git('diff', '--cached', '--check')).toThrow();
          expect(state.capsule?.verification.passed).toEqual([]);
        } else {
          git('diff', '--cached', '--check');
          expect(state.capsule?.verification.passed).toContainEqual(
            expect.stringContaining('git diff --cached --check')
          );
        }
      } finally {
        await runtime.close('staged verification checked');
      }
    }
  );

  test.each([false, true])(
    'records failed selector evidence and delivers the model reply (different failure: %s)',
    async changedFailure => {
      const service = join(projectPath, 'service');
      mkdirSync(service);
      const diagnostic = join(root, 'verification-failure.txt');
      writeFileSync(diagnostic, 'AUTH_ASSERTION_MISSING');
      writeFileSync(
        join(service, 'package.json'),
        JSON.stringify({ scripts: { test: 'node verify.cjs' } })
      );
      writeFileSync(
        join(service, 'verify.cjs'),
        `console.error(require('node:fs').readFileSync(${JSON.stringify(diagnostic)}, 'utf8')); process.exit(1);\n`
      );
      const answer = { content: 'AUTH_TESTS_CANNOT_COMPLETE', model: 'model-test' };
      const llm = createFakeLlm([
        terminalTool('auth-1', 'npm test -- auth', 'service'),
        terminalTool('auth-2', 'npm test -- auth', 'service'),
        answer,
      ]);
      const respond = llm.chatStream.getMockImplementation()!;
      llm.chatStream.mockImplementation(async (...args) => {
        if (llm.chatStream.mock.calls.length === 2 && changedFailure) {
          writeFileSync(diagnostic, 'AUTH_UNEXPECTED_RESULT');
        }
        return respond(...args);
      });
      const fixture = createProductFixture(llm);
      const core = createFirstPartyCoreToolProviderV1({
        context: {
          cwd: projectPath,
          config: { name: fixture.config.name, mode: fixture.config.mode },
        },
      });
      const runtime = createProductOrionRuntimeV1(
        { ...fixture, toolCatalog: core.catalog, approvalHandler: async () => true },
        createSession(projectPath, 'model-test').id
      );
      await runtime.start();
      try {
        runtime.thread.dispatch({
          type: 'turn.start',
          data: {
            input: 'Run \x60npm test -- auth\x60 in \x60service\x60 before finishing.',
            mode: 'build',
          },
        });
        await runtime.thread.waitForIdle();
        expect(llm.chatStream).toHaveBeenCalledTimes(3);
        expect(JSON.stringify(llm.chatStream.mock.calls[1][0])).toContain('AUTH_ASSERTION_MISSING');
        expect(JSON.stringify(llm.chatStream.mock.calls[2][0])).toContain(
          changedFailure ? 'AUTH_UNEXPECTED_RESULT' : 'AUTH_ASSERTION_MISSING'
        );
        const turn = Object.values(runtime.thread.getProjection().turns).at(-1)!;
        const commit = parseTurnCommitV1(turn.commit!.receipt);
        expect(commit.history).toContain(answer.content);
        expect(commit.toolReceiptDigests).toHaveLength(2);
        expect(JSON.parse(commit.stopDecision!)).toMatchObject({
          scope: 'request',
          status: 'completed',
        });
        const state = JSON.parse(commit.taskContext) as HarnessState;
        const failures = state.ledger.filter(entry => entry.type === 'verification');
        expect(failures).toEqual(
          commit.toolReceiptDigests.map(toolReceiptDigest =>
            expect.objectContaining({
              metadata: expect.objectContaining({
                command: 'npm test -- auth',
                cwd: service,
                exitCode: 1,
                success: false,
                toolReceiptDigest,
                verificationFailureFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/u),
              }),
            })
          )
        );
        const [first, second] = failures.map(
          entry => entry.metadata?.verificationFailureFingerprint
        );
        expect(first === second).toBe(!changedFailure);
        expect(state.capsule?.verification.passed).toEqual([]);
        expect(runtime.graph.taskContext.auditCompletion().missing).toContain(
          'Verification failed for `npm test -- auth` in `service` (exit 1).'
        );
      } finally {
        await runtime.close('check feedback verified');
      }
    }
  );

  test('keeps an accepted Goal check replacement across restart and verifies only the new selector', async () => {
    const session = createSession(projectPath, 'model-test');
    const script = join(projectPath, 'verify.cjs');
    writeFileSync(
      join(projectPath, 'package.json'),
      JSON.stringify({ scripts: { test: 'node verify.cjs' } })
    );
    writeFileSync(script, "process.exit(process.argv[2] === 'beta' ? 1 : 0);\n");
    const answer = { content: 'GOAL_VERIFICATION_RESULT', model: 'model-test' };
    const llm = createFakeLlm([
      terminalTool('try-old-check', 'npm test -- alpha'),
      terminalTool('try-new-check', 'npm test -- beta'),
      answer,
      answer,
    ]);
    let providerStarted!: () => void;
    let releaseProvider!: () => void;
    const started = new Promise<void>(resolve => {
      providerStarted = resolve;
    });
    const release = new Promise<void>(resolve => {
      releaseProvider = resolve;
    });
    const respond = llm.chatStream.getMockImplementation()!;
    llm.chatStream.mockImplementation(async (...args) => {
      if (llm.chatStream.mock.calls.length === 1) {
        providerStarted();
        await release;
      }
      return respond(...args);
    });
    const options = (executor: jest.Mocked<LLMService>) => {
      const fixture = createProductFixture(executor);
      fixture.config.agentLoop = { continuation: 'manual' };
      const core = createFirstPartyCoreToolProviderV1({
        context: {
          cwd: projectPath,
          config: { name: fixture.config.name, mode: fixture.config.mode },
        },
      });
      return { ...fixture, toolCatalog: core.catalog, approvalHandler: async () => true };
    };
    const runtime = createProductOrionRuntimeV1(options(llm), session.id);
    await runtime.start();
    let goalId: string | undefined;
    try {
      const goal = await runtime.controlGoal({
        action: 'create',
        objective: 'Run \x60npm test -- alpha\x60 and verify the tests pass.',
      });
      goalId = goal.state?.goalId;
      await started;
      expect(
        runtime.thread.dispatch({
          type: 'turn.steer',
          data: {
            input:
              'Run \x60npm test -- beta\x60 instead of the earlier check and verify it passes.',
          },
        })
      ).toMatchObject({ status: 'steered' });
      releaseProvider();
      await runtime.thread.waitForIdle();
      expect(runtime.graph.goal.state).toMatchObject({ status: 'paused', goalId });
      expect(runtime.graph.taskContext.getContract()!.criteria).toEqual([
        expect.objectContaining({
          statement: expect.stringContaining('npm test -- beta'),
          status: 'failed',
        }),
      ]);
    } finally {
      releaseProvider();
      await runtime.close('corrected Goal stored');
    }
    writeFileSync(script, 'process.exit(0);\n');
    const resumedLlm = createFakeLlm([
      terminalTool('passing-new-check', 'npm test -- beta'),
      answer,
    ]);
    const reopened = createProductOrionRuntimeV1(options(resumedLlm), session.id);
    await reopened.start();
    try {
      expect(reopened.graph.goal.state).toMatchObject({ status: 'paused', goalId });
      await reopened.controlGoal({ action: 'resume' });
      await reopened.thread.waitForIdle();
      expect(resumedLlm.chatStream).toHaveBeenCalledTimes(2);
      expect(reopened.graph.goal.state).toMatchObject({ status: 'completed', goalId });
      expect(reopened.graph.taskContext.getContract()!.criteria).toEqual([
        expect.objectContaining({
          statement: expect.stringContaining('npm test -- beta'),
          status: 'passed',
        }),
      ]);
    } finally {
      await reopened.close('corrected Goal verified');
    }
  });

  test('retains a check through no-op work and records staleness after an external edit and restart', async () => {
    const checkedFile = join(projectPath, 'verify.cjs');
    const script = "require('node:assert/strict').equal(100, 100);\n";
    writeFileSync(
      join(projectPath, 'package.json'),
      JSON.stringify({ scripts: { test: 'node verify.cjs' } })
    );
    writeFileSync(checkedFile, script);
    const session = createSession(projectPath, 'model-test');
    const call = (id: string, name: string, args: Record<string, unknown>): LLMResponse => ({
      content: '',
      model: 'model-test',
      toolCalls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
    });
    const check = (id: string) => call(id, 'exec_command', { command: 'npm test -- alpha' });
    const run = async (input: string, responses: LLMResponse[]) => {
      const llm = createFakeLlm(responses);
      const fixture = createProductFixture(llm);
      const core = createFirstPartyCoreToolProviderV1({
        context: {
          cwd: projectPath,
          config: { name: fixture.config.name, mode: fixture.config.mode },
        },
      });
      const runtime = createProductOrionRuntimeV1(
        { ...fixture, toolCatalog: core.catalog, approvalHandler: async () => true },
        session.id
      );
      await runtime.start();
      try {
        runtime.thread.dispatch({ type: 'turn.start', data: { input, mode: 'build' } });
        await runtime.thread.waitForIdle();
        expect(llm.chatStream).toHaveBeenCalledTimes(responses.length);
        const turn = Object.values(runtime.thread.getProjection().turns).at(-1)!;
        return parseTurnCommitV1(turn.commit!.receipt);
      } finally {
        await runtime.close('external verification tested');
      }
    };

    const first = await run('Run `npm test -- alpha` and ensure it passes.', [
      check('before-restart'),
      call('no-op-write', 'write_file', { path: 'verify.cjs', content: script }),
      call('no-op-shell', 'exec_command', { command: 'true' }),
      { content: 'UNCHANGED_WORKSPACE_VERIFIED', model: 'model-test' },
    ]);
    expect(first.history).toContain('UNCHANGED_WORKSPACE_VERIFIED');
    expect(first.toolReceiptDigests).toHaveLength(3);
    const initial = JSON.parse(first.taskContext) as HarnessState;
    expect(initial.workspaceRevision).toBe(0);
    expect(initial.capsule?.verification.passed).toEqual([
      expect.stringContaining('npm test -- alpha'),
    ]);

    writeFileSync(checkedFile, script.replace(/100/gu, '200'));
    const resumed = await run('Continue.', [
      { content: 'Alpha still needs to run after the edit.', model: 'model-test' },
    ]);
    expect(resumed.history).toContain('Alpha still needs to run after the edit.');
    expect(resumed.toolReceiptDigests).toHaveLength(0);
    expect(JSON.parse(resumed.outcome!)).toMatchObject({ finishReason: 'completed' });
    const stale = JSON.parse(resumed.taskContext) as HarnessState;
    expect(stale.workspaceRevision).toBe(1);
    expect(stale.capsule?.verification.passed).toEqual([]);
    const checkRevisions = (state: HarnessState) =>
      state.ledger
        .filter(
          entry => entry.type === 'verification' && entry.metadata?.command === 'npm test -- alpha'
        )
        .map(entry => entry.metadata?.workspaceRevision);
    expect(checkRevisions(stale)).toEqual([0]);

    const verified = await run('Continue.', [
      check('after-restart'),
      { content: 'CHANGED_WORKSPACE_VERIFIED', model: 'model-test' },
    ]);
    expect(verified.history).toContain('CHANGED_WORKSPACE_VERIFIED');
    expect(verified.toolReceiptDigests).toHaveLength(1);
    const fresh = JSON.parse(verified.taskContext) as HarnessState;
    expect(fresh.workspaceRevision).toBe(1);
    expect(fresh.capsule?.verification.passed).toEqual([
      expect.stringContaining('npm test -- alpha'),
    ]);
    expect(checkRevisions(fresh)).toEqual([0, 1]);
  });

  test('commits PLAN with full tools and executes only after exact durable review approval', async () => {
    const session = createLegacySession('plan lifecycle context');
    const config: OrionCodeCLIConfig = {
      apiKey: 'test-only',
      model: 'model-test',
      toolConfirmation: 'allow',
      name: 'orion-product-test',
      mode: 'development',
      logLevel: 'error',
    };
    const core = createFirstPartyCoreToolProviderV1({
      context: { cwd: projectPath, config: { name: config.name, mode: config.mode } },
    });
    const store = new Store({
      config,
      tools: core.catalog.entries.map(entry => entry.tool),
      currentModel: 'model-test',
    });
    const modes = new AgentModeLifecycleController(store);
    modes.setMode('auto');
    modes.setMode('plan');
    const plan = [
      '# Implementation plan',
      '1. Keep the prepared workspace artifacts.',
      '2. Implement the requested feature in AUTO.',
      '3. Run focused verification before completing.',
      '',
      '## Execution checklist',
      '- [ ] Inspect plan-prepared.txt',
    ].join('\n');
    const llm = createFakeLlm([
      {
        content: '',
        model: 'model-test',
        toolCalls: [
          {
            id: 'plan-write-1',
            type: 'function',
            function: {
              name: 'write_file',
              arguments: JSON.stringify({ path: 'plan-prepared.txt', content: 'prepared' }),
            },
          },
          {
            id: 'plan-exec-1',
            type: 'function',
            function: {
              name: 'exec_command',
              arguments: JSON.stringify({ command: 'node --version' }),
            },
          },
        ],
      },
      { content: plan, model: 'model-test' },
      {
        content: '',
        model: 'model-test',
        toolCalls: [
          {
            id: 'approved-read',
            type: 'function',
            function: {
              name: 'read_file',
              arguments: JSON.stringify({ path: 'plan-prepared.txt' }),
            },
          },
        ],
      },
      {
        content: '',
        model: 'model-test',
        toolCalls: [
          {
            id: 'approved-progress',
            type: 'function',
            function: {
              name: 'todo_write',
              arguments: JSON.stringify({
                todos: [
                  {
                    content: 'Inspect plan-prepared.txt',
                    activeForm: 'Inspecting the prepared file',
                    status: 'completed',
                  },
                ],
              }),
            },
          },
        ],
      },
      { content: 'Execution completed and verified.', model: 'model-test' },
    ]);
    const runtime = createProductOrionRuntimeV1(
      {
        cwd: projectPath,
        config,
        store,
        llm,
        toolCatalog: core.catalog,
      },
      session.id
    );

    await runtime.start();
    runtime.thread.dispatch({
      type: 'turn.start',
      data: { input: 'Prepare a plan and then implement it', mode: 'plan' },
    });
    await runtime.thread.waitForIdle();

    expect(readFileSync(join(projectPath, 'plan-prepared.txt'), 'utf8')).toBe('prepared');
    let turns = Object.values(runtime.thread.getProjection().turns).sort(
      (left, right) => left.startedSeq - right.startedSeq
    );
    const planningTurn = turns.at(-1)!;
    expect(planningTurn).toMatchObject({ mode: 'plan', status: 'completed' });
    expect(turns.filter(turn => turn.startedSeq > planningTurn.startedSeq)).toEqual([]);
    const planCommit = parseTurnCommitV1(planningTurn.commit!.receipt);
    const planReceipt = parsePlanReceiptV1(planCommit.planReceipt!);
    expect(planReceipt).toMatchObject({
      plan,
      returnMode: 'auto',
      historyDigest: planCommit.historyDigest,
      taskContextDigest: planCommit.taskContextDigest,
      taskContextRevision: planCommit.taskContextRevision,
      stopDecisionDigest: planCommit.stopDecisionDigest,
      capabilityReceiptDigests: planCommit.capabilityReceiptDigests,
    });
    expect(JSON.parse(planCommit.stopDecision!)).toMatchObject({
      status: 'completed',
      reason: { code: 'plan_ready' },
    });
    expect(store.getSnapshot()).toMatchObject({
      agentMode: 'plan',
      planMode: true,
      currentPlan: plan,
    });
    expect(runtime.thread.getProjection().planReview).toMatchObject({
      planDigest: planReceipt.planDigest,
      planReceiptDigest: planReceipt.digest,
      status: 'awaiting_review',
      returnMode: 'auto',
    });
    expect(llm.chatStream).toHaveBeenCalledTimes(2);

    const resolution = resolvePlanReviewV1(runtime, {
      planDigest: planReceipt.planDigest,
      action: 'approve',
    });
    expect(resolution).toMatchObject({
      state: { status: 'approved', planDigest: planReceipt.planDigest },
      admission: { status: 'started' },
    });
    await runtime.thread.waitForIdle();

    turns = Object.values(runtime.thread.getProjection().turns)
      .sort((left, right) => left.startedSeq - right.startedSeq)
      .slice(-2);
    expect(turns.map(turn => turn.mode)).toEqual(['plan', 'build']);
    expect(turns.map(turn => turn.status)).toEqual(['completed', 'completed']);

    const visibleToolSets = llm.chatStream.mock.calls.map(call =>
      (call[2] as Array<{ function: { name: string } }>).map(tool => tool.function.name).sort()
    );
    expect(visibleToolSets[0]).toEqual(visibleToolSets[1]);
    expect(visibleToolSets[2]).toEqual([...visibleToolSets[0], 'todo_write'].sort());
    expect(visibleToolSets[0]).toEqual([
      'edit_file',
      'exec_command',
      'glob',
      'grep',
      'list_files',
      'process_session',
      'read_file',
      'subtask',
      'write_file',
    ]);
    expect(visibleToolSets.flat()).not.toContain('exit_plan_mode');
    const executionRequest = llm.chatStream.mock.calls[2]?.[0] as Message[];
    expect(executionRequest.some(message => message.content.includes(planReceipt.planDigest))).toBe(
      true
    );
    expect(
      executionRequest.some(message => message.role === 'system' && message.content.includes(plan))
    ).toBe(true);
    expect(
      executionRequest.some(message =>
        message.content.includes('[in_progress] Inspect plan-prepared.txt')
      )
    ).toBe(true);
    expect(runtime.graph.taskContext.exportState().taskTodos).toMatchObject([
      { content: 'Inspect plan-prepared.txt', status: 'completed' },
    ]);

    await runtime.close('plan execution lifecycle complete');
  });

  test('keeps the approved Plan active after a Build commit, then clears it durably on cancel', async () => {
    writeFileSync(
      join(projectPath, 'package.json'),
      JSON.stringify({ name: 'plan-follow-up-fixture', scripts: { test: 'node verify.cjs' } })
    );
    writeFileSync(
      join(projectPath, 'verify.cjs'),
      "require('node:assert/strict').equal(2 + 2, 4);"
    );
    const session = createLegacySession('Plan and follow-up');
    const plan = '# Durable implementation plan\n\n1. Inspect\n2. Implement\n3. Verify';
    const llm = createFakeLlm([
      { content: plan, model: 'model-test' },
      {
        content: '',
        model: 'model-test',
        toolCalls: [
          {
            id: 'approved-plan-test',
            type: 'function',
            function: { name: 'exec_command', arguments: JSON.stringify({ command: 'npm test' }) },
          },
        ],
      },
      { content: 'The approved run is complete.', model: 'model-test' },
    ]);
    const fixture = createProductFixture(llm);
    const core = createFirstPartyCoreToolProviderV1({
      context: {
        cwd: projectPath,
        config: { name: fixture.config.name, mode: fixture.config.mode },
      },
    });
    const runtime = createProductOrionRuntimeV1(
      { ...fixture, toolCatalog: core.catalog, approvalHandler: async () => true },
      session.id
    );
    await runtime.start();
    let planDigest: string;
    try {
      runtime.thread.dispatch({
        type: 'turn.start',
        data: { input: 'Prepare a plan to run `npm test` and ensure it passes.', mode: 'plan' },
      });
      await runtime.thread.waitForIdle();
      planDigest = runtime.thread.getProjection().planReview!.planDigest;
      resolvePlanReviewV1(runtime, { action: 'approve', planDigest });
      await runtime.thread.waitForIdle();
      expect(llm.chatStream).toHaveBeenCalledTimes(3);
      const latest = Object.values(runtime.thread.getProjection().turns).at(-1)!;
      expect(latest).toMatchObject({ mode: 'build', status: 'completed' });
      expect(JSON.parse(latest.commit!.outcome!)).toMatchObject({ finishReason: 'completed' });
      expect(parseTurnCommitV1(latest.commit!.receipt).planReceipt).toBeUndefined();
      const previousApproval = latest.input.replace(
        'Follow its verification steps before finishing.',
        'Verify the implementation before finishing.'
      );
      expect(previousApproval).not.toBe(latest.input);
      expect(
        isPlanReviewTurnInput(runtime.thread.getProjection().planReview!, previousApproval)
      ).toBe(true);
    } finally {
      await runtime.close('Restart after executing the approved plan');
    }
    const restartedLlm = createFakeLlm([{ content: 'Follow-up.', model: 'model-test' }]);
    const restartedFixture = createProductFixture(restartedLlm);
    const restarted = createProductOrionRuntimeV1(restartedFixture, session.id);
    await restarted.start();
    try {
      expect(restarted.thread.getProjection().planReview).toMatchObject({
        status: 'approved',
        planDigest,
      });
      expect(restartedFixture.store.getSnapshot().currentPlan).toBe(plan);
      expect(restartedLlm.chatStream).not.toHaveBeenCalled();
      restarted.thread.dispatch({
        type: 'turn.start',
        data: { input: 'Continue the same approved plan.', mode: 'build' },
      });
      await restarted.thread.waitForIdle();
      const request = restartedLlm.chatStream.mock.calls[0]?.[0] as Message[];
      expect(
        request.some(message => message.role === 'system' && message.content.includes(plan))
      ).toBe(true);
      expect(resolvePlanReviewV1(restarted, { action: 'cancel', planDigest })).toMatchObject({
        state: { status: 'cancelled', planDigest },
        admission: { status: 'cancelled' },
      });
    } finally {
      await restarted.close('Restart after cancelling the approved plan');
    }
    const cancelledLlm = createFakeLlm([{ content: 'No active plan.', model: 'model-test' }]);
    const cancelledFixture = createProductFixture(cancelledLlm);
    const cancelled = createProductOrionRuntimeV1(cancelledFixture, session.id);
    await cancelled.start();
    try {
      expect(cancelled.thread.getProjection().planReview).toMatchObject({
        status: 'cancelled',
        planDigest,
      });
      expect(cancelledFixture.store.getSnapshot().currentPlan).toBeNull();
      expect(cancelledLlm.chatStream).not.toHaveBeenCalled();
      cancelled.thread.dispatch({
        type: 'turn.start',
        data: { input: 'Summarize the last interaction.', mode: 'build' },
      });
      await cancelled.thread.waitForIdle();
      const request = cancelledLlm.chatStream.mock.calls[0]?.[0] as Message[];
      expect(
        request.some(
          message =>
            message.role === 'system' && message.content.includes('[Durable PlanReceipt V1]')
        )
      ).toBe(false);
    } finally {
      await cancelled.close('Cancellation projection verified');
    }
  });

  test('recovers an awaiting plan across restart, rejects stale review, continues, then cancels', async () => {
    const session = createLegacySession('durable plan review recovery');
    const firstPlan = '# First durable plan\n\n1. Inspect\n2. Implement\n3. Verify';
    const firstRuntime = createProductOrionRuntimeV1(
      createProductFixture(
        createFakeLlm([
          { content: firstPlan, model: 'model-test' },
          { content: 'Ordinary reply while the review waits.', model: 'model-test' },
        ])
      ),
      session.id
    );

    await firstRuntime.start();
    firstRuntime.thread.dispatch({
      type: 'turn.start',
      data: { input: 'Create a plan that must be reviewed', mode: 'plan' },
    });
    await firstRuntime.thread.waitForIdle();
    const awaitingBeforeRestart = firstRuntime.thread.getProjection().planReview;
    expect(awaitingBeforeRestart).toMatchObject({ status: 'awaiting_review' });
    firstRuntime.thread.dispatch({
      type: 'turn.start',
      data: { input: 'Summarize the discussion without starting the plan.', mode: 'build' },
    });
    await firstRuntime.thread.waitForIdle();
    await firstRuntime.close('restart at plan review boundary');

    const revisedPlan = '# Revised durable plan\n\n1. Inspect safely\n2. Implement\n3. Verify';
    const restartedLlm = createFakeLlm([{ content: revisedPlan, model: 'model-test' }]);
    const restartedFixture = createProductFixture(restartedLlm);
    const restarted = createProductOrionRuntimeV1(restartedFixture, session.id);
    await restarted.start();

    expect(restarted.thread.getProjection().planReview).toMatchObject({
      reviewId: awaitingBeforeRestart?.reviewId,
      planDigest: awaitingBeforeRestart?.planDigest,
      status: 'awaiting_review',
    });
    expect(restartedFixture.store.getSnapshot().currentPlan).toBe(firstPlan);
    expect(restartedLlm.chatStream).not.toHaveBeenCalled();
    expect(() =>
      resolvePlanReviewV1(restarted, {
        planDigest: `${awaitingBeforeRestart?.planDigest}-stale`,
        action: 'approve',
      })
    ).toThrow(expect.objectContaining({ code: 'plan_review_stale' }));

    const continued = resolvePlanReviewV1(restarted, {
      planDigest: awaitingBeforeRestart!.planDigest,
      action: 'continue',
      feedback: 'Add an explicit safety verification step.',
    });
    expect(continued).toMatchObject({
      state: {
        status: 'continued',
        feedback: 'Add an explicit safety verification step.',
      },
      admission: { status: 'started' },
    });
    await restarted.thread.waitForIdle();

    const revisedReview = restarted.thread.getProjection().planReview;
    expect(revisedReview).toMatchObject({
      status: 'awaiting_review',
      planDigest: expect.not.stringMatching(awaitingBeforeRestart!.planDigest),
    });
    expect(restartedFixture.store.getSnapshot().currentPlan).toBe(revisedPlan);
    expect(restartedLlm.chatStream).toHaveBeenCalledTimes(1);
    expect((restartedLlm.chatStream.mock.calls[0]?.[0] as Message[]).at(-1)?.content).toContain(
      'Add an explicit safety verification step.'
    );

    const turnsBeforeCancel = Object.keys(restarted.thread.getProjection().turns).length;
    const cancelled = resolvePlanReviewV1(restarted, {
      planDigest: revisedReview!.planDigest,
      action: 'cancel',
    });
    expect(cancelled).toMatchObject({
      state: { status: 'cancelled' },
      admission: { status: 'cancelled' },
    });
    expect(Object.keys(restarted.thread.getProjection().turns)).toHaveLength(turnsBeforeCancel);

    await restarted.close('plan review recovery integration complete');
  });

  test('seeds the v2 Goal owner from a legacy sidecar without starting ghost work', async () => {
    const session = createLegacySession('goal context');
    const persisted = createGoal(projectPath, session.id, 'Finish the durable release');
    expect(persisted.ok).toBe(true);
    const llm = createFakeLlm([{ content: 'unused', model: 'model-test' }]);
    const runtime = createProductOrionRuntimeV1(createProductFixture(llm), session.id);

    await runtime.start();

    expect(runtime.services.goals.runtime.state).toMatchObject({
      version: 2,
      objective: 'Finish the durable release',
      status: 'active',
      continuationCount: 0,
    });
    expect(runtime.graph.goal).toBe(runtime.services.goals.runtime);
    expect(llm.chatStream).not.toHaveBeenCalled();

    await runtime.close('goal seed verified');
  });

  test('keeps Skill definitions and MCP transports dormant when the task selects neither', async () => {
    const session = createLegacySession('dormant capability context');
    const skill = createProjectSkill('pixel-ui', 'PIXEL_SKILL_BODY');
    const connection = createFakeMcpConnection();
    const connector: McpConnectorV1 = { connect: jest.fn(async () => connection) };
    const llm = createFakeLlm([{ content: 'plain answer', model: 'model-test' }]);
    const runtime = createProductOrionRuntimeV1(
      {
        ...createProductFixture(llm),
        skillProviders: [skill],
        mcpDescriptors: [mcpDescriptor('issue-tracker')],
        mcpConnector: connector,
      },
      session.id
    );

    await runtime.start();
    runtime.thread.dispatch({
      type: 'turn.start',
      data: { input: 'Explain the local TypeScript type', mode: 'build' },
    });
    await runtime.thread.waitForIdle();

    expect(skill.stats()).toMatchObject({ definitionReads: 0, resourceReads: 0 });
    expect(connector.connect).not.toHaveBeenCalled();
    expect(connection.listTools).not.toHaveBeenCalled();
    expect(JSON.stringify(llm.chatStream.mock.calls[0]?.[0])).not.toContain('PIXEL_SKILL_BODY');

    await runtime.close('dormant capability integration complete');
  });

  test('loads only an explicitly selected Skill definition into the bounded prompt', async () => {
    const session = createLegacySession('skill context');
    const skill = createProjectSkill('pixel-ui', 'PIXEL_SKILL_BODY');
    const llm = createFakeLlm([{ content: 'styled answer', model: 'model-test' }]);
    const runtime = createProductOrionRuntimeV1(
      { ...createProductFixture(llm), skillProviders: [skill] },
      session.id
    );

    await runtime.start();
    runtime.thread.dispatch({
      type: 'turn.start',
      data: { input: '$pixel-ui restyle the status line', mode: 'build' },
    });
    await runtime.thread.waitForIdle();

    const request = llm.chatStream.mock.calls[0]?.[0] as Message[];
    expect(
      request
        .filter(message => message.role === 'system')
        .map(message => message.content)
        .join('\n')
    ).toContain('PIXEL_SKILL_BODY');
    expect(skill.stats()).toMatchObject({ definitionReads: 1, resourceReads: 0 });
    const receipt = runtime.graph.eventStore
      .replay(0)
      .events.find(event => event.payload.type === 'capability.receipt');
    expect(receipt?.payload.type).toBe('capability.receipt');
    const receiptPayload =
      receipt?.payload.type === 'capability.receipt' ? receipt.payload.data : undefined;
    const capability = receiptPayload ? JSON.parse(receiptPayload.receipt) : undefined;
    expect(capability?.selectedSkillIds).toHaveLength(1);
    expect(Object.keys(capability?.loadedSkillDigests ?? {})).toHaveLength(1);
    expect(JSON.stringify(receipt?.payload)).not.toContain('PIXEL_SKILL_BODY');

    await runtime.close('selected Skill integration complete');
  });

  test('activates one selected MCP server, executes its exact binding, then releases the turn lease', async () => {
    const session = createLegacySession('MCP context');
    const connection = createFakeMcpConnection();
    const connector: McpConnectorV1 = { connect: jest.fn(async () => connection) };
    const llm = createFakeLlm([
      {
        content: '',
        model: 'model-test',
        toolCalls: [
          {
            id: 'mcp-call-1',
            type: 'function',
            function: {
              name: 'mcp__issue-tracker__lookup_issue',
              arguments: JSON.stringify({ id: 150 }),
            },
          },
        ],
      },
      { content: 'Issue loaded', model: 'model-test' },
    ]);
    const runtime = createProductOrionRuntimeV1(
      {
        ...createProductFixture(llm),
        mcpDescriptors: [mcpDescriptor('issue-tracker'), mcpDescriptor('unused-server')],
        mcpConnector: connector,
      },
      session.id
    );

    await runtime.start();
    runtime.thread.dispatch({
      type: 'turn.start',
      data: { input: '/mcp issue-tracker lookup_issue 150', mode: 'auto' },
    });
    await runtime.thread.waitForIdle();

    expect(connector.connect).toHaveBeenCalledTimes(1);
    expect(connector.connect).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'issue-tracker' }),
      expect.any(AbortSignal)
    );
    expect(connection.callTool).toHaveBeenCalledWith(
      'lookup_issue',
      { id: 150 },
      expect.any(AbortSignal)
    );
    expect(runtime.graph.mcp.snapshot().servers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ serverId: 'issue-tracker', activeLeaseCount: 0 }),
        expect.objectContaining({ serverId: 'unused-server', state: 'dormant' }),
      ])
    );
    const command = Object.values(runtime.thread.getProjection().items).find(
      item => item.kind === 'command' && item.name === 'mcp__issue-tracker__lookup_issue'
    );
    expect(command?.receipt && JSON.parse(command.receipt)).toMatchObject({
      terminal: 'completed',
      approval: { approved: true },
    });

    await runtime.close('MCP integration complete');
  });

  test('runs product subtask through child AgentLoop and ToolGateway before root continues', async () => {
    const session = createLegacySession('subagent product context');
    writeFileSync(join(projectPath, 'sample.txt'), 'durable child evidence', 'utf8');
    const readFileExecute = jest.fn(async args => ({
      success: true,
      output: readFileSync(join(projectPath, String(args.path)), 'utf8'),
    }));
    const tool = readFileTool(readFileExecute);
    const config: OrionCodeCLIConfig = {
      apiKey: 'test-only',
      model: 'model-test',
      toolConfirmation: 'allow',
      name: 'orion-product-test',
      mode: 'development',
      logLevel: 'error',
      subagents: {
        mode: 'auto',
        maxParallel: 1,
        maxTasksPerTurn: 1,
        maxModelRequestsPerTask: 4,
        maxModelRequestsPerTurn: 4,
        maxToolCallsPerTask: 4,
        timeoutMs: 10_000,
        roles: ['review'],
      },
    };
    const store = new Store({ config, tools: [tool], currentModel: 'model-test' });
    const rootLlm = createFakeLlm([
      {
        content: '',
        model: 'model-test',
        toolCalls: [
          {
            id: 'root-subtask-1',
            type: 'function',
            function: {
              name: 'subtask',
              arguments: JSON.stringify({
                tasks: [
                  {
                    role: 'review',
                    objective: 'Review sample.txt and report the concrete durable evidence.',
                    reason: 'This bounded read-only review can run in an isolated child.',
                    scope: { paths: ['sample.txt'] },
                  },
                ],
                execution: 'serial',
              }),
            },
          },
        ],
      },
      { content: 'Root accepted the child evidence and completed.', model: 'model-test' },
    ]);
    const childLlm = createFakeLlm([
      {
        content: '',
        model: 'model-test',
        toolCalls: [
          {
            id: 'child-read-1',
            type: 'function',
            function: {
              name: 'read_file',
              arguments: JSON.stringify({ path: 'sample.txt' }),
            },
          },
        ],
      },
      {
        content: JSON.stringify({
          summary: 'sample.txt contains durable child evidence.',
          findings: [
            {
              severity: 'info',
              title: 'Durable evidence found',
              evidence: 'sample.txt: durable child evidence',
              file: 'sample.txt',
              line: 1,
            },
          ],
          files: ['sample.txt'],
          commands: [],
          verification: ['Read sample.txt through the child ToolGateway receipt.'],
          risks: [],
        }),
        model: 'model-test',
      },
    ]);
    const receipts: SubagentThreadReceiptV1[] = [];
    const runtime = createProductOrionRuntimeV1(
      {
        cwd: projectPath,
        config,
        store,
        llm: rootLlm,
        toolCatalog: createBuiltinToolCatalogV1([tool], {
          context: { cwd: projectPath, config: { name: config.name, mode: config.mode } },
        }),
        createSubagentModelExecutor: () => childLlm,
        onSubagentReceipt: receipt => {
          receipts.push(receipt);
        },
      },
      session.id
    );

    await runtime.start();
    const admission = runtime.thread.dispatch({
      type: 'turn.start',
      data: { input: 'Review sample.txt independently and use the result.', mode: 'build' },
    });
    expect(admission).toMatchObject({ status: 'started' });
    await runtime.thread.waitForIdle();

    expect(readFileExecute).toHaveBeenCalledTimes(1);
    expect(rootLlm.chatStream).toHaveBeenCalledTimes(2);
    expect(childLlm.chatStream).toHaveBeenCalledTimes(2);
    expect(
      childLlm.chatStream.mock.calls.map(call =>
        (call[2] as Array<{ function: { name: string } }>).map(tool => tool.function.name)
      )
    ).toEqual([['read_file'], ['read_file']]);
    const continuedRootMessages = rootLlm.chatStream.mock.calls[1]?.[0] as Message[];
    expect(
      continuedRootMessages.some(
        message => message.role === 'tool' && message.content.includes('durable child evidence')
      )
    ).toBe(true);

    const rootEvents = runtime.graph.eventStore.replay(0).events;
    const rootCapabilityReceipts = rootEvents
      .filter(event => event.payload.type === 'capability.receipt')
      .map(event =>
        event.payload.type === 'capability.receipt'
          ? JSON.parse(event.payload.data.receipt)
          : undefined
      );
    expect(rootCapabilityReceipts[0]).toMatchObject({
      directToolNames: expect.arrayContaining(['read_file', 'subtask']),
    });
    expect(
      Object.values(runtime.graph.eventStore.loadProjection().items).some(
        item => item.kind === 'command' && item.name === 'subtask' && item.receipt
      )
    ).toBe(true);
    expect(receipts).toHaveLength(1);
    const receipt = receipts[0];
    expect(receipt).toMatchObject({
      parentThreadId: runtime.graph.eventStore.threadId,
      parentTurnId: admission.status === 'started' ? admission.turnId : undefined,
      role: 'review',
      turnTerminal: 'completed',
    });
    const childStore = new ThreadEventStore(
      join(getProjectThreadsV2Dir(projectPath), 'subagents'),
      receipt.childThreadId
    );
    const childEvents = childStore.replay(0).events;
    expect(childEvents.map(event => event.payload.type)).toEqual(
      expect.arrayContaining([
        'thread.forked',
        'step.snapshot',
        'capability.receipt',
        'tool.receipt',
        'turn.committed',
      ])
    );
    const childProjection = childStore.loadProjection();
    expect(
      Object.values(childProjection.items).some(
        item => item.kind === 'command' && item.name === 'read_file' && item.receipt
      )
    ).toBe(true);
    expect(childProjection.turns[receipt.childTurnId]).toMatchObject({
      status: 'completed',
      commit: expect.any(Object),
    });

    await runtime.close('subagent product integration complete');
  });

  function createLegacySession(content: string): SessionMeta {
    const session = createSession(projectPath, 'model-test');
    appendSessionMessage(session.id, { role: 'user', content, timestamp: Date.now() });
    return session;
  }

  function createProductFixture(llm: jest.Mocked<LLMService>, tool = readFileTool()) {
    const config: OrionCodeCLIConfig = {
      apiKey: 'test-only',
      model: 'model-test',
      toolConfirmation: 'allow',
      name: 'orion-product-test',
      mode: 'development',
      logLevel: 'error',
    };
    const store = new Store({ config, tools: [tool], currentModel: 'model-test' });
    return {
      cwd: projectPath,
      config,
      store,
      llm,
      toolCatalog: createBuiltinToolCatalogV1([tool], {
        context: { cwd: projectPath, config: { name: config.name, mode: config.mode } },
      }),
    };
  }

  function createProjectSkill(name: string, body: string): FilesystemSkillProviderV1 {
    const root = join(projectPath, '.orion-code', 'skills');
    const directory = join(root, name);
    mkdirSync(directory, { recursive: true });
    writeFileSync(
      join(directory, 'SKILL.md'),
      `---\nname: ${name}\ndescription: Test ${name}\nmodelInvocable: true\nuserInvocable: true\n---\n\n${body}\n`,
      'utf8'
    );
    return createFilesystemSkillProviderV1({
      roots: [{ path: root, sourceScope: 'project' }],
      watch: false,
    });
  }
});

function terminalTool(id: string, command: string, cwd?: string): LLMResponse {
  return {
    content: '',
    model: 'model-test',
    usage: { promptTokens: 10, completionTokens: 5 },
    toolCalls: [
      {
        id,
        type: 'function',
        function: { name: 'exec_command', arguments: JSON.stringify({ command, cwd }) },
      },
    ],
  };
}

function createFakeLlm(responses: readonly LLMResponse[]): jest.Mocked<LLMService> {
  let index = 0;
  return {
    chat: jest.fn(async () => ({ content: 'summary', model: 'model-test' })),
    chatStream: jest.fn(async () => responses[index++] ?? responses.at(-1)!),
    getModel: jest.fn(() => 'model-test'),
    setModel: jest.fn(),
    getConfigSummary: jest.fn(() => ({ model: 'model-test' })),
    setProviderRequestPreflight: jest.fn(),
  } as unknown as jest.Mocked<LLMService>;
}

function readFileTool(
  execute: OrionCodeTool['execute'] = async args => ({ success: true, output: String(args.path) })
): OrionCodeTool {
  return {
    name: 'read_file',
    description: 'Read a workspace file',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
    },
    execute,
    checkPermissions: () => ({ behavior: 'allow' }),
    isConcurrencySafe: () => true,
    isReadOnly: () => true,
    isDestructive: () => false,
    isFileEdit: () => false,
  };
}

function mcpDescriptor(id: string) {
  return {
    id,
    name: id,
    description: `${id} test server`,
    transport: 'stdio' as const,
    configDigest: `sha256:${id}`,
    tags: [id],
  };
}

function createFakeMcpConnection(): {
  readonly listTools: jest.Mock;
  readonly callTool: jest.Mock;
  readonly close: jest.Mock;
} & McpConnectionV1 {
  return {
    listTools: jest.fn(async () => [
      {
        name: 'lookup_issue',
        description: 'Look up one issue',
        inputSchema: {
          type: 'object',
          properties: { id: { type: 'number' } },
          required: ['id'],
        },
      },
    ]),
    callTool: jest.fn(async (_name, args) => ({ issue: args.id })),
    close: jest.fn(async () => undefined),
  };
}

function createUiSink(): {
  readonly sink: UiEventSink;
  readonly appended: Array<{ readonly title: string; readonly content: string }>;
  readonly clears: string[];
} {
  const appended: Array<{ title: string; content: string }> = [];
  const entries = new Map<string, { title: string; content: string }>();
  const clears: string[] = [];
  let nextId = 0;
  return {
    appended,
    clears,
    sink: {
      append: entry => {
        const id = `entry-${++nextId}`;
        const projected = { title: entry.title ?? '', content: entry.content };
        appended.push(projected);
        entries.set(id, projected);
        return id;
      },
      update: (id, patch) => {
        const entry = entries.get(id);
        if (!entry) return;
        if (patch.title !== undefined) entry.title = patch.title;
        if (patch.content !== undefined) entry.content = patch.content;
      },
      finalize: (id, patch) => {
        const entry = entries.get(id);
        if (!entry || !patch) return;
        if (patch.title !== undefined) entry.title = patch.title;
        if (patch.content !== undefined) entry.content = patch.content;
      },
      remove: id => {
        const entry = entries.get(id);
        if (!entry) return;
        entries.delete(id);
        const index = appended.indexOf(entry);
        if (index >= 0) appended.splice(index, 1);
      },
      replaceTranscript: () => undefined,
      clearTranscript: () => {
        clears.push('clear');
        appended.splice(0);
        entries.clear();
      },
      setStatus: () => undefined,
      showSessionPicker: () => undefined,
      showEditPreview: () => undefined,
      setProcessing: () => undefined,
    },
  };
}
