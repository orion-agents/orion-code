import { buildTool } from '../src/framework/tool';
import { query } from '../src/framework/query';
import {
  buildHarnessContext,
  ContextLedger,
  createContextHarness,
  createTaskContract,
  renderContextCapsule,
} from '../src/harness';
import { getAutoCompact, resetAutoCompact } from '../src/services/compact/auto-compact';
import type { LLMResponse, LLMService, Message } from '../src/services/llm';

function makeMockLLM(
  responses: LLMResponse[],
  onCall?: (messages: Message[]) => void
): jest.Mocked<LLMService> {
  let callIndex = 0;
  return {
    chatStream: jest.fn(async (messages: Message[]) => {
      onCall?.(messages);
      const resp = responses[callIndex++];
      return resp ?? { content: 'done', model: 'test-model' };
    }),
    getModel: jest.fn(() => 'gpt-4o'),
    setModel: jest.fn(),
    getConfigSummary: jest.fn(() => ({ model: 'gpt-4o' })),
  } as unknown as jest.Mocked<LLMService>;
}

const bashTool = buildTool({
  name: 'bash',
  description: 'Run a shell command',
  parameters: {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'Command to run' },
    },
    required: ['command'],
  },
  execute: async () => ({ success: true, output: '' }),
  isReadOnly: () => true,
});

