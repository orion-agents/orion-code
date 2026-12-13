import { execFileSync } from 'child_process';
import { randomUUID } from 'crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';

import type { OrionCodeTool, ToolContext, ToolResult } from '../src/framework/tool';
import type { TodoItem } from '../src/framework/tool-state';
import { LLMService, type Message } from '../src/services/llm';
import { createBuiltinToolCatalogV1 } from '../src/runtime/builtin-tool-provider';
import { GoalLifecycleServiceV2 } from '../src/runtime/goal-lifecycle-v2';
import {
  createOrionRuntimeV1,
  type OrionCapabilityStepConfigurationV1,
  type OrionRuntimeV1,
  type OrionRuntimeV1Options,
} from '../src/runtime/orion-runtime-v1';
import type { McpConnectionV1, McpConnectorV1, McpServerDescriptorV1 } from '../src/runtime/mcp';
import { parseTurnCommitV1 } from '../src/runtime/turn-commit';
import { coreTool as execCommandTool } from '../src/tools/core/exec-command';
import { coreTool as editFileTool } from '../src/tools/core/edit-file';
import { coreTool as writeFileTool } from '../src/tools/core/write-file';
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

  test.each([false, true])(
    'keeps a Goal interrupted before its first tool paused across two reopens (accepted correction: %s)',
    async corrected => {
      const llm = createLoopLlm([
        {
          content: 'Resumed by the user.',
          model: 'model-test',
          usage: { promptTokens: 100, completionTokens: 1 },
        },
      ]);
      const fixture = createFixture(roots, runtimes, undefined, { modelExecutor: llm });
      await fixture.runtime.start();
      const { eventStore, taskContext } = fixture.runtime.graph;
      const objective = 'Run `npm test -- alpha` and verify the tests pass.';
      const correction = 'Run `npm test -- beta` instead of the earlier check.';
      const lifecycle = new GoalLifecycleServiceV2({
        objective,
        budget: { maxTokens: 100, maxElapsedMs: 100_000 },
      });
      const priorGoal = lifecycle.finalizeTurn({
        madeProgress: true,
        tokenDelta: 42,
        elapsedMs: 10,
      }).state;
      taskContext.observeUserInput(objective, priorGoal.goalId);
      const priorTurnId = randomUUID();
      eventStore.appendDurable({
        turnId: priorTurnId,
        payload: { type: 'turn.started', data: { input: 'Prior Goal turn', mode: 'goal' } },
      });
      const priorCommit = fixture.runtime.services.events.turnCommits.commit({
        turnId: priorTurnId,
        history: [
          { role: 'user', content: 'Prior Goal turn' },
          { role: 'assistant', content: 'Prior durable model response.' },
        ],
        taskContextState: taskContext.exportState(),
        taskContextRevision: taskContext.revision,
        terminal: { status: 'completed' },
        goalState: priorGoal,
      });
      eventStore.appendDurable({
        turnId: priorTurnId,
        payload: { type: 'turn.completed', data: {} },
      });
      await fixture.runtime.close('saved_goal_fixture');

      const interruptedTurnId = randomUUID();
      const openReasoningId = randomUUID();
      eventStore.appendDurableBatch([
        {
          turnId: interruptedTurnId,
          payload: { type: 'turn.started', data: { input: 'New Goal request', mode: 'goal' } },
        },
        {
          turnId: interruptedTurnId,
          stepId: randomUUID(),
          itemId: openReasoningId,
          payload: { type: 'item.started', data: { kind: 'reasoning' } },
        },
      ]);
      if (corrected) {
        const itemId = randomUUID();
        const stepId = randomUUID();
        eventStore.appendDurableBatch([
          {
            turnId: interruptedTurnId,
            payload: { type: 'turn.steered', data: { itemId, input: correction } },
          },
          {
            turnId: interruptedTurnId,
            itemId,
            stepId,
            payload: { type: 'item.started', data: { kind: 'message', role: 'user' } },
          },
          {
            turnId: interruptedTurnId,
            itemId,
            stepId,
            payload: { type: 'item.completed', data: { content: correction } },
          },
        ]);
      }
      const reuse = {
        root: dirname(fixture.eventRoot),
        eventRoot: fixture.eventRoot,
        threadId: fixture.threadId,
      };
      let recoveryCommitId: string | undefined;
      for (let reopen = 0; reopen < 2; reopen++) {
        const opened = createFixture(roots, runtimes, reuse, { modelExecutor: llm });
        await opened.runtime.start();
        await opened.runtime.thread.waitForIdle();
        const projection = opened.runtime.thread.getProjection();
        const interrupted = projection.turns[interruptedTurnId];
        expect(interrupted.status).toBe('interrupted');
        expect(projection.items[openReasoningId].status).toBe('indeterminate');
        const recovered = parseTurnCommitV1(interrupted.commit!.receipt);
        recoveryCommitId ??= recovered.commitId;
        expect(recovered).toMatchObject({
          commitId: recoveryCommitId,
          terminal: 'interrupted',
          history: priorCommit.history,
          toolReceiptDigests: [],
        });
        if (corrected) {
          const contract = JSON.parse(recovered.taskContext!).contract;
          expect(contract.id).toBe(JSON.parse(priorCommit.taskContext!).contract.id);
          expect(contract.successCriteria).toEqual([
            'Run `npm test -- beta` and verify the tests pass.',
          ]);
          expect(recovered.taskContextRevision).toBeGreaterThan(priorCommit.taskContextRevision!);
        } else {
          expect(recovered.taskContext).toBe(priorCommit.taskContext);
          expect(recovered.taskContextRevision).toBe(priorCommit.taskContextRevision);
        }
        expect(opened.runtime.graph.goal.state).toMatchObject({
          goalId: priorGoal.goalId,
          status: 'paused',
          tokensUsed: priorGoal.tokensUsed,
          elapsedMs: priorGoal.elapsedMs,
          lastStopDecision: { reason: { code: 'runtime_restarted_before_terminal_commit' } },
        });
        expect(llm.chatStream).not.toHaveBeenCalled();
        if (reopen === 1) {
          await expect(opened.runtime.controlGoal({ action: 'resume' })).resolves.toMatchObject({
            accepted: true,
            scheduleContinuation: true,
          });
          await opened.runtime.thread.waitForIdle();
          expect(llm.chatStream).toHaveBeenCalledTimes(1);
        }
        await opened.runtime.close('goal_reopen_fixture');
      }
    }
  );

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

  test('delivers the BUILD answer once and restores the unfinished checklist for AUTO', async () => {
    const todos: TodoItem[] = [
      {
        content: 'Inspect the implementation',
        activeForm: 'Inspecting the implementation',
        status: 'in_progress',
      },
      { content: 'Check the result', activeForm: 'Checking the result', status: 'pending' },
    ];
    const answer = 'The inspection failed. Checking the result is still pending.';
    const firstLlm = createLoopLlm([
      todoUpdate('record-plan', todos),
      readFixture('failed-inspection', 'missing.txt'),
      { content: answer, model: 'model-test' },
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
    expect(firstCalls).toHaveLength(3);
    expect(JSON.stringify(firstCalls[0])).toContain('todo_write');
    expect(JSON.stringify(firstCalls[1][0])).toContain('Current task checklist');
    expect(modelToolResult(firstLlm, 'failed-inspection')).toMatchObject({ success: false });
    const projection = first.runtime.graph.eventStore.loadProjection();
    const committed = projection.turns[started.turnId].commit;
    if (!committed) throw new Error('Expected a durable BUILD turn receipt.');
    const receipt = parseTurnCommitV1(committed.receipt);
    expect(receipt.taskContext).toContain('Check the result');
    const history = JSON.parse(receipt.history) as Message[];
    expect(
      history.filter(message => message.role === 'assistant' && message.content === answer)
    ).toHaveLength(1);
    expect(
      Object.values(projection.items)
        .filter(item => item.turnId === started.turnId && item.role === 'assistant' && item.content)
        .map(item => item.content)
    ).toEqual([answer]);
    expect(JSON.parse(receipt.outcome ?? '{}')).toMatchObject({ finishReason: 'completed' });
    expect(first.runtime.graph.taskContext.exportState().ledger).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ source: { kind: 'tool', ref: 'todo_write' } }),
      ])
    );
    const storedTodos = first.runtime.graph.taskContext.exportState().taskTodos!;
    expect(storedTodos).toMatchObject(todos);
    expect(new Set(storedTodos.map(todo => todo.id)).size).toBe(2);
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
    expect(reopened.runtime.graph.taskContext.exportState().taskTodos).toEqual(storedTodos);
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
    expect(stepReceipts?.map(([step]) => step)).toEqual(storedTodos.map(todo => todo.id));
    const receiptAfterReopen = parseTurnCommitV1(
      reopened.runtime.graph.eventStore.loadProjection().turns[continued.turnId].commit!.receipt
    );
    expect(
      JSON.parse(receiptAfterReopen.taskContext).progressState.progressCountedByReason
    ).toMatchObject({
      readonly_exploration: 2,
      agent_output: 2,
    });
    const durableToolReceipts = receiptAfterReopen.toolReceiptDigests;
    expect(new Set(stepReceipts?.map(([, digest]) => digest)).size).toBe(2);
    expect(durableToolReceipts).toEqual(
      expect.arrayContaining(stepReceipts?.map(([, digest]) => digest) ?? [])
    );
  });

  test('returns a BUILD explanation in a fresh session without creating verification', async () => {
    const question = '什么意思？谁要求先设为 in_progress，再跑检查，再设为 completed？';
    const explanation = 'That sequence keeps the result tied to the checklist.';
    const llm = createLoopLlm([{ content: explanation, model: 'model-test' }]);
    const { runtime } = createFixture(roots, runtimes, undefined, {
      modelExecutor: llm,
      enableTaskTodos: true,
    });
    await runtime.start();
    const started = runtime.thread.dispatch({
      type: 'turn.start',
      data: { input: question, mode: 'build' },
    });
    if (started.status !== 'started') throw new Error('Expected a BUILD turn.');
    await runtime.thread.waitForIdle();
    const turn = parseTurnCommitV1(
      runtime.thread.getProjection().turns[started.turnId].commit!.receipt
    );
    expect(JSON.parse(turn.outcome ?? '{}')).toMatchObject({ finishReason: 'completed' });
    expect(turn.history).toContain(explanation);
    expect(llm.chatStream).toHaveBeenCalledTimes(1);
    expect(runtime.graph.taskContext.getContract()).toBeUndefined();
  });

  test('answers a read-only question after reopening an unfinished task', async () => {
    const task = 'Update fixture.txt with the new value.\nRun `npm test -- expected`.';
    const todo: TodoItem = {
      content: 'Update fixture.txt',
      activeForm: 'Editing the fixture',
      status: 'in_progress',
    };
    const first = createFixture(roots, runtimes, undefined, {
      modelExecutor: createLoopLlm([
        todoUpdate('admit-checklist', [todo]),
        { content: 'Execution attempted.', model: 'model-test' },
      ]),
      enableTaskTodos: true,
    });
    await first.runtime.start();
    const start = first.runtime.thread.dispatch({
      type: 'turn.start',
      data: { input: task, mode: 'build' },
    });
    if (start.status !== 'started') throw new Error('Expected the task to start.');
    await first.runtime.thread.waitForIdle();
    const previous = first.runtime.graph.taskContext.exportState();
    expect(previous.taskTodos).toMatchObject([todo]);
    await first.runtime.close('reopen active task');

    const explanation = 'The check and the file update are still pending.';
    const update = 'No implementation or check has run.';
    const llm = createLoopLlm([
      {
        content: '',
        model: 'model-test',
        toolCalls: [
          {
            id: 'unexpected-write-during-question',
            type: 'function',
            function: {
              name: 'write_file',
              arguments: JSON.stringify({ path: 'fixture.txt', content: 'unsolicited change' }),
            },
          },
        ],
      },
      { content: explanation, model: 'model-test' },
      { content: update, model: 'model-test' },
    ]);
    const root = dirname(first.eventRoot);
    const { runtime } = createFixture(
      roots,
      runtimes,
      { root, eventRoot: first.eventRoot, threadId: first.threadId },
      {
        modelExecutor: llm,
        enableTaskTodos: true,
        toolCatalog: createBuiltinToolCatalogV1([readFileTool(), writeFileTool], {
          context: { cwd: root, config: { name: 'orion-runtime-test', mode: 'build' } },
        }),
      }
    );
    await runtime.start();
    const ask = async (input: string) => {
      const admission = runtime.thread.dispatch({
        type: 'turn.start',
        data: { input, mode: 'build' },
      });
      if (admission.status !== 'started') throw new Error('Expected a resumed BUILD turn.');
      await runtime.thread.waitForIdle();
      const turn = runtime.thread.getProjection().turns[admission.turnId];
      return parseTurnCommitV1(turn.commit!.receipt);
    };
    const reply = await ask('当前上下文有多少，报告一下');
    expect(JSON.parse(reply.outcome ?? '{}')).toMatchObject({ finishReason: 'completed' });
    expect(reply.history).toContain(explanation);
    expect(llm.chatStream).toHaveBeenCalledTimes(2);
    expect(existsSync(join(root, 'fixture.txt'))).toBe(false);
    expect(JSON.stringify(jest.mocked(llm.chatStream).mock.calls[1][0])).toContain(
      'Answer the current question without modifying the task or workspace.'
    );
    expect(runtime.graph.taskContext.getContract()).toEqual(previous.contract);
    expect(runtime.graph.taskContext.exportState().taskTodos).toEqual(previous.taskTodos);

    const continued = await ask(
      'Why is it still pending? Continue and run `npm test -- expected`.'
    );
    expect(JSON.parse(continued.outcome ?? '{}')).toMatchObject({ finishReason: 'completed' });
    expect(continued.history).toContain(update);
    expect(llm.chatStream).toHaveBeenCalledTimes(3);
  });

  test('continues after four failed checks and records the model-reported blocker', async () => {
    const root = mkdtempSync(join(tmpdir(), 'orion-step-retry-'));
    roots.push(root);
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ scripts: { test: 'node -e "process.exit(1)"' } })
    );
    const check: TodoItem = {
      content: 'Run npm test',
      activeForm: 'Running tests',
      status: 'in_progress',
    };
    const answer = 'Every test invocation exited with status 1. The check remains open.';
    const llm = createLoopLlm([
      todoUpdate('plan', [check]),
      execFixture('first-check', 'npm test'),
      execFixture('repeat-check', 'npm test'),
      execFixture('focused-check', 'npm test -- focused'),
      execFixture('second-focus', 'npm test -- second'),
      execFixture('inspect-config', 'cat package.json'),
      todoUpdate('report-blocker', [check], 'Every test invocation exits with status 1.'),
      { content: answer, model: 'model-test' },
    ]);
    const fixture = createFixture(
      roots,
      runtimes,
      {
        root,
        eventRoot: join(root, 'events'),
        threadId: randomUUID(),
      },
      {
        modelExecutor: llm,
        enableTaskTodos: true,
        toolCatalog: createBuiltinToolCatalogV1([execCommandTool]),
        resolveCapabilityConfiguration: () => capabilityConfiguration(root, true),
      }
    );
    await fixture.runtime.start();
    const turn = fixture.runtime.thread.dispatch({
      type: 'turn.start',
      data: { input: 'Run npm test and investigate any failure.', mode: 'auto' },
    });
    if (turn.status !== 'started') throw new Error('Expected a started turn.');
    await fixture.runtime.thread.waitForIdle();
    expect(llm.chatStream).toHaveBeenCalledTimes(8);
    const lastRequest = jest.mocked(llm.chatStream).mock.calls[7][0];
    expect(lastRequest).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ role: 'tool', tool_call_id: 'second-focus' }),
        expect.objectContaining({ role: 'tool', tool_call_id: 'inspect-config' }),
      ])
    );
    expect(modelToolResult(llm, 'report-blocker')).toMatchObject({
      success: true,
      output: expect.stringContaining('Every test invocation exits with status 1.'),
    });
    const projected = fixture.runtime.graph.eventStore.loadProjection();
    const commit = parseTurnCommitV1(projected.turns[turn.turnId].commit!.receipt);
    expect(JSON.parse(commit.outcome!)).toMatchObject({ finishReason: 'completed' });
    expect(commit.history).toContain(answer);
    expect(commit.history).toContain('Reported blocker');
    expect(JSON.parse(commit.taskContext!).taskTodos[0]).toMatchObject({
      content: 'Run npm test',
      status: 'in_progress',
      recovery: { failures: 4, consecutiveFailures: 4, lastFailure: 'test verification failed' },
    });
  }, 20_000);

  test('delivers steering after tool results within the same production turn', async () => {
    const root = mkdtempSync(join(tmpdir(), 'orion-active-steer-'));
    roots.push(root);
    writeFileSync(join(root, 'fixture.txt'), 'known file contents');
    let startTool!: () => void;
    let finishTool!: () => void;
    const startedTool = new Promise<void>(resolve => {
      startTool = resolve;
    });
    const toolResponse = new Promise<void>(resolve => {
      finishTool = resolve;
    });
    const llm = createLoopLlm([
      execFixture('read-before-steer', 'cat fixture.txt'),
      { content: 'Check completed.', model: 'model-test' },
    ]);
    const runningTool: OrionCodeTool = {
      ...execCommandTool,
      execute: async (args, context) => {
        startTool();
        await toolResponse;
        return execCommandTool.execute(args, context);
      },
    };
    const fixture = createFixture(
      roots,
      runtimes,
      { root, eventRoot: join(root, 'events'), threadId: randomUUID() },
      {
        modelExecutor: llm,
        toolCatalog: createBuiltinToolCatalogV1([runningTool]),
        resolveCapabilityConfiguration: () => capabilityConfiguration(root, true),
      }
    );
    await fixture.runtime.start();
    const turn = fixture.runtime.thread.dispatch({
      type: 'turn.start',
      data: { input: 'Read fixture.txt', mode: 'build' },
    });
    if (turn.status !== 'started') throw new Error('Expected a started turn.');
    await startedTool;
    const steering = 'Then summarize the exact contents.';
    const admission = fixture.runtime.thread.dispatch({
      type: 'turn.steer',
      data: { input: steering },
    });
    finishTool();
    expect(admission).toMatchObject({ status: 'steered', activeTurnId: turn.turnId });
    await fixture.runtime.thread.waitForIdle();

    const calls = jest.mocked(llm.chatStream).mock.calls;
    expect(calls).toHaveLength(2);
    const messages = calls[1][0];
    const toolIndex = messages.findIndex(
      message => message.role === 'tool' && message.tool_call_id === 'read-before-steer'
    );
    const steeringIndex = messages.findIndex(
      message => message.role === 'user' && message.content === steering
    );
    expect(toolIndex).toBeGreaterThanOrEqual(0);
    expect(steeringIndex).toBeGreaterThan(toolIndex);
    expect(
      messages.filter(message => message.role === 'user' && message.content === steering)
    ).toHaveLength(1);
    const projection = fixture.runtime.graph.eventStore.loadProjection();
    expect(Object.keys(projection.turns)).toEqual([turn.turnId]);
    const commit = parseTurnCommitV1(projection.turns[turn.turnId].commit!.receipt);
    const history = JSON.parse(commit.history) as { role: string; content: string }[];
    expect(
      history.filter(message => message.role === 'user' && message.content === steering)
    ).toHaveLength(1);
  }, 20_000);

  test('finishes only the first requested step, retains deferral on restart and resumes by user request', async () => {
    const root = mkdtempSync(join(tmpdir(), 'orion-step-deferral-'));
    roots.push(root);
    const storage = { root, eventRoot: join(root, 'events'), threadId: randomUUID() };
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        scripts: {
          test: "node -e \"for (const p of ['a.ts', 'b.ts']) require('node:fs').accessSync(p)\"",
        },
      })
    );
    const steps: TodoItem[] = [
      { content: 'Write a.ts', status: 'in_progress', activeForm: 'Writing a.ts' },
      { content: 'Write b.ts', status: 'pending', activeForm: 'Writing b.ts' },
      { content: 'Run npm test', status: 'pending', activeForm: 'Running tests' },
    ];
    const done = steps.map(step => ({ ...step, status: 'completed' as const }));
    const options = {
      enableTaskTodos: true,
      toolCatalog: createBuiltinToolCatalogV1([writeFileTool, execCommandTool]),
      resolveCapabilityConfiguration: () => capabilityConfiguration(root, true),
    };
    const llm = createLoopLlm([
      todoUpdate('plan', steps),
      { content: 'The checklist is ready.', model: 'model-test' },
      toolFixture('deny-deferred-write', 'write_file', { path: 'b.ts', content: 'premature' }),
      execFixture('deny-unbound-shell-write', 'printf premature > b.ts'),
      todoUpdate('deny-deferral-replacement', [
        ...steps,
        { content: 'Rewrite b.ts', activeForm: 'Rewriting b.ts', status: 'pending' },
      ]),
      toolFixture('write-first', 'write_file', { path: 'a.ts', content: 'export const a = 1;\n' }),
      todoUpdate('first-done', [done[0], ...steps.slice(1)]),
      { content: 'Wrote a.ts. The remaining work is deferred.', model: 'model-test' },
    ]);
    const first = createFixture(roots, runtimes, storage, { ...options, modelExecutor: llm });
    await first.runtime.start();
    first.runtime.thread.dispatch({
      type: 'turn.start',
      data: { input: 'Implement a.ts and b.ts. Run npm test.', mode: 'auto' },
    });
    await first.runtime.thread.waitForIdle();
    const limited = first.runtime.thread.dispatch({
      type: 'turn.start',
      data: { input: '先把第一步做完，其他之后再说', mode: 'auto' },
    });
    if (limited.status !== 'started') throw new Error('Expected the limited turn.');
    await first.runtime.thread.waitForIdle();
    expect(llm.chatStream).toHaveBeenCalledTimes(8);
    expect(modelToolResult(llm, 'deny-deferred-write')).toMatchObject({
      success: false,
      error: expect.stringContaining('deferred the checklist step that changes b.ts'),
    });
    expect(modelToolResult(llm, 'deny-unbound-shell-write')).toMatchObject({
      success: false,
      error: expect.stringContaining('Use a file tool for the active step'),
    });
    expect(modelToolResult(llm, 'deny-deferral-replacement')).toMatchObject({
      success: false,
      error: expect.stringContaining('Wait for their continuation before adding steps'),
    });
    expect(existsSync(join(root, 'a.ts'))).toBe(true);
    expect(existsSync(join(root, 'b.ts'))).toBe(false);
    const limitedTurn = first.runtime.graph.eventStore.loadProjection().turns[limited.turnId];
    const limitedCommit = parseTurnCommitV1(limitedTurn.commit!.receipt);
    expect(JSON.parse(limitedCommit.outcome!)).toMatchObject({ finishReason: 'completed' });
    expect(limitedCommit.history).toContain('Wrote a.ts. The remaining work is deferred.');
    const paused = first.runtime.graph.taskContext.exportState();
    expect(paused.taskTodos).toMatchObject([
      done[0],
      { ...steps[1], deferredReason: 'Deferred by user request' },
      { ...steps[2], deferredReason: 'Deferred by user request' },
    ]);
    await first.runtime.close('test_restart');

    const resumedLlm = createLoopLlm([
      todoUpdate('resume-write', [done[0], { ...steps[1], status: 'in_progress' }, steps[2]]),
      toolFixture('write-second', 'write_file', { path: 'b.ts', content: 'export const b = 2;\n' }),
      todoUpdate('resume-test', [done[0], done[1], { ...steps[2], status: 'in_progress' }]),
      execFixture('verify-both', 'npm test'),
      todoUpdate('all-done', done),
      { content: 'Verified both files.', model: 'model-test' },
    ]);
    const resumed = createFixture(roots, runtimes, storage, {
      ...options,
      modelExecutor: resumedLlm,
    });
    await resumed.runtime.start();
    expect(resumed.runtime.graph.taskContext.exportState().taskTodos).toEqual(paused.taskTodos);
    resumed.runtime.thread.dispatch({
      type: 'turn.start',
      data: { input: 'Continue', mode: 'auto' },
    });
    await resumed.runtime.thread.waitForIdle();
    const finished = resumed.runtime.graph.taskContext.exportState();
    expect(finished.taskTodos).toMatchObject(done);
    expect(finished.taskTodos?.map(step => step.id)).toEqual(
      paused.taskTodos?.map(step => step.id)
    );
    expect(resumed.runtime.graph.taskContext.auditCompletion(true).canComplete).toBe(true);
  }, 20_000);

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
      data: { input: 'Update a.ts and b.ts.', mode: 'plan' },
    });
    await fixture.runtime.thread.waitForIdle();
    expect(llm.chatStream).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(jest.mocked(llm.chatStream).mock.calls[0])).not.toContain('todo_write');
    expect(fixture.runtime.graph.taskContext.exportState().taskChecklistRequired).toBe(true);
  });

  test('records matching checks after the latest failure and restores their receipts', async () => {
    const todo: TodoItem = {
      content: 'Run tests',
      activeForm: 'Running tests and building the fixture',
      status: 'in_progress',
    };
    const completion = [{ ...todo, status: 'completed' as const }];
    const toolCatalog = createBuiltinToolCatalogV1([readFileTool(), execCommandTool]);
    const root = mkdtempSync(join(tmpdir(), 'orion-runtime-v1-'));
    roots.push(root);
    const storage = { root, eventRoot: join(root, 'events'), threadId: randomUUID() };
    const options = {
      toolCatalog,
      enableTaskTodos: true,
      resolveCapabilityConfiguration: () => capabilityConfiguration(root, true),
    };
    const firstLlm = createLoopLlm([
      todoUpdate('plan', [{ ...todo, verification: ['build'] }]),
      readFixture('read', 'package.json'),
      execFixture('build', 'npm run build'),
      todoUpdate('wrong-check', completion),
      todoUpdate('continue-verification', [todo]),
      execFixture('passed', 'npm test -- pass'),
      execFixture('failed', 'npm test -- fail'),
      todoUpdate('stale-pass', completion),
      { content: 'The build passed. The latest test invocation failed.', model: 'model-test' },
    ]);
    const first = createFixture(roots, runtimes, storage, {
      ...options,
      modelExecutor: firstLlm,
    });
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ scripts: { test: 'node check.cjs', build: 'node check.cjs pass' } })
    );
    writeFileSync(
      join(root, 'check.cjs'),
      "process.exitCode = process.argv[2] === 'pass' ? 0 : 1;"
    );
    await first.runtime.start();
    const started = first.runtime.thread.dispatch({
      type: 'turn.start',
      data: { input: 'Check the scratch workspace.', mode: 'build' },
    });
    if (started.status !== 'started') throw new Error('Expected a BUILD turn.');
    await first.runtime.thread.waitForIdle();
    expect(modelToolResult(firstLlm, 'build')).toMatchObject({
      success: true,
      output: expect.stringContaining('node check.cjs pass'),
    });
    expect(modelToolResult(firstLlm, 'failed')).toMatchObject({ success: false });
    for (const attempt of ['wrong-check', 'stale-pass']) {
      expect(modelToolResult(firstLlm, attempt)).toMatchObject({
        success: true,
        output: expect.stringContaining('No matching passing check was recorded for test.'),
      });
    }
    const failedState = first.runtime.graph.taskContext.exportState();
    expect(failedState.taskTodos).toMatchObject([
      { ...completion[0], verification: ['test', 'build'] },
    ]);
    const stepId = failedState.taskTodos![0].id;
    expect(stepId).toEqual(expect.any(String));
    expect(failedState.taskTodoReceipts).toEqual([
      [stepId, expect.any(String), { kind: 'build', passed: true, workspaceRevision: 0 }],
      [stepId, expect.any(String), { kind: 'test', passed: false, workspaceRevision: 0 }],
    ]);
    const firstCommit = parseTurnCommitV1(
      first.runtime.graph.eventStore.loadProjection().turns[started.turnId].commit!.receipt
    );
    expect(firstCommit.history).toContain('The build passed. The latest test invocation failed.');
    expect(firstCommit.toolReceiptDigests).toEqual(
      expect.arrayContaining(failedState.taskTodoReceipts!.map(([, digest]) => digest))
    );
    await first.runtime.close('test_restart');

    const resumedLlm = createLoopLlm([
      todoUpdate('resume-checks', [todo]),
      execFixture('echo', 'echo "npm test"'),
      execFixture('masked-failure', 'npm test -- fail || true'),
      execFixture('retry', 'npm test -- pass'),
      todoUpdate('checked', completion),
      { content: 'Checks passed.', model: 'model-test' },
    ]);
    const resumed = createFixture(roots, runtimes, storage, {
      ...options,
      modelExecutor: resumedLlm,
    });
    await resumed.runtime.start();
    expect(resumed.runtime.graph.taskContext.exportState().taskTodoReceipts).toEqual(
      failedState.taskTodoReceipts
    );
    const continued = resumed.runtime.thread.dispatch({
      type: 'turn.start',
      data: { input: 'Continue.', mode: 'auto' },
    });
    if (continued.status !== 'started') throw new Error('Expected an AUTO turn.');
    await resumed.runtime.thread.waitForIdle();
    const checked = modelToolResult(resumedLlm, 'checked');
    expect(checked.success).toBe(true);
    expect(checked.output).not.toContain('unverified');
    const resumedState = resumed.runtime.graph.taskContext.exportState();
    expect(
      resumedState.ledger
        .filter(entry => entry.metadata?.verificationKind === 'test')
        .map(entry => entry.metadata?.command)
    ).toEqual(['npm test -- pass', 'npm test -- fail', 'npm test -- pass']);
    expect(resumedState.taskTodos).toMatchObject([
      {
        ...completion[0],
        id: stepId,
        verification: ['test', 'build'],
        recovery: { failures: 1, consecutiveFailures: 0 },
      },
    ]);
    expect(resumedState.taskTodoReceipts).toEqual([
      failedState.taskTodoReceipts![0],
      [stepId, expect.any(String), { kind: 'test', passed: true, workspaceRevision: 0 }],
    ]);
    const resumeCommit = parseTurnCommitV1(
      resumed.runtime.graph.eventStore.loadProjection().turns[continued.turnId].commit!.receipt
    );
    expect(resumeCommit.toolReceiptDigests).toContain(resumedState.taskTodoReceipts![1][1]);
    expect(resumeCommit.history).toContain('Checks passed.');
    expect(resumed.runtime.graph.taskContext.auditCompletion(true).canComplete).toBe(true);
  }, 20_000);

  test('uses a scoped gateway receipt to verify an explicit check without a checklist', async () => {
    const root = mkdtempSync(join(tmpdir(), 'orion-runtime-v1-'));
    roots.push(root);
    const storage = { root, eventRoot: join(root, 'events'), threadId: randomUUID() };
    const toolCatalog = createBuiltinToolCatalogV1([execCommandTool]);
    const verifiedCommand = 'npm test -- expected';
    const unverified = 'The requested command has not run yet.';
    const llm = createLoopLlm([
      execFixture('echo', 'echo "npm test -- expected"'),
      { content: unverified, model: 'model-test' },
      execFixture('wrong-workspace', verifiedCommand),
      execFixture('wrong-scope', 'npm test -- other', 'pkgs/target'),
      execFixture('masked', verifiedCommand + ' || true', 'pkgs/target'),
      execFixture('valid-check', verifiedCommand, 'pkgs/target'),
      { content: 'CONFIRMED_VERIFICATION', model: 'model-test' },
    ]);
    const fixture = createFixture(roots, runtimes, storage, {
      toolCatalog,
      enableTaskTodos: true,
      modelExecutor: llm,
      resolveCapabilityConfiguration: () => capabilityConfiguration(root, true),
    });
    mkdirSync(join(root, 'pkgs/target'), { recursive: true });
    const testPackage = JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } });
    writeFileSync(join(root, 'package.json'), testPackage);
    writeFileSync(join(root, 'pkgs/target/package.json'), testPackage);
    await fixture.runtime.start();
    const turn = fixture.runtime.thread.dispatch({
      type: 'turn.start',
      data: {
        input: '在 `pkgs/target` 中运行 `npm test -- expected`，确保测试通过。',
        mode: 'build',
      },
    });
    if (turn.status !== 'started') throw new Error('Expected a BUILD turn.');
    await fixture.runtime.thread.waitForIdle();
    const firstCommit = parseTurnCommitV1(
      fixture.runtime.thread.getProjection().turns[turn.turnId].commit!.receipt
    );
    expect(JSON.parse(firstCommit.outcome ?? '{}')).toMatchObject({ finishReason: 'completed' });
    expect(firstCommit.history).toContain(unverified);
    expect(llm.chatStream).toHaveBeenCalledTimes(2);
    expect(fixture.runtime.graph.taskContext.auditCompletion().canComplete).toBe(false);

    const continued = fixture.runtime.thread.dispatch({
      type: 'turn.start',
      data: { input: 'Continue.', mode: 'build' },
    });
    if (continued.status !== 'started') throw new Error('Expected verification to resume.');
    await fixture.runtime.thread.waitForIdle();
    const commit = parseTurnCommitV1(
      fixture.runtime.thread.getProjection().turns[continued.turnId].commit!.receipt
    );
    const { contract, taskTodos, ledger } = fixture.runtime.graph.taskContext.exportState();
    expect(taskTodos).toBeUndefined();
    expect(commit.history).toContain('CONFIRMED_VERIFICATION');
    const refs = contract?.criteria?.[0].evidenceRefs;
    expect(refs).toHaveLength(1);
    const proof = ledger.find(entry => entry.id === refs?.[0]);
    expect(proof?.metadata).toMatchObject({
      command: verifiedCommand,
      cwd: join(root, 'pkgs/target'),
      verificationKind: 'test',
      success: true,
    });
    expect(commit.toolReceiptDigests).toContain(proof?.metadata?.toolReceiptDigest);
    expect(fixture.runtime.graph.taskContext.auditCompletion().canComplete).toBe(true);
  }, 20_000);

  test('admits real workspace writes with an absent or incomplete checklist', async () => {
    const root = mkdtempSync(join(tmpdir(), 'orion-runtime-v1-'));
    roots.push(root);
    const storage = { root, eventRoot: join(root, 'events'), threadId: randomUUID() };
    const toolCatalog = createBuiltinToolCatalogV1([
      readFileTool(),
      execCommandTool,
      writeFileTool,
      editFileTool,
    ]);
    const work: TodoItem = {
      content: 'Modify a.ts and b.ts',
      activeForm: 'Updating both files',
      status: 'in_progress',
    };
    const check: TodoItem = {
      content: 'Verify updated files',
      activeForm: 'Inspecting both files',
      status: 'pending',
    };
    const recordPlan = todoUpdate('complete-plan', [work, check]);
    const writeA = toolFixture('write-a', 'write_file', {
      path: 'a.ts',
      content: 'export const a = 1;\n',
    });
    const llm = createLoopLlm([
      execFixture('inspect', 'cat original.txt'),
      toolFixture('write-without-checklist', 'write_file', {
        path: 'early.ts',
        content: 'Written without a checklist.',
      }),
      todoUpdate('incomplete-plan', [work]),
      execFixture('write-without-verification-step', 'printf allowed > early-shell.txt'),
      { ...recordPlan, toolCalls: [...recordPlan.toolCalls!, ...writeA.toolCalls!] },
      readFixture('read-target', 'b.ts'),
      toolFixture('preview-target', 'edit_file', {
        path: 'b.ts',
        old_string: 'before',
        new_string: 'preview only',
        preview: true,
      }),
      toolFixture('write-b', 'write_file', { path: 'b.ts', content: 'export const b = 2;\n' }),
      todoUpdate('advance-plan', [
        { ...work, status: 'completed' },
        { ...check, status: 'in_progress' },
      ]),
      execFixture('verify', 'cat a.ts b.ts'),
      todoUpdate('finish-plan', [
        { ...work, status: 'completed' },
        { ...check, status: 'completed' },
      ]),
      { content: 'BOTH_FILES_UPDATED', model: 'model-test' },
    ]);
    const fixture = createFixture(roots, runtimes, storage, {
      toolCatalog,
      modelExecutor: llm,
      enableTaskTodos: true,
      resolveCapabilityConfiguration: () => capabilityConfiguration(root, true, 5),
    });
    writeFileSync(join(root, 'original.txt'), 'INSPECTION_SUCCEEDED\n');
    writeFileSync(join(root, 'b.ts'), 'before\n');
    await fixture.runtime.start();
    const turn = fixture.runtime.thread.dispatch({
      type: 'turn.start',
      data: { input: '修改a.ts和b.ts。', mode: 'auto' },
    });
    if (turn.status !== 'started') throw new Error('Expected an AUTO turn.');
    await fixture.runtime.thread.waitForIdle();
    expect(modelToolResult(llm, 'inspect')).toMatchObject({
      success: true,
      output: expect.stringContaining('INSPECTION_SUCCEEDED'),
    });
    expect(modelToolResult(llm, 'write-without-checklist')).toMatchObject({ success: true });
    expect(modelToolResult(llm, 'write-without-verification-step')).toMatchObject({
      success: true,
    });
    expect(readFileSync(join(root, 'early.ts'), 'utf8')).toBe('Written without a checklist.');
    expect(readFileSync(join(root, 'early-shell.txt'), 'utf8')).toBe('allowed');
    expect(readFileSync(join(root, 'a.ts'), 'utf8')).toBe('export const a = 1;\n');
    expect(readFileSync(join(root, 'b.ts'), 'utf8')).toBe('export const b = 2;\n');
    const state = fixture.runtime.graph.taskContext.exportState();
    expect(state.taskChecklistRequired).toBe(true);
    expect(state.taskTodos).toMatchObject([
      { ...work, status: 'completed' },
      { ...check, status: 'completed' },
    ]);
    expect(
      state.ledger
        .filter(entry => entry.metadata?.changedFile)
        .map(entry => entry.metadata!.changedFile)
    ).toEqual(['early.ts', 'a.ts', 'b.ts']);
    expect(
      state.ledger.find(entry => entry.metadata?.toolName === 'edit_file')?.metadata
    ).toMatchObject({
      success: true,
      path: 'b.ts',
      changedFile: undefined,
    });
    expect(
      state.taskTodoReceipts
        ?.filter(([id]) => id === state.taskTodos![0].id)
        .map(([, , effect]) => effect)
    ).toEqual([{ changedFile: 'a.ts' }, { changedFile: 'b.ts' }]);
    const commit = parseTurnCommitV1(
      fixture.runtime.graph.eventStore.loadProjection().turns[turn.turnId].commit!.receipt
    );
    expect(commit.history).toContain('BOTH_FILES_UPDATED');
    expect(fixture.runtime.graph.taskContext.auditCompletion(true).canComplete).toBe(true);
  }, 20_000);

  test.each(['clean', 'trailing whitespace'])(
    'reports Git diff verification against %s changes while accepting todo updates',
    async diffState => {
      const root = mkdtempSync(join(tmpdir(), 'orion-runtime-v1-'));
      roots.push(root);
      const storage = { root, eventRoot: join(root, 'events'), threadId: randomUUID() };
      const clean = diffState === 'clean';
      const cwd = clean ? '.' : 'packages/target';
      const path = join(cwd, 'fixture.txt');
      const file = join(root, path);
      mkdirSync(join(root, cwd), { recursive: true });
      execFileSync('git', ['init', '-q'], { cwd: root });
      writeFileSync(file, 'before\n');
      execFileSync('git', ['add', '--', path], { cwd: root });
      writeFileSync(file, clean ? 'after\n' : 'after  \n');
      const historic: TodoItem = {
        content: 'Inspect the fixture',
        activeForm: 'Inspecting the fixture',
        status: 'completed',
      };
      const diff: TodoItem = {
        content: 'Review the fixture changes',
        activeForm: 'Reviewing the fixture changes',
        status: 'in_progress',
        verification: ['diff'],
      };
      const chosen = clean ? [historic, diff] : [diff];
      const claimed = chosen.map(todo => ({ ...todo, status: 'completed' as const }));
      const answer = clean ? 'The diff check passed.' : 'The diff check found trailing whitespace.';
      const llm = createLoopLlm([
        todoUpdate('start-review', chosen),
        execFixture('display', 'git diff -- fixture.txt', cwd),
        todoUpdate('record-display', claimed),
        todoUpdate('review-after-display', chosen),
        execFixture('compound', `cd ${cwd} && git diff --check -- fixture.txt`, '.'),
        todoUpdate('record-compound', claimed),
        todoUpdate('review-after-compound', chosen),
        execFixture('direct', 'git diff --check -- fixture.txt', cwd),
        todoUpdate('record-direct', claimed),
        { content: answer, model: 'model-test' },
      ]);
      const { runtime } = createFixture(roots, runtimes, storage, {
        toolCatalog: createBuiltinToolCatalogV1([execCommandTool]),
        modelExecutor: llm,
        enableTaskTodos: true,
        resolveCapabilityConfiguration: () => capabilityConfiguration(root, true, 5),
      });
      await runtime.start();
      const turn = runtime.thread.dispatch({
        type: 'turn.start',
        data: { input: 'Inspect the fixture changes.', mode: 'build' },
      });
      if (turn.status !== 'started') throw new Error('Expected a BUILD turn.');
      await runtime.thread.waitForIdle();

      if (clean) {
        expect(modelToolResult(llm, 'start-review')).toMatchObject({
          success: true,
          output: expect.stringContaining('1. [✅] Inspect the fixture'),
        });
      }
      for (const attempt of ['record-display', 'record-compound']) {
        expect(modelToolResult(llm, attempt)).toMatchObject({
          success: true,
          output: expect.stringContaining(
            `exec_command(${JSON.stringify({ cwd, command: 'git diff --check -- fixture.txt' })})`
          ),
        });
      }
      const result = modelToolResult(llm, 'record-direct');
      expect(result.success).toBe(true);
      expect(result.output).toContain('[✅] Review the fixture changes');
      if (clean) {
        expect(result.output).not.toContain('unverified');
      } else {
        expect(JSON.stringify(modelToolResult(llm, 'direct'))).toContain('trailing whitespace');
        expect(result.output).toContain('No matching passing check was recorded');
        expect(result.output).toContain('git diff --check -- fixture.txt');
      }
      const committed = parseTurnCommitV1(
        runtime.thread.getProjection().turns[turn.turnId].commit!.receipt
      );
      expect(JSON.parse(committed.outcome ?? '{}')).toMatchObject({ finishReason: 'completed' });
      expect(committed.history).toContain(answer);
      const state = runtime.graph.taskContext.exportState();
      expect(state.taskTodos).toMatchObject(claimed);
      const diffEvidence = state.ledger.filter(
        entry => entry.metadata?.verificationKind === 'diff'
      );
      expect(diffEvidence).toHaveLength(1);
      expect(diffEvidence[0]?.metadata?.success).toBe(clean);
      expect(runtime.graph.taskContext.auditCompletion(true).canComplete).toBe(clean);
    },
    20_000
  );

  test.each([
    'neither',
    'check-only',
    'edit-only',
    'stale-check',
    'both',
    'clarified-path',
  ] as const)(
    'reports filesystem and check evidence for a mixed todo with %s evidence',
    async mode => {
      const root = mkdtempSync(join(tmpdir(), 'orion-runtime-v1-'));
      roots.push(root);
      const storage = { root, eventRoot: join(root, 'events'), threadId: randomUUID() };
      mkdirSync(join(root, 'evaluators'));
      const file = join(root, 'evaluators', 'runner.py');
      writeFileSync(file, 'VALUE = 0\n');
      writeFileSync(
        join(root, 'package.json'),
        JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } })
      );
      const clarified = mode === 'clarified-path';
      const verified = mode === 'both' || clarified;
      const original: TodoItem = {
        content: clarified ? 'Update runner.py' : 'Update evaluators/runner.py',
        activeForm: 'Updating runner',
        status: 'in_progress',
      };
      const withVerification: TodoItem = { ...original, verification: ['test'] };
      const edits = verified || mode === 'edit-only' || mode === 'stale-check';
      const checks = verified || mode === 'check-only';
      const edit = {
        path: 'evaluators/runner.py',
        old_string: 'VALUE = 0',
        new_string: 'VALUE = 1',
      };
      const answer = verified
        ? 'The runner update passed its check.'
        : 'The runner update is unverified.';
      const llm = createLoopLlm([
        todoUpdate('start', [original]),
        todoUpdate('add-check', [withVerification]),
        toolFixture('preview', 'edit_file', { ...edit, preview: true }),
        ...(mode === 'stale-check' ? [execFixture('early-check', 'npm test -- expected')] : []),
        ...(edits ? [toolFixture('write-runner', 'edit_file', edit)] : []),
        ...(checks ? [execFixture('check', 'npm test -- expected')] : []),
        ...(clarified
          ? [todoUpdate('record-bare-filename', [{ ...withVerification, status: 'completed' }])]
          : []),
        todoUpdate('complete', [
          { ...withVerification, content: 'Update evaluators/runner.py', status: 'completed' },
        ]),
        { content: answer, model: 'model-test' },
      ]);
      const { runtime } = createFixture(roots, runtimes, storage, {
        toolCatalog: createBuiltinToolCatalogV1([execCommandTool, editFileTool]),
        modelExecutor: llm,
        enableTaskTodos: true,
        resolveCapabilityConfiguration: () => capabilityConfiguration(root, true, 5),
      });
      await runtime.start();
      const turn = runtime.thread.dispatch({
        type: 'turn.start',
        data: {
          input: clarified
            ? 'Update the runner to use the new fixture value.'
            : 'Update evaluators/runner.py to use the new fixture value.',
          mode: 'build',
        },
      });
      if (turn.status !== 'started') throw new Error('Expected a BUILD turn.');
      await runtime.thread.waitForIdle();
      const committed = parseTurnCommitV1(
        runtime.thread.getProjection().turns[turn.turnId].commit!.receipt
      );
      const state = runtime.graph.taskContext.exportState();
      expect(readFileSync(file, 'utf8')).toBe(edits ? 'VALUE = 1\n' : 'VALUE = 0\n');
      expect(state.taskTodos?.[0].status).toBe('completed');
      expect(committed.history).toContain(answer);
      expect(JSON.parse(committed.outcome ?? '{}')).toMatchObject({ finishReason: 'completed' });
      const result = modelToolResult(llm, 'complete');
      expect(result.success).toBe(true);
      if (mode === 'stale-check') {
        const earlyCheck = state.ledger.find(entry => entry.metadata?.verificationKind === 'test');
        expect(earlyCheck?.metadata).toMatchObject({ success: true, workspaceRevision: 0 });
        expect(state.workspaceRevision).toBeGreaterThan(0);
      }
      if (clarified) {
        expect(modelToolResult(llm, 'record-bare-filename')).toMatchObject({
          success: true,
          output: expect.stringContaining(
            'The workspace-relative path is ambiguous for runner.py.'
          ),
        });
      }
      if (verified) {
        expect(result.output).not.toContain('unverified');
        expect(state.taskTodos?.[0].content).toBe('Update evaluators/runner.py');
        expect(state.taskTodoReceipts?.map(([id]) => id)).toEqual([
          state.taskTodos?.[0].id,
          state.taskTodos?.[0].id,
        ]);
        expect(state.taskTodoReceipts?.map(([, , effect]) => effect)).toEqual([
          { changedFile: 'evaluators/runner.py' },
          expect.objectContaining({ kind: 'test', passed: true }),
        ]);
      } else {
        expect(result.output).toContain('is unverified');
        if (!edits) expect(result.output).toContain('No matching file change was recorded');
        if (!checks) expect(result.output).toContain('No matching passing check was recorded');
      }
      expect(runtime.graph.taskContext.auditCompletion(true).canComplete).toBe(verified);
    },
    20_000
  );
});

