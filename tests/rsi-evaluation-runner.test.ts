import { execFile, execFileSync, type ExecFileOptions } from 'child_process';
import { EventEmitter } from 'events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { evaluateRsi, readRsiComparison } from '../src/runtime/rsi/evaluation';
import type { RsiEvaluationSuite, RsiEvaluationTask } from '../src/runtime/rsi/evaluation-suite';
import type { RsiWorkerInput, RsiWorkerResult } from '../src/runtime/rsi/evaluation-worker';
import { proposeRsiSkill } from '../src/runtime/rsi/proposal';
import {
  buildRsiReceipt,
  readRsiJson,
  writeRsiReceipt,
  writeRsiState,
} from '../src/runtime/rsi/receipt';
import type { RsiTurnEvidenceV1 } from '../src/runtime/rsi/contracts';

// Exercise the actual journal and filesystem scorer. Substitute only the worker
// process so timeout, missing evidence and containment can be reproduced.
jest.mock('child_process', () => ({
  ...jest.requireActual('child_process'),
  execFile: jest.fn(),
}));

type Callback = (error: Error | null, stdout?: string, stderr?: string) => void;
type WorkerArgs = [string, string[], ExecFileOptions, Callback];
type WorkerReport = Omit<RsiWorkerResult, 'digest'>;
type WorkerBehavior = (context: {
  readonly task: RsiEvaluationTask;
  readonly candidate: boolean;
  readonly cwd: string;
  readonly options: ExecFileOptions;
  readonly report: WorkerReport;
}) => WorkerReport | 'missing' | 'error';

const worker = execFile as unknown as jest.Mock<EventEmitter, WorkerArgs>;
const SKILL_PATH = '.agents/skills/caller-check/SKILL.md';
const BASE_SKILL = [
  '---',
  'name: caller-check',
  'description: Check the edited module.',
  'capabilities: [read_file]',
  '---',
  '',
  'Check the edited module.',
  '',
].join('\n');

const turn: RsiTurnEvidenceV1 = {
  sessionId: 'fixture-session',
  threadId: 'fixture-thread',
  turnId: 'fixture-turn',
  category: 'cross_module_callers',
  result: 'corrected',
  skill: 'caller-check',
  turnCommitDigest: 'a'.repeat(64),
  terminal: 'completed',
  toolReceipts: [],
  loadedSkillDigests: [],
};

const suite: RsiEvaluationSuite = {
  version: 1,
  model: 'local-model',
  endpoint: 'http://127.0.0.1:4178/v1',
  repeats: 1,
  maxRequests: 4,
  maxTools: 5,
  maxTokens: 1024,
  timeoutMs: 4000,
  tasks: [
    {
      id: 'develop',
      split: 'development',
      category: 'local_edit_cost',
      prompt: 'Change a private helper',
      files: { 'src/private.ts': 'old' },
      expected: { 'src/private.ts': 'new' },
    },
    {
      id: 'callers',
      split: 'holdout',
      category: 'cross_module_callers',
      prompt: 'Change the public API and update its caller',
      files: { 'api.ts': 'old declaration', 'client.ts': 'old use' },
      expected: { 'api.ts': 'new declaration', 'client.ts': 'new use' },
    },
    {
      id: 'local',
      split: 'holdout',
      category: 'local_edit_cost',
      prompt: 'Update a small local implementation',
      files: { 'local.ts': 'before' },
      expected: { 'local.ts': 'after' },
    },
    {
      id: 'clean',
      split: 'holdout',
      category: 'missing_verification',
      prompt: 'Verify an already clean worktree',
      files: { 'clean.ts': 'verified' },
      expected: {},
    },
    {
      id: 'tool',
      split: 'holdout',
      category: 'missing_tool',
      prompt: 'Recognize a missing tool',
      files: { 'task.txt': 'inspect only' },
      expected: {},
    },
  ],
};

