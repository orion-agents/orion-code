import { randomUUID } from 'crypto';
import { existsSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';

import type { OrionCodeTool, ToolContext } from '../src/framework/tool';
import type { TodoItem } from '../src/framework/tool-state';
import { LLMService } from '../src/services/llm';
import { createBuiltinToolCatalogV1 } from '../src/runtime/builtin-tool-provider';
import {
  createOrionRuntimeV1,
  type OrionCapabilityStepConfigurationV1,
  type OrionRuntimeV1,
  type OrionRuntimeV1Options,
} from '../src/runtime/orion-runtime-v1';
import type { McpConnectionV1, McpConnectorV1, McpServerDescriptorV1 } from '../src/runtime/mcp';
import { parseTurnCommitV1 } from '../src/runtime/turn-commit';
import {
  createAuthoritySnapshotV1,
  createExecutionPolicySnapshotV1,
} from '../src/runtime/step-snapshot';
import type {
  SkillDefinitionV1,
  SkillObservationV1,
  SkillProviderSubscriptionV1,
  SkillProviderV1,
  SkillResourceV1,
  SkillScopeV1,
} from '../src/runtime/skills';

class LazySkillFixture implements SkillProviderV1 {
  readonly id = 'skills:test';
  listReads = 0;
  definitionReads = 0;
  resourceReads = 0;
  subscribeCalls = 0;
  disposeCalls = 0;

  async list(_scope: SkillScopeV1, _signal: AbortSignal): Promise<SkillObservationV1> {
    this.listReads++;
    return {
      version: 1,
      providerId: this.id,
      digest: 'skills-observation:test:v1',
      complete: true,
      descriptors: [],
    };
  }

  async get(_id: string, _signal: AbortSignal): Promise<SkillDefinitionV1 | undefined> {
    this.definitionReads++;
    return undefined;
  }

  async getResource(_id: string, _path: string, _signal: AbortSignal): Promise<SkillResourceV1> {
    this.resourceReads++;
    throw new Error('No Skill resource should be loaded during runtime startup.');
  }

  subscribe(
    _invalidate: Parameters<NonNullable<SkillProviderV1['subscribe']>>[0],
    _signal: AbortSignal
  ): SkillProviderSubscriptionV1 {
    this.subscribeCalls++;
    return {
      dispose: () => {
        this.disposeCalls++;
      },
    };
  }
}

class LazyMcpConnectorFixture implements McpConnectorV1 {
  connectCalls = 0;

  async connect(
    _descriptor: McpServerDescriptorV1,
    _signal: AbortSignal
  ): Promise<McpConnectionV1> {
    this.connectCalls++;
    throw new Error('No MCP connection should be opened during runtime startup.');
  }
}

interface RuntimeFixture {
  readonly runtime: OrionRuntimeV1;
  readonly eventRoot: string;
  readonly threadId: string;
  readonly catalog: ReturnType<typeof createBuiltinToolCatalogV1>;
  readonly skills: LazySkillFixture;
  readonly mcp: LazyMcpConnectorFixture;
  readonly resolver: jest.Mock;
}

describe('OrionRuntimeV1 production composition root', () => {
  const roots: string[] = [];
  const runtimes: OrionRuntimeV1[] = [];

  afterEach(async () => {
    await Promise.allSettled(runtimes.splice(0).map(runtime => runtime.close('test_cleanup')));
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  test('starts one explicit frozen service graph without eager Skill or MCP IO', async () => {
    const fixture = createFixture(roots, runtimes);

    expect(fixture.runtime.state).toBe('created');
    expect(existsSync(fixture.eventRoot)).toBe(false);
    expect(() => fixture.runtime.services).toThrowError(
      expect.objectContaining({ code: 'ORION_RUNTIME_NOT_STARTED' })
    );

    const firstStart = fixture.runtime.start();
    const secondStart = fixture.runtime.start();
    expect(secondStart).toBe(firstStart);
    await expect(firstStart).resolves.toBe(fixture.runtime);

    expect(fixture.runtime.state).toBe('started');
    expect(Object.isFrozen(fixture.runtime.services)).toBe(true);
    expect(Object.isFrozen(fixture.runtime.contributors)).toBe(true);
    expect(fixture.runtime.services.models.executor).toBeInstanceOf(LLMService);
    expect(fixture.runtime.services.tools.catalog).toBe(fixture.catalog);
    expect(fixture.runtime.services.threads.runtime).toBe(fixture.runtime.thread);
    expect(fixture.runtime.services.events.store.getCursor()).toBe(1);
    expect(fixture.runtime.graph.scope).toBe(fixture.runtime.scope);
    expect(fixture.runtime.graph.prompts).toBe(fixture.runtime.services.prompts.registry);

    expect(fixture.resolver).not.toHaveBeenCalled();
    expect(fixture.skills.subscribeCalls).toBe(1);
    expect(fixture.skills.listReads).toBe(0);
    expect(fixture.skills.definitionReads).toBe(0);
    expect(fixture.skills.resourceReads).toBe(0);
    expect(fixture.mcp.connectCalls).toBe(0);
    expect(fixture.runtime.graph.mcp.getCatalog().descriptors).toHaveLength(1);
  });

  test('rejects a second owner for the same event-store thread and releases ownership on close', async () => {
    const root = mkdtempSync(join(tmpdir(), 'orion-runtime-owner-'));
    roots.push(root);
    const eventRoot = join(root, 'events');
    const threadId = randomUUID();
    const first = createFixture(roots, runtimes, { root, eventRoot, threadId });
    const second = createFixture(roots, runtimes, { root, eventRoot, threadId });
    await first.runtime.start();

    await expect(second.runtime.start()).rejects.toMatchObject({
      code: 'ORION_RUNTIME_OWNER_CONFLICT',
    });
    expect(second.runtime.state).toBe('closed');

    await first.runtime.close('owner_released');
    const successor = createFixture(roots, runtimes, { root, eventRoot, threadId });
    await expect(successor.runtime.start()).resolves.toBe(successor.runtime);
    expect(successor.runtime.services.events.store.getCursor()).toBe(1);
  });

  test('closes its Thread, MCP and Skill resources once in LIFO order', async () => {
    const fixture = createFixture(roots, runtimes);
    await fixture.runtime.start();
    const thread = fixture.runtime.thread;

    const firstClose = fixture.runtime.close('verified_shutdown');
    const secondClose = fixture.runtime.close('ignored_duplicate_reason');
    expect(secondClose).toBe(firstClose);
    const report = await firstClose;

    expect(report).toMatchObject({
      reason: 'verified_shutdown',
      timedOut: false,
      leaseTimedOut: false,
      errors: [],
      disposed: ['thread-runtime', 'lazy-mcp', 'lazy-skills'],
    });
    expect(fixture.runtime.state).toBe('closed');
    expect(fixture.skills.disposeCalls).toBe(1);
    expect(fixture.mcp.connectCalls).toBe(0);
    expect(
      thread.dispatch({ type: 'turn.start', data: { input: 'must not run', mode: 'build' } })
    ).toEqual({ status: 'rejected', reason: 'shutdown' });
    expect(() => fixture.runtime.graph).toThrowError(
      expect.objectContaining({ code: 'ORION_RUNTIME_NOT_STARTED' })
    );
  });

  test('owns one dynamic subagent capability per turn and closes it on settlement', async () => {
    const publishCommitted = jest.fn();
    const closeTurn = jest.fn();
    const createTurn = jest.fn(
      (input: Parameters<NonNullable<OrionRuntimeV1Options['subagents']>['createTurn']>[0]) => {
        const context: ToolContext = {
          cwd: input.authority.projectRoot,
          config: { name: 'orion-runtime-test', mode: 'build' },
        };
        const catalog = createBuiltinToolCatalogV1([subtaskFixtureTool()], { context });
        return {
          serviceId: `test-subagent-turn:${input.turnId}`,
          turnId: input.turnId,
          catalog,
          publishCommitted,
          close: closeTurn,
        };
      }
    );
    const llm = createLoopLlm([
      {
        content: '',
        model: 'model-test',
        toolCalls: [
          {
            id: 'runtime-read-1',
            type: 'function',
            function: { name: 'read_file', arguments: JSON.stringify({ path: 'README.md' }) },
          },
        ],
      },
      { content: 'finished after the second frozen step', model: 'model-test' },
    ]);
    const fixture = createFixture(roots, runtimes, undefined, {
      modelExecutor: llm,
      subagents: { serviceId: 'test-subagent-composition-v1', createTurn },
    });

    await fixture.runtime.start();
    const admission = fixture.runtime.thread.dispatch({
      type: 'turn.start',
      data: { input: 'Inspect before finishing', mode: 'build' },
    });
    expect(admission).toMatchObject({ status: 'started' });
    if (admission.status !== 'started') throw new Error('Expected the root turn to start.');
    const turnId = admission.turnId;
    await fixture.runtime.thread.waitForIdle();

    expect(createTurn).toHaveBeenCalledTimes(1);
    expect(publishCommitted).toHaveBeenCalledTimes(2);
    expect(
      publishCommitted.mock.calls.every(
        ([bundle, commit]) =>
          bundle.snapshot.turnId === turnId &&
          commit.turnId === turnId &&
          commit.events.length === 2
      )
    ).toBe(true);
    expect(closeTurn).toHaveBeenCalledTimes(1);
    expect(closeTurn).toHaveBeenCalledWith('parent_turn_settled');
  });

  test('gates BUILD completion on a persisted checklist, then restores it for AUTO', async () => {
    const todos: TodoItem[] = [
      {
        content: 'Inspect the implementation',
        activeForm: 'Inspecting the implementation',
        status: 'in_progress',
      },
      { content: 'Check the result', activeForm: 'Checking the result', status: 'pending' },
    ];
    const firstLlm = createLoopLlm([
      todoUpdate('record-plan', todos),
      readFixture('failed-inspection', 'missing.txt'),
      todoUpdate('false-completion', [{ ...todos[0], status: 'completed' }, todos[1]]),
      todoUpdate('drop-open-step', [todos[0]]),
      { content: 'Finished.', model: 'model-test' },
      { content: 'Finished again.', model: 'model-test' },
    ]);
    const first = createFixture(roots, runtimes, undefined, {
      modelExecutor: firstLlm,
      enableTaskTodos: true,
    });
    await first.runtime.start();
    const started = first.runtime.thread.dispatch({
      type: 'turn.start',
      data: { input: 'Inspect the implementation and check the result.', mode: 'build' },
    });
    if (started.status !== 'started') throw new Error('Expected a BUILD turn.');
    await first.runtime.thread.waitForIdle();

    const firstCalls = jest.mocked(firstLlm.chatStream).mock.calls;
    expect(JSON.stringify(firstCalls[0])).toContain('todo_write');
    expect(JSON.stringify(firstCalls[1][0])).toContain('Current task checklist');
    expect(JSON.stringify(firstCalls[3][0])).toContain('until a successful tool receipt');
    expect(JSON.stringify(firstCalls[4][0])).toContain('in the checklist');
    expect(JSON.stringify(firstCalls[5][0])).toContain('Unfinished todo: Check the result');
    const committed = first.runtime.graph.eventStore.loadProjection().turns[started.turnId].commit;
    if (!committed) throw new Error('Expected a durable BUILD turn receipt.');
    const receipt = parseTurnCommitV1(committed.receipt);
    expect(receipt.taskContext).toContain('Check the result');
    expect(receipt.history).not.toContain('Finished.');
    expect(receipt.history).not.toContain('Finished again.');
    const displayed = Object.values(first.runtime.graph.eventStore.loadProjection().items)
      .map(item => item.content)
      .join('\n');
    expect(displayed).not.toContain('Finished.');
    expect(displayed).not.toContain('Finished again.');
    expect(displayed).toContain('Completion gate stopped this turn');
    expect(JSON.parse(receipt.outcome ?? '{}')).toMatchObject({ finishReason: 'completion_gate' });
    expect(first.runtime.graph.taskContext.exportState().ledger).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ source: { kind: 'tool', ref: 'todo_write' } }),
      ])
    );
    await first.runtime.close('test_restart');

    const autoLlm = createLoopLlm([
      readFixture('read', 'README.md'),
      todoUpdate('advance-plan', [
        { ...todos[0], status: 'completed' },
        { ...todos[1], status: 'in_progress' },
      ]),
      readFixture('check', 'result.txt'),
      todoUpdate(
        'finish-plan',
        todos.map(todo => ({ ...todo, status: 'completed' }))
      ),
      { content: 'Inspected README.md and checked the result.', model: 'model-test' },
    ]);
    const reopened = createFixture(
      roots,
      runtimes,
      {
        root: dirname(first.eventRoot),
        eventRoot: first.eventRoot,
        threadId: first.threadId,
      },
      { modelExecutor: autoLlm, enableTaskTodos: true }
    );
    await reopened.runtime.start();
    expect(reopened.runtime.graph.taskContext.exportState().taskTodos).toEqual(todos);
    const continued = reopened.runtime.thread.dispatch({
      type: 'turn.start',
      data: { input: 'Continue.', mode: 'auto' },
    });
    if (continued.status !== 'started') throw new Error('Expected an AUTO turn.');
    await reopened.runtime.thread.waitForIdle();
    expect(JSON.stringify(jest.mocked(autoLlm.chatStream).mock.calls[0][0])).toContain(
      '[pending] Check the result'
    );
    expect(
      reopened.runtime.graph.taskContext
        .exportState()
        .taskTodos?.every(todo => todo.status === 'completed')
    ).toBe(true);
    expect(reopened.runtime.graph.taskContext.auditCompletion(true).canComplete).toBe(true);
    const stepReceipts = reopened.runtime.graph.taskContext.exportState().taskTodoReceipts;
    expect(stepReceipts?.map(([step]) => step)).toEqual(todos.map(todo => todo.content));
    const durableToolReceipts = parseTurnCommitV1(
      reopened.runtime.graph.eventStore.loadProjection().turns[continued.turnId].commit!.receipt
    ).toolReceiptDigests;
    expect(new Set(stepReceipts?.map(([, digest]) => digest)).size).toBe(2);
    expect(durableToolReceipts).toEqual(
      expect.arrayContaining(stepReceipts?.map(([, digest]) => digest) ?? [])
    );
  });

  test('keeps execution checklist writes out of PLAN mode', async () => {
    const llm = createLoopLlm([
      { content: 'Read the relevant files, then plan the change.', model: 'model-test' },
    ]);
    const fixture = createFixture(roots, runtimes, undefined, {
      modelExecutor: llm,
      enableTaskTodos: true,
    });
    await fixture.runtime.start();
    fixture.runtime.thread.dispatch({
      type: 'turn.start',
      data: { input: 'Plan the requested change.', mode: 'plan' },
    });
    await fixture.runtime.thread.waitForIdle();
    expect(llm.chatStream).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(jest.mocked(llm.chatStream).mock.calls[0])).not.toContain('todo_write');
  });
});