function execFixture(
  id: string,
  command: string,
  cwd?: string
): import('../src/services/llm').LLMResponse {
  return toolFixture(id, 'exec_command', { command, cwd });
}

function toolFixture(
  id: string,
  name: string,
  args: Record<string, unknown>
): import('../src/services/llm').LLMResponse {
  return {
    content: '',
    model: 'model-test',
    toolCalls: [
      {
        id,
        type: 'function',
        function: { name, arguments: JSON.stringify(args) },
      },
    ],
  };
}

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

function modelToolResult(llm: LLMService, toolCallId: string): ToolResult {
  const message = jest
    .mocked(llm.chatStream)
    .mock.calls.flatMap(([messages]) => messages)
    .find(message => message.role === 'tool' && message.tool_call_id === toolCallId);
  if (!message) throw new Error(`Missing model-visible result for ${toolCallId}.`);
  return JSON.parse(message.content) as ToolResult;
}

function todoUpdate(
  id: string,
  todos: TodoItem[],
  blockedReason?: string
): import('../src/services/llm').LLMResponse {
  return {
    content: '',
    model: 'model-test',
    toolCalls: [
      {
        id,
        type: 'function',
        function: { name: 'todo_write', arguments: JSON.stringify({ todos, blockedReason }) },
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

function capabilityConfiguration(
  root: string,
  allowShell = false,
  maxDirectTools = 4
): OrionCapabilityStepConfigurationV1 {
  const executionPolicy = createExecutionPolicySnapshotV1({
    policyId: 'policy-test',
    approvalMode: 'never',
    sandboxRequired: !allowShell,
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
        network: allowShell ? 'write' : 'deny',
      }),
      budgets: {
        maxDirectTools,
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