describe('Context Harness', () => {
  afterEach(() => {
    resetAutoCompact();
  });

  test('creates contract, ledger, and capsule from user input and tool evidence', () => {
    const contract = createTaskContract('完成输入背景修复，必须运行测试', '/repo');
    const ledger = new ContextLedger();
    ledger.recordUserRequirement('必须运行测试');
    ledger.recordToolResult({
      name: 'bash',
      args: { command: 'npm test -- --no-coverage' },
      result: JSON.stringify({ success: true, output: 'passed' }),
      duration: 123,
      success: true,
    });

    const harness = createContextHarness({
      cwd: '/repo',
      modelId: 'gpt-4o',
      state: {
        contract,
        ledger: ledger.getEntries(),
        updatedAt: Date.now(),
      },
    });

    const capsule = harness.getCapsule();
    expect(capsule?.contract?.objective).toContain('完成输入背景修复');
    expect(capsule?.verification.passed.length).toBe(1);
    expect(renderContextCapsule(capsule!)).toContain('Context Capsule');
  });

  test('assembler injects harness context after stable system prompt', () => {
    const harness = createContextHarness({ cwd: '/repo', modelId: 'gpt-4o' });
    harness.updateContractFromUserInput('修复 CLI 输入背景，要求不要改 provider');

    const original: Message[] = [
      { role: 'system', content: 'base system' },
      { role: 'user', content: 'hello' },
    ];
    const assembled = harness.assembleMessages(original);

    expect(assembled).not.toBe(original);
    expect(assembled[0]).toEqual({ role: 'system', content: 'base system' });
    expect(assembled[1].role).toBe('system');
    expect(assembled[1].content).toContain('Orion Code Context Harness');
    expect(assembled[1].content).toContain('修复 CLI 输入背景');
    expect(assembled[2]).toEqual({ role: 'user', content: 'hello' });
    expect(original[0].content).toBe('base system');
  });

  test('changes only the explicitly scoped Goal selector and blocks ambiguous substitutions', () => {
    const harness = createContextHarness({ cwd: '/repo', modelId: 'gpt-4o' });
    const objective = [
      'In `service-a`, run `npm test -- auth`.',
      'Run `npm test -- auth` in `service-b`.',
    ].join('\n');
    harness.updateContractFromUserInput(objective, 'goal-fixture');
    const before = harness.getContract()!;
    harness.observeGoalSteering(
      'Replace the file and then run `npm test -- other`.',
      'goal-fixture'
    );
    expect(harness.getContract()).toEqual(before);
    harness.observeGoalSteering(
      'Replace `npm test -- auth` with `npm test -- beta`.',
      'goal-fixture'
    );
    expect(harness.toJSON().goalVerificationBlocker).toContain('could not be identified');
    expect(harness.getContract()).toEqual(before);
    harness.observeGoalSteering(
      '把 `npm test -- auth` in `service-a` 替换成 `npm test -- beta`。',
      'goal-fixture'
    );
    expect(harness.toJSON().goalVerificationBlocker).toBeUndefined();
    expect(harness.getContract()?.criteria).toEqual([
      expect.objectContaining({
        id: before.criteria?.[0].id,
        statement: 'In `service-a`, run `npm test -- beta`.',
      }),
      before.criteria?.[1],
    ]);
  });

  test('query uses assembled messages and records tool results', async () => {
    const harness = createContextHarness({ cwd: '/repo', modelId: 'gpt-4o' });
    harness.updateContractFromUserInput('请运行测试验证');

    const seenRequests: Message[][] = [];
    const llm = makeMockLLM(
      [
        {
          content: '',
          model: 'gpt-4o',
          toolCalls: [
            {
              id: 'call-1',
              type: 'function',
              function: { name: 'bash', arguments: '{"command":"npm test -- --no-coverage"}' },
            },
          ],
        },
        { content: 'Tests passed', model: 'gpt-4o' },
      ],
      messages => seenRequests.push(messages)
    );

    const messages: Message[] = [
      { role: 'system', content: 'base' },
      { role: 'user', content: 'go' },
    ];

    for await (const _event of query({
      messages,
      tools: [bashTool],
      toolExecutor: async () => JSON.stringify({ success: true, output: 'passed' }),
      llm,
      harness,
    })) {
      // consume
    }

    expect(seenRequests[0][0].content).toBe('base');
    expect(seenRequests[0][1].role).toBe('system');
    expect(seenRequests[0][1].content).toContain('Orion Code Context Harness');
    expect(harness.getCapsule()?.verification.passed.length).toBe(1);
  });

  test('completion gate ignores descriptive test labels without a verification action', () => {
    const contract = createTaskContract('markdown render test', '/repo');

    expect(
      createContextHarness({
        cwd: '/repo',
        modelId: 'gpt-4o',
        state: { contract, ledger: [], updatedAt: Date.now() },
        config: { completionGate: 'block' },
      }).beforeComplete()
    ).toMatchObject({ canComplete: true, missing: [] });
  });

  test('keeps a restored todo status while rejecting a generic receipt as test evidence', () => {
    const harness = createContextHarness({
      cwd: '/repo',
      modelId: 'gpt-4o',
      config: { completionGate: 'block' },
      state: {
        ledger: [],
        updatedAt: 1,
        taskTodos: [
          { content: 'Run tests', activeForm: 'Running tests', status: 'completed' },
          { content: 'Inspect test fixtures', activeForm: 'Inspecting', status: 'completed' },
        ],
        taskTodoReceipts: [
          ['Run tests', 'read-receipt'],
          ['Inspect test fixtures', 'inspect-receipt'],
        ],
      },
    });
    expect(harness.toJSON().taskTodos).toEqual([
      expect.objectContaining({
        content: 'Run tests',
        status: 'completed',
        verification: ['test'],
      }),
      expect.objectContaining({ content: 'Inspect test fixtures', status: 'completed' }),
    ]);
    expect(harness.beforeComplete(true)).toMatchObject({
      canComplete: false,
      missing: [expect.stringContaining('Run tests" is unverified')],
    });
  });

  test('opens a fresh epoch for a distinct multi-file change with a verification suffix', () => {
    const harness = createContextHarness({ cwd: '/repo', modelId: 'gpt-4o' });
    harness.updateContractFromUserInput('Update a.ts and b.ts.\nKeep the old interface.');
    harness.updateTaskTodos([
      { content: 'Update a.ts and b.ts', activeForm: 'Editing', status: 'in_progress' },
    ]);
    const previous = harness.toJSON();
    expect(harness.classifyIntent('继续')).toMatchObject({
      kind: 'continue_current_task',
      taskEpoch: previous.taskEpoch,
    });
    expect(harness.classifyIntent('继续前面的任务，修改 a.ts 和 b.ts')).toMatchObject({
      rootObjectiveChanged: false,
      taskEpoch: previous.taskEpoch,
    });
    const next = harness.updateContractFromUserInput('Update c.ts and d.ts then run tests.');
    expect(next).toMatchObject({ kind: 'new_task', taskEpoch: previous.taskEpoch! + 1 });
    expect(harness.toJSON()).toMatchObject({
      taskEpoch: next!.taskEpoch,
      taskChecklistTargets: ['c.ts', 'd.ts'],
      activeConstraints: [],
      contract: { taskEpoch: next!.taskEpoch, objective: 'Update c.ts and d.ts then run tests.' },
    });
    expect(harness.toJSON().taskTodos).toBeUndefined();
    expect(harness.classifyIntent('修改 e.ts 和 f.ts 并运行测试')).toMatchObject({
      kind: 'new_task',
    });
  });

  test('keeps a referred single file out of multi-file checklist guidance', () => {
    const harness = createContextHarness({ cwd: '/repo', modelId: 'gpt-4o' });
    harness.updateContractFromUserInput('Read the hidden fixture and report its identifier.');
    harness.updateContractFromUserInput(
      'Fix normalizeName in normalize.mjs. Read and edit that file only, then run npm test.'
    );
    expect(harness.toJSON().taskChecklistRequired).toBeUndefined();
    expect(harness.toJSON().taskChecklistTargets).toEqual(['normalize.mjs']);
    harness.updateContractFromUserInput('Update a.ts and b.ts, then run npm test.');
    expect(harness.toJSON()).toMatchObject({
      taskChecklistRequired: true,
      taskChecklistTargets: ['a.ts', 'b.ts'],
    });
  });

  test('starts an unrelated explicit single-file task without inheriting prior check criteria', () => {
    const harness = createContextHarness({ cwd: '/repo', modelId: 'gpt-4o' });
    harness.updateContractFromUserInput('Update prior.ts and run `npm test -- prior`.');
    const previous = harness.toJSON();
    expect(
      previous.contract?.criteria?.some(criterion =>
        criterion.statement.includes('npm test -- prior')
      )
    ).toBe(true);
    expect(harness.updateContractFromUserInput('Create current.ts for the fixture.')).toMatchObject(
      {
        kind: 'new_task',
        taskEpoch: previous.taskEpoch! + 1,
      }
    );
    const current = harness.toJSON();
    expect(current.taskChecklistTargets).toEqual(['current.ts']);
    expect(current.contract?.objective).toBe('Create current.ts for the fixture.');
    expect(
      current.contract?.criteria?.map(criterion => criterion.statement).join('\n') ?? ''
    ).not.toContain('npm test -- prior');
  });

  test('suggests missing checklist targets and excludes read-only reference paths', () => {
    const harness = createContextHarness({
      cwd: '/repo',
      modelId: 'gpt-4o',
      config: { completionGate: 'block' },
    });
    harness.updateContractFromUserInput('Update a.ts and b.ts based on examples/reference.ts.');
    const copy = () => harness.toJSON();
    const guidance = (state: ReturnType<typeof copy>) =>
      buildHarnessContext(state, 'gpt-4o', {}, { includeTaskTodos: true }).text;
    const step = {
      content: 'Update a.ts',
      activeForm: 'Updating a.ts',
      status: 'in_progress',
    } as const;
    const verify = {
      content: 'Verify the changes in a.ts and b.ts',
      activeForm: 'Verifying',
      status: 'pending',
    } as const;
    expect(harness.updateTaskTodos([step, verify])).toBeUndefined();
    expect(copy().taskChecklistTargets).toEqual(['a.ts', 'b.ts']);
    expect(guidance(copy())).toContain('Include: b.ts.');
    expect(harness.deferredWorkspaceWriteReason({ path: 'b.ts' })).toBeUndefined();
    const restored = createContextHarness({ cwd: '/repo', modelId: 'gpt-4o', state: copy() });
    expect(guidance(restored.toJSON())).toContain('Include: b.ts.');
    expect(
      restored.updateTaskTodos([
        step,
        { ...step, content: 'Edit ./b.ts', status: 'pending' },
        verify,
      ])
    ).toBeUndefined();
    expect(guidance(restored.toJSON())).not.toContain('Include: b.ts.');
  });

  test('requires a receipt matching an explicitly selected verification command and directory', () => {
    const harness = createContextHarness({ cwd: '/repo', modelId: 'gpt-4o' });
    harness.updateContractFromUserInput('Run the exact test.');
    const step = {
      content: 'Run `npm test -- --select=target` in `./packages/a`',
      activeForm: 'Running the selected test',
      status: 'in_progress',
    } as const;
    const done = [{ ...step, status: 'completed' }] as const;
    expect(harness.updateTaskTodos([step])).toBeUndefined();
    const id = harness.activeTaskTodo()!;
    harness.recordTaskTodoReceipt(id, {
      digest: 'wrong-directory',
      kind: 'test',
      passed: true,
      command: 'npm test -- --select=target',
      cwd: './packages/b',
    });
    harness.recordTaskTodoReceipt(id, {
      digest: 'wrong-selector',
      kind: 'test',
      passed: true,
      command: 'npm test -- --select=other',
      cwd: './packages/a',
    });
    expect(harness.updateTaskTodos([...done])).toMatchObject({
      todos: [{ status: 'completed' }],
      warnings: [expect.stringContaining('npm test -- --select=target')],
    });
    expect(harness.updateTaskTodos([step])).toBeUndefined();
    expect(harness.activeTaskTodo()).toBe(id);
    harness.recordTaskTodoReceipt(id, {
      digest: 'matched-selector',
      kind: 'test',
      passed: true,
      command: 'npm test -- --select=target',
      cwd: '/repo/packages/a',
    });
    expect(harness.updateTaskTodos([...done])).toBeUndefined();
  });

  test('reports stale verification while retaining restored todo status', () => {
    const options = { cwd: '/repo', modelId: 'test', config: { completionGate: 'block' } } as const;
    const contract = createTaskContract('Inspect fixtures', '/repo');
    const old = { content: 'Run tests', activeForm: 'Running tests', status: 'completed' } as const;
    const next = {
      content: 'Inspect fixtures',
      activeForm: 'Inspecting fixtures',
      status: 'in_progress',
    } as const;
    const original = createContextHarness({
      ...options,
      state: { contract, ledger: [], updatedAt: 1, taskTodos: [old] },
    });
    const restored = createContextHarness({ ...options, state: original.toJSON() });
    const result = restored.updateTaskTodos([old, next]);
    expect(result).toMatchObject({
      todos: [{ content: old.content, status: 'completed' }, next],
      warnings: [expect.stringContaining('No matching passing check was recorded for test')],
    });
    expect(restored.activeTaskTodo()).toBe(restored.toJSON().taskTodos?.[1].id);
    expect(restored.beforeComplete(true).canComplete).toBe(false);
    restored.updateContractFromUserInput('Update other/a.ts and other/b.ts');
    expect(restored.toJSON().taskTodos).toBeUndefined();
  });

  test('requires an exact path when multiple requested files have the same basename', () => {
    const options = { cwd: '/repo', modelId: 'test' };
    const harness = createContextHarness(options);
    harness.updateContractFromUserInput('Update tools/runner.py and tests/runner.py.');
    const todo = {
      content: 'Update runner.py',
      activeForm: 'Updating a runner',
      status: 'in_progress',
    } as const;
    expect(harness.updateTaskTodos([todo])).toBeUndefined();
    const id = harness.activeTaskTodo()!;
    harness.recordTaskTodoReceipt(id, {
      digest: 'tools-write',
      passed: true,
      changedFile: 'tools/runner.py',
    });
    expect(harness.updateTaskTodos([{ ...todo, status: 'completed' }])).toMatchObject({
      warnings: [expect.stringContaining('path is ambiguous')],
    });
    const narrowed = { ...todo, content: 'Update tests/runner.py' };
    expect(harness.updateTaskTodos([narrowed])).toBeUndefined();
    expect(harness.activeTaskTodo()).toBe(id);
    const restored = createContextHarness({ ...options, state: harness.toJSON() });
    const finish = { ...narrowed, status: 'completed' } as const;
    expect(restored.updateTaskTodos([finish])).toMatchObject({
      warnings: [expect.stringContaining('tests/runner.py')],
    });
    expect(restored.updateTaskTodos([narrowed])).toBeUndefined();
    restored.recordTaskTodoReceipt(id, {
      digest: 'tests-write',
      passed: true,
      changedFile: 'tests/runner.py',
    });
    expect(restored.updateTaskTodos([finish])).toBeUndefined();
    expect(restored.toJSON().taskTodos?.[0].id).toBe(id);
  });

  test.each(['可执行', '可运行'])(
    'a line-count request with a %s example does not retry a completed answer',
    async qualifier => {
      const input = `检查 fixture.tsv，跑一次行数统计，然后给出结论、结果表和${qualifier}示例。`;
      const command = 'wc -l < fixture.tsv';
      const harness = createContextHarness({
        cwd: '/repo',
        modelId: 'gpt-4o',
        config: { completionGate: 'block' },
      });
      harness.updateContractFromUserInput(input);
      const llm = makeMockLLM([
        {
          content: '',
          model: 'gpt-4o',
          toolCalls: [
            {
              id: 'count-rows',
              type: 'function',
              function: { name: 'bash', arguments: JSON.stringify({ command }) },
            },
          ],
        },
        { content: '核对完成，文件共 3 行。', model: 'gpt-4o' },
      ]);

      for await (const _event of query({
        messages: [{ role: 'user', content: input }],
        tools: [bashTool],
        toolExecutor: async () => JSON.stringify({ success: true, output: '3' }),
        llm,
        harness,
      })) {
        // Consume the complete turn.
      }

      expect(llm.chatStream).toHaveBeenCalledTimes(2);
      expect(harness.beforeComplete()).toMatchObject({ canComplete: true, missing: [] });
      expect(harness.toJSON().ledger).toContainEqual(
        expect.objectContaining({
          type: 'tool_result',
          metadata: expect.objectContaining({ command, verificationKind: 'generic' }),
        })
      );
    }
  );

  test('a successful line count does not satisfy a required npm test', () => {
    const harness = createContextHarness({
      cwd: '/repo',
      modelId: 'gpt-4o',
      config: { completionGate: 'block' },
    });
    harness.updateContractFromUserInput(
      '检查 fixture.tsv，跑一次行数统计，然后给出可执行示例。\n必须运行 npm test，确保测试通过。'
    );
    harness.recordToolResult({
      name: 'exec_command',
      args: { command: 'wc -l < fixture.tsv' },
      result: JSON.stringify({ success: true, output: '3' }),
      duration: 1,
      success: true,
    });

    expect(harness.beforeComplete()).toMatchObject({
      canComplete: false,
      criterionResults: [
        expect.objectContaining({ applicable: false }),
        expect.objectContaining({ requiredKinds: ['test'], missingKinds: ['test'] }),
      ],
    });
  });

  test('completion gate does not lock the exact #150 bare-test smoke input', () => {
    const harness = createContextHarness({
      cwd: '/repo',
      modelId: 'gpt-4o',
      config: { completionGate: 'block' },
    });

    harness.updateContractFromUserInput('test');
    harness.updateContractFromUserInput('了解下整个项目');

    expect(harness.beforeComplete()).toMatchObject({ canComplete: true, missing: [] });
  });

  test('completion gate requires evidence for explicit verification instructions', () => {
    const contract = createTaskContract('Please run npm test and ensure the tests pass', '/repo');

    expect(
      createContextHarness({
        cwd: '/repo',
        modelId: 'gpt-4o',
        state: { contract, ledger: [], updatedAt: Date.now() },
        config: { completionGate: 'block' },
      }).beforeComplete()
    ).toMatchObject({
      canComplete: false,
      missing: ['Verification missing for Please run npm test and ensure the tests pass.'],
    });
  });

  test('does not admit opaque tool output as passing verification evidence', () => {
    const harness = createContextHarness({
      cwd: '/repo',
      modelId: 'gpt-4o',
      state: {
        contract: createTaskContract('Please run npm test and ensure the tests pass', '/repo'),
        ledger: [],
        updatedAt: 1,
      },
      config: { completionGate: 'block' },
    });

    harness.recordToolResult({
      name: 'exec_command',
      args: { command: 'npm test' },
      result: 'all tests passed',
      duration: 5,
      success: true,
    });

    expect(harness.beforeComplete()).toMatchObject({ canComplete: false });
    expect(harness.getCapsule()?.verification.passed).toEqual([]);
    expect(harness.toJSON().ledger[0].metadata?.success).toBeUndefined();
  });

  test('auto compact preserves context capsule', async () => {
    const harness = createContextHarness({ cwd: '/repo', modelId: 'gpt-4o' });
    harness.updateContractFromUserInput('完成 Context Harness，必须保留 open todos');

    const autoCompact = getAutoCompact({
      modelId: 'gpt-4o',
      maxMessages: 2,
      getContextCapsule: () => harness.getCapsule(),
    });

    const messages: Message[] = [
      { role: 'system', content: 'base' },
      ...Array.from({ length: 12 }, (_, i) => ({
        role: 'user' as const,
        // Use genuinely compressible history. Automatic compaction now rejects
        // a capsule/summary that would be as large as the original prompt.
        content: `old message ${i} ${'historical context '.repeat(30)}`,
      })),
    ];

    const compacted = await autoCompact.checkAndCompact(messages, 125000);
    const joined = compacted.map(message => message.content).join('\n');

    expect(compacted.length).toBeLessThan(messages.length);
    expect(joined).toContain('Context Capsule');
    expect(joined).toContain('完成 Context Harness');
  });

  test('compact capsule preserves root objective, constraints, verification, and next action', () => {
    const harness = createContextHarness({ cwd: '/repo', modelId: 'test-model' });
    harness.updateContractFromUserInput('ship v0.2.14 stable agent loop');
    harness.updateContractFromUserInput('complete completion gate and compact/resume continuity');

    // Simulate a tool-laden turn to generate ledger entries and populate capsule
    harness.ingestTurn({
      userInput: 'complete the completion gate feature',
      assistantContent: 'I completed the completion gate feature.',
      sessionMessages: [
        { role: 'user', content: 'complete the completion gate feature' },
        { role: 'assistant', content: 'I completed the completion gate feature.' },
      ],
    });

    const capsule = harness.getCapsule();
    if (capsule) {
      // Capsule is structured — it preserves contract and next action
      expect(capsule.nextAction).toBeTruthy();
      expect(capsule.currentPlan).toBeDefined();
      expect(capsule.keyFacts).toBeDefined();
    }

    const state = harness.toJSON();
    expect(state.rootObjective).toContain('ship v0.2.14');
    expect(state.activeInstruction).toContain('completion gate');
  });

  test('compact capsule excludes raw assistant transcripts', () => {
    const harness = createContextHarness({ cwd: '/repo', modelId: 'test-model' });
    harness.updateContractFromUserInput('build agent loop');

    harness.ingestTurn({
      userInput: 'fix the bug',
      assistantContent:
        'I fixed the bug by editing src/index.ts. The previous implementation was flawed in how it handled edge cases.',
      sessionMessages: [
        { role: 'user', content: 'fix the bug' },
        {
          role: 'assistant',
          content:
            'I fixed the bug by editing src/index.ts. The previous implementation was flawed in how it handled edge cases.',
        },
      ],
    });

    // Capsule is structured — raw assistant text should not leak in
    const capsule = harness.getCapsule();
    if (capsule) {
      expect(capsule.nextAction).toBeTruthy();
      // The raw reasoning text should not appear in the capsule
      // (capsule.keyFacts contains extracted structured facts, not raw transcripts)
      const keyFactsText = capsule.keyFacts.map(fact => fact.content).join('\n');
      expect(keyFactsText).not.toContain('previous implementation was flawed');
    }
  });
});