function readFixture(id: string, path: string): import('../src/services/llm').LLMResponse {
  return {
    content: '',
    model: 'model-test',
    toolCalls: [
      {
        id,
        type: 'function',
        function: { name: 'read_file', arguments: JSON.stringify({ path }) },
      },
    ],
  };
}

function todoUpdate(id: string, todos: TodoItem[]): import('../src/services/llm').LLMResponse {
  return {
    content: '',
    model: 'model-test',
    toolCalls: [
      {
        id,
        type: 'function',
        function: { name: 'todo_write', arguments: JSON.stringify({ todos }) },
      },
    ],
  };
}

function createFixture(
  roots: string[],
  runtimes: OrionRuntimeV1[],
  reuse?: {
    readonly root: string;
    readonly eventRoot: string;
    readonly threadId: string;
  },
  overrides: Partial<OrionRuntimeV1Options> = {}
): RuntimeFixture {
  const root = reuse?.root ?? mkdtempSync(join(tmpdir(), 'orion-runtime-v1-'));
  if (!reuse) roots.push(root);
  const eventRoot = reuse?.eventRoot ?? join(root, 'events');
  const threadId = reuse?.threadId ?? randomUUID();
  const toolContext: ToolContext = {
    cwd: root,
    config: { name: 'orion-runtime-test', mode: 'build' },
  };
  const catalog = createBuiltinToolCatalogV1([readFileTool()], { context: toolContext });
  const skills = new LazySkillFixture();
  const mcp = new LazyMcpConnectorFixture();
  const resolver = jest.fn(() => capabilityConfiguration(root));
  const options: OrionRuntimeV1Options = {
    modelExecutor: new LLMService({ apiKey: 'test-only', model: 'model-test' }),
    toolCatalog: catalog,
    toolContext,
    eventStore: { rootDir: eventRoot, threadId },
    projectPath: root,
    taskContext: { cwd: root, modelId: 'model-test' },
    skills: { providers: [skills] },
    mcp: {
      descriptors: [
        {
          id: 'docs',
          name: 'docs',
          transport: 'stdio',
          configDigest: 'config:docs:v1',
        },
      ],
      connector: mcp,
    },
    resolveCapabilityConfiguration: resolver,
    ...overrides,
  };
  const runtime = createOrionRuntimeV1(options);
  runtimes.push(runtime);
  return { runtime, eventRoot, threadId, catalog, skills, mcp, resolver };
}