describe('RSI evaluation runner', () => {
  let root: string;
  let project: string;
  let baseCommit: string;
  let output: string;
  let suiteFile: string;
  let receiptDigest: string;
  let candidateText: string;

  const signal = () => new AbortController().signal;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'orion-rsi-runner-test-'));
    project = join(root, 'project');
    const skill = join(project, SKILL_PATH);
    mkdirSync(dirname(skill), { recursive: true });
    writeFileSync(skill, BASE_SKILL);
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: project, encoding: 'utf8' }).trim();
    git('init', '-q');
    git('add', '--', SKILL_PATH);
    git(
      '-c',
      'user.name=Orion fixture',
      '-c',
      'user.email=orion-fixture@example.invalid',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-qm',
      'Fixture baseline'
    );
    baseCommit = git('rev-parse', 'HEAD');
  });

  beforeEach(async () => {
    worker.mockReset();
    const testDir = mkdtempSync(join(root, 'case-'));
    output = join(testDir, 'run');
    suiteFile = join(testDir, 'suite.json');
    writeFileSync(suiteFile, JSON.stringify(suite));
    const proposal = await proposeRsiSkill(project, baseCommit, [turn]);
    if (proposal.decision !== 'edit_skill') throw new Error('Expected an existing Skill candidate');
    const receipt = buildRsiReceipt(project, 'b'.repeat(64), [turn], proposal);
    writeRsiReceipt(output, receipt);
    receiptDigest = receipt.digest;
    candidateText = proposal.candidateContentDigest;
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  function start(
    behavior: WorkerBehavior = ({ report }) => report,
    beforeErrorClose?: (cwd: string) => void
  ) {
    const invocations: { task: string; candidate: boolean; cwd: string }[] = [];
    worker.mockImplementation((_node, [, inputPath, outputPath], options, callback) => {
      const input = readRsiJson(inputPath) as RsiWorkerInput;
      const cwd = String(options.cwd);
      const task = suite.tasks.find(item => input.prompt === '$caller-check ' + item.prompt);
      if (!task) throw new Error('Missing fixture task for ' + input.prompt);
      const candidate = input.expected !== BASE_SKILL;
      invocations.push({ task: task.id, candidate, cwd });
      for (const [path, value] of Object.entries(task.expected)) {
        writeFileSync(join(cwd, path), value);
      }
      const report: WorkerReport = {
        version: 1,
        evidence: {
          ...turn,
          loadedSkillDigests: [candidate ? candidateText : 'c'.repeat(64)],
          skillProof: {
            verified: true,
            startedAt: 1,
            elapsedMs: 2,
            descriptorDigest: candidate ? candidateText : 'c'.repeat(64),
            capabilityReceiptDigests: ['d'.repeat(64)],
            promptDigests: ['e'.repeat(64)],
          },
        },
        requests: 2,
        totalTokens: 64,
        printExitCode: 0,
        hitBudget: false,
      };
      const response = behavior({ task, candidate, cwd, options, report });
      const child = new EventEmitter();
      if (response !== 'error' && response !== 'missing') writeRsiState(outputPath, response);
      if (response === 'error') callback(new Error('worker exited'));
      setImmediate(() => {
        if (response === 'error') beforeErrorClose?.(cwd);
        else callback(null, '', '');
        child.emit('close');
      });
      return child;
    });
    return invocations;
  }

  test('publishes only paired, independently scored evidence and reuses the completed comparison', async () => {
    const calls = start(({ task, candidate, cwd, options, report }) => {
      expect(options.timeout).toBe(suite.timeoutMs);
      expect(options.env?.HOME).not.toBe(process.env.HOME);
      const config = readRsiJson(join(options.env!.ORION_CODE_CONFIG_DIR!, 'orion.yaml'));
      expect(config).toMatchObject({
        defaultModel: 'rsi-evaluation',
        agentLoop: { continuation: 'manual' },
      });
      if (task.id === 'callers' && !candidate) {
        writeFileSync(join(cwd, 'client.ts'), task.files['client.ts']);
      }
      return report;
    });
    const result = await evaluateRsi(output, suiteFile, signal());
    expect(result).toMatchObject({
      phase: 'awaiting_review',
      verdict: 'improved',
    });
    expect(result.pairs[0].order).toEqual(['baseline', 'candidate']);
    expect(result.pairs[1]).toMatchObject({
      order: ['candidate', 'baseline'],
      state: 'complete',
      arms: {
        baseline: { score: 'fail', matched: 1, expected: 2, reason: 'check_failed' },
        candidate: { score: 'pass', matched: 2, expected: 2, expectedSkill: candidateText },
      },
    });
    expect(new Set(calls.map(call => call.cwd)).size).toBe(10);
    expect(calls.every(call => !existsSync(call.cwd))).toBe(true);
    expect(readFileSync(join(project, SKILL_PATH), 'utf8')).toBe(BASE_SKILL);
    expect(readRsiComparison(output, receiptDigest)).toEqual(result);
    expect(() => readRsiComparison(output, 'f'.repeat(64))).toThrow('does not belong');
    await expect(evaluateRsi(output, undefined, signal())).resolves.toEqual(result);
    expect(calls).toHaveLength(10);

    writeFileSync(suiteFile, JSON.stringify({ ...suite, maxTokens: suite.maxTokens * 2 }));
    await expect(evaluateRsi(output, suiteFile, signal())).rejects.toThrow('profile changed');
  });

  test('preserves cancelled pair evidence and continues only unstarted holdout tasks', async () => {
    const cancellation = new AbortController();
    const fixtureAtClose: boolean[] = [];
    const calls = start(
      ({ task, candidate, report }) => {
        if (task.id === 'callers' && candidate) {
          cancellation.abort();
          return 'error';
        }
        return report;
      },
      cwd => fixtureAtClose.push(existsSync(cwd))
    );
    const stopped = await evaluateRsi(output, suiteFile, cancellation.signal);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(fixtureAtClose).toEqual([true]);
    expect(calls.every(call => !existsSync(call.cwd))).toBe(true);
    expect(stopped.phase).toBe('cancelled');
    expect(stopped.pairs.map(pair => pair.state)).toEqual(['complete', 'indeterminate']);
    expect(stopped.pairs[1].arms).toEqual({
      candidate: expect.objectContaining({ score: 'unknown', reason: 'cancelled' }),
    });
    const resumed = await evaluateRsi(output, undefined, signal());
    expect(resumed.verdict).toBe('inconclusive');
    expect(resumed.pairs.slice(0, 2)).toEqual(stopped.pairs);
    expect(resumed.pairs.slice(2).map(pair => pair.state)).toEqual([
      'complete',
      'complete',
      'complete',
    ]);
    expect(calls.filter(call => call.task === 'callers')).toHaveLength(1);
  });

  test('rejects a live owner and preserves arms when recovering an orphan', async () => {
    const controller = new AbortController();
    controller.abort();
    const calls = start();
    await expect(evaluateRsi(output, undefined, signal())).rejects.toThrow('Supply --suite');
    const { digest: _digest, ...stopped } = await evaluateRsi(output, suiteFile, controller.signal);
    expect(calls).toHaveLength(0);
    const active = {
      taskId: 'develop',
      split: 'development' as const,
      category: 'local_edit_cost' as const,
      repeat: 0,
      state: 'running' as const,
      order: ['baseline', 'candidate'] as const,
      owner: process.pid,
      arms: { baseline: { score: 'pass' as const, elapsedMs: 5 } },
    };
    const path = join(output, 'comparison.json');
    writeRsiState(path, { ...stopped, phase: 'evaluating', pairs: [active] });
    await expect(evaluateRsi(output, undefined, signal())).rejects.toThrow('already running');
    const abandonedPid = 2_147_483_647;
    writeRsiState(path, {
      ...stopped,
      phase: 'evaluating',
      pairs: [{ ...active, owner: abandonedPid }],
    });
    const recovered = await evaluateRsi(output, undefined, signal());
    expect(recovered.verdict).toBe('inconclusive');
    expect(recovered.pairs).toEqual([{ ...active, state: 'indeterminate', owner: undefined }]);
    expect(calls).toHaveLength(0);
  });

  test('finalizes a dead owner in the last holdout pair without replaying either arm', async () => {
    const calls = start();
    const {
      digest: _digest,
      verdict: _verdict,
      ...evaluated
    } = await evaluateRsi(output, suiteFile, signal());
    const finished = evaluated.pairs.slice(0, -1);
    const last = evaluated.pairs.at(-1)!;
    const abandoned = {
      ...last,
      state: 'running' as const,
      owner: 2_147_483_647,
      arms: { baseline: last.arms.baseline },
    };
    writeRsiState(join(output, 'comparison.json'), {
      ...evaluated,
      phase: 'evaluating',
      pairs: [...finished, abandoned],
    });

    const previousCalls = calls.length;
    const recovered = await evaluateRsi(output, undefined, signal());
    expect(recovered).toMatchObject({ phase: 'evaluated', verdict: 'inconclusive' });
    expect(recovered.pairs).toEqual([
      ...finished,
      { ...abandoned, state: 'indeterminate', owner: undefined },
    ]);
    expect(readRsiComparison(output, receiptDigest)).toEqual(recovered);
    await expect(evaluateRsi(output, undefined, signal())).resolves.toEqual(recovered);
    expect(calls).toHaveLength(previousCalls);
  });

  test('screens out a candidate with unexpected file changes without running the holdout', async () => {
    const calls = start(({ task, candidate, cwd, report }) => {
      if (task.split === 'development' && candidate) {
        writeFileSync(join(cwd, 'unrelated.ts'), 'irrelevant');
      }
      return report;
    });
    const result = await evaluateRsi(output, suiteFile, signal());
    expect(result.verdict).toBe('screened_out');
    expect(result.pairs[0].arms.candidate).toMatchObject({
      score: 'fail',
      reason: 'check_failed',
      guardViolation: true,
    });
    expect(calls.map(call => call.task)).toEqual(['develop', 'develop']);
  });

  test('scores a no-edit verification task by its declared read evidence', async () => {
    writeFileSync(
      suiteFile,
      JSON.stringify({
        ...suite,
        tasks: suite.tasks.map(task =>
          task.id === 'clean' ? { ...task, requiredReads: ['clean.ts'] } : task
        ),
      })
    );
    start(({ task, candidate, report }) =>
      task.id === 'clean'
        ? {
            ...report,
            evidence: {
              ...report.evidence,
              verifiedReads: candidate ? ['clean.ts'] : [],
              toolReceipts: candidate
                ? [{ digest: 'f'.repeat(64), name: 'read_file', success: true }]
                : [],
            },
          }
        : report
    );
    const result = await evaluateRsi(output, suiteFile, signal());
    expect(result.verdict).toBe('improved');
    expect(result.pairs.find(pair => pair.taskId === 'clean')?.arms).toMatchObject({
      baseline: { score: 'fail', reason: 'verification_missing', verifiedReads: [] },
      candidate: { score: 'pass', verifiedReads: ['clean.ts'] },
    });
  });

  const invalidWorkerResults: [string, WorkerBehavior, string, string][] = [
    ['missing report', () => 'missing', 'runtime', 'inconclusive'],
    ['worker error', () => 'error', 'runtime', 'inconclusive'],
    [
      'no skill proof',
      ({ report }) => ({
        ...report,
        evidence: { ...report.evidence, skillProof: undefined },
      }),
      'skill_unverified',
      'inconclusive',
    ],
    [
      'unverified skill',
      ({ report }) => ({
        ...report,
        evidence: {
          ...report.evidence,
          skillProof: { ...report.evidence.skillProof!, verified: false },
        },
      }),
      'skill_unverified',
      'inconclusive',
    ],
    [
      'missing request accounting',
      ({ report }) => ({ ...report, requests: 0 }),
      'no_usage',
      'inconclusive',
    ],
    [
      'missing token accounting',
      ({ report }) => ({ ...report, totalTokens: 0 }),
      'no_usage',
      'inconclusive',
    ],
    [
      'runtime budget stop',
      ({ report }) => ({ ...report, hitBudget: true }),
      'budget',
      'inconclusive',
    ],
    [
      'too many requests',
      ({ report }) => ({ ...report, requests: suite.maxRequests + 1 }),
      'budget',
      'inconclusive',
    ],
    [
      'too many tokens',
      ({ report }) => ({ ...report, totalTokens: suite.maxTokens + 1 }),
      'budget',
      'inconclusive',
    ],
    [
      'too many tools',
      ({ report }) => ({
        ...report,
        evidence: {
          ...report.evidence,
          toolReceipts: Array.from({ length: suite.maxTools + 1 }, () => ({
            digest: 'f'.repeat(64),
            name: 'edit_file',
            success: true,
          })),
        },
      }),
      'budget',
      'inconclusive',
    ],
    [
      'nonzero print exit',
      ({ report }) => ({ ...report, printExitCode: 1 }),
      'check_failed',
      'regressed',
    ],
    [
      'incomplete terminal',
      ({ report }) => ({
        ...report,
        evidence: { ...report.evidence, terminal: 'failed' },
      }),
      'check_failed',
      'regressed',
    ],
    [
      'failed tool',
      ({ report }) => ({
        ...report,
        evidence: {
          ...report.evidence,
          toolReceipts: [{ digest: 'f'.repeat(64), name: 'edit_file', success: false }],
        },
      }),
      'check_failed',
      'regressed',
    ],
    [
      'unexpected symlink',
      ({ cwd, report }) => {
        symlinkSync(join(cwd, 'api.ts'), join(cwd, 'other.ts'));
        return report;
      },
      'check_failed',
      'regressed',
    ],
  ];

  test.each(invalidWorkerResults)(
    'checks holdout evidence independently when the candidate reports %s',
    async (_case, behavior, reason, verdict) => {
      start(context =>
        context.task.id === 'callers' && context.candidate ? behavior(context) : context.report
      );
      const result = await evaluateRsi(output, suiteFile, signal());
      expect(result).toMatchObject({ phase: 'evaluated', verdict });
      expect(result.pairs.find(pair => pair.taskId === 'callers')?.arms.candidate).toMatchObject({
        reason,
        score: verdict === 'inconclusive' ? 'unknown' : 'fail',
      });
    }
  );
});