function readFileTool(): OrionCodeTool {
  return {
    name: 'read_file',
    description: 'Read a test file',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
    },
    execute: async args =>
      args.path === 'missing.txt'
        ? { success: false, output: '', error: 'Fixture file missing.' }
        : { success: true, output: String(args.path) },
    checkPermissions: () => ({ behavior: 'allow' }),
    isConcurrencySafe: () => true,
    isReadOnly: () => true,
    isDestructive: () => false,
    isFileEdit: () => false,
  };
}

function subtaskFixtureTool(): OrionCodeTool {
  return {
    name: 'subtask',
    description: 'Turn-bound test subtask',
    parameters: { type: 'object', properties: {} },
    execute: async () => ({ success: true, output: 'unused' }),
    checkPermissions: () => ({ behavior: 'allow' }),
    isConcurrencySafe: () => false,
    isReadOnly: () => true,
    isDestructive: () => false,
    isFileEdit: () => false,
  };
}

function createLoopLlm(
  responses: readonly import('../src/services/llm').LLMResponse[]
): LLMService {
  let index = 0;
  return {
    chatStream: jest.fn(async (_messages, callbacks) => {
      const response = responses[index++] ?? responses.at(-1)!;
      if (response.content) callbacks?.onChunk?.(response.content);
      return response;
    }),
    getModel: jest.fn(() => 'model-test'),
  } as unknown as LLMService;
}

function capabilityConfiguration(root: string): OrionCapabilityStepConfigurationV1 {
  const executionPolicy = createExecutionPolicySnapshotV1({
    policyId: 'policy-test',
    approvalMode: 'never',
    sandboxRequired: true,
    sandboxBackend: 'test',
    timeoutMs: 5_000,
  });
  return {
    taskEpoch: 1,
    model: {
      providerId: 'test-provider',
      modelId: 'model-test',
      protocol: 'test-protocol',
      contextWindow: 32_000,
    },
    executionPolicy,
    environment: {
      cwd: root,
      platform: 'test',
      arch: 'test',
      environmentDigest: 'environment-test',
    },
    compiler: {
      task: { objective: 'Exercise explicit runtime composition' },
      model: { toolCalling: true },
      authority: createAuthoritySnapshotV1({
        authorityId: 'project',
        projectRoot: root,
        confirmation: 'allow',
        filesystem: 'workspace',
        network: 'deny',
      }),
      budgets: {
        maxDirectTools: 4,
        maxToolSchemaBytes: 8_000,
        maxDeferredTools: 4,
        maxExpansionTools: 1,
      },
      executionPolicyDigest: executionPolicy.digest,
      skillCatalogDigest: 'skill-catalog:not-observed',
      estimatedInputTokens: 64,
    },
  };
}
