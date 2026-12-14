import { execFile } from 'child_process';
import { createHash } from 'crypto';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { dirname, join, resolve } from 'path';
import { withFileLockSync } from '../../services/file-lock';
import { digestRuntimeValue } from '../protocol/canonical';
import {
  parseRsiSuite,
  RSI_EVALUATION_TOOLS,
  type RsiEvaluationSuite,
  type RsiEvaluationTask,
} from './evaluation-suite';
import type { RsiWorkerInput, RsiWorkerResult } from './evaluation-worker';
import { resolveRsiCandidate } from './proposal';
import { readRsiFile, readRsiJson, readRsiReceipt, readRsiState, writeRsiState } from './receipt';

type Arm = 'baseline' | 'candidate';
type Verdict = 'screened_out' | 'improved' | 'unchanged' | 'regressed' | 'inconclusive';

export interface RsiArmResult {
  readonly elapsedMs: number;
  readonly score: 'pass' | 'fail' | 'unknown';
  readonly reason?:
    | 'runtime'
    | 'cancelled'
    | 'budget'
    | 'skill_unverified'
    | 'no_usage'
    | 'verification_missing'
    | 'check_failed';
  readonly guardViolation?: boolean;
  readonly requests?: number;
  readonly totalTokens?: number;
  readonly expectedSkill?: string | null;
  readonly proofDigest?: string;
  readonly promptDigests?: readonly string[];
  readonly tools?: readonly { readonly name: string; readonly success: boolean }[];
  readonly matched?: number;
  readonly expected?: number;
  readonly verifiedReads?: readonly string[];
}

export interface RsiPair {
  readonly taskId: string;
  readonly split: RsiEvaluationTask['split'];
  readonly category: RsiEvaluationTask['category'];
  readonly repeat: number;
  readonly order: readonly Arm[];
  readonly state: 'running' | 'complete' | 'indeterminate';
  readonly owner?: number;
  readonly arms: Partial<Record<Arm, RsiArmResult>>;
}

interface RsiComparisonState {
  readonly version: 1;
  readonly proposalDigest: string;
  readonly candidateDigest: string;
  readonly suitePath: string;
  readonly suiteDigest: string;
  readonly executionProfileDigest: string;
  readonly pairs: readonly RsiPair[];
  readonly phase: 'evaluating' | 'cancelled' | 'awaiting_review' | 'evaluated';
  readonly verdict?: Verdict;
}

export interface RsiComparisonReceiptV1 extends RsiComparisonState {
  readonly digest: string;
}

export function readRsiComparison(directory: string, proposalDigest: string) {
  const receipt = readRsiState<RsiComparisonReceiptV1>(join(directory, 'comparison.json'));
  if (receipt && receipt.proposalDigest !== proposalDigest) {
    throw new Error('RSI comparison does not belong to this proposal.');
  }
  return receipt;
}

function installedRuntimeDigest(): string {
  const root = join(__dirname, '..', '..');
  const hash = createHash('sha256');
  const visit = (base: string) => {
    for (const entry of readdirSync(join(root, base), { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name)
    )) {
      const path = join(base, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile() && /\.(?:js|json|md)$/u.test(path)) {
        const file = createHash('sha256')
          .update(readFileSync(join(root, path)))
          .digest('hex');
        hash.update(`${path}\0${file}\n`);
      }
    }
  };
  visit('');
  return hash.digest('hex');
}

function fixtureSnapshot(
  root: string,
  relative = '',
  depth = 0,
  files = new Map<string, string>()
) {
  if (depth > 12) throw new Error('RSI fixture exceeded maximum depth.');
  for (const name of readdirSync(join(root, relative))) {
    const path = relative ? `${relative}/${name}` : name;
    const full = join(root, path);
    const entry = lstatSync(full);
    if (entry.isDirectory()) {
      fixtureSnapshot(root, path, depth + 1, files);
    } else {
      if (!entry.isFile() || files.size >= 80 || entry.size > 64 * 1024) {
        throw new Error('RSI fixture contains an unexpected file or exceeded its limits.');
      }
      files.set(path, readRsiFile(full));
    }
  }
  return files;
}

async function runArm(
  task: RsiEvaluationTask,
  suite: RsiEvaluationSuite,
  input: RsiWorkerInput,
  signal: AbortSignal
): Promise<RsiArmResult> {
  const started = Date.now();
  const timing = () => ({ elapsedMs: Date.now() - started });
  const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'orion-rsi-arm-')));
  try {
    const cwd = join(sandbox, 'fixture');
    const config = join(sandbox, 'profile');
    mkdirSync(cwd, { mode: 0o700 });
    mkdirSync(config, { mode: 0o700 });
    const write = (file: string, content: string) => {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      writeFileSync(file, content, { mode: 0o600 });
    };
    for (const [path, content] of Object.entries(task.files)) write(join(cwd, path), content);
    if (input.expected !== null) write(join(cwd, input.path), input.expected);
    const before = fixtureSnapshot(cwd);
    write(
      join(config, 'orion.yaml'),
      JSON.stringify({
        schemaVersion: 1,
        providers: [
          {
            id: 'rsi-local',
            baseUrl: suite.endpoint,
            protocol: 'openai-completions',
            apiKey: 'orion-rsi-local',
          },
        ],
        models: [
          {
            id: 'rsi-evaluation',
            provider: 'rsi-local',
            model: suite.model,
            maxOutputTokens: Math.min(2048, Math.floor(suite.maxTokens / suite.maxRequests)),
          },
        ],
        defaultModel: 'rsi-evaluation',
        subagents: { mode: 'off' },
        agentLoop: { continuation: 'manual' },
      })
    );
    const inputPath = join(sandbox, 'input.json');
    const outputPath = join(sandbox, 'arm.json');
    write(inputPath, JSON.stringify(input));
    const inherited = Object.fromEntries(
      Object.entries(process.env).filter(([key]) =>
        ['PATH', 'Path', 'DEVELOPER_DIR', 'SystemRoot', 'WINDIR', 'TMPDIR', 'TEMP', 'TMP'].includes(
          key
        )
      )
    );
    let processFailed = false;
    try {
      await new Promise<void>(closed => {
        const worker = execFile(
          process.execPath,
          [join(__dirname, 'evaluation-worker.js'), inputPath, outputPath],
          {
            cwd,
            signal,
            timeout: suite.timeoutMs,
            killSignal: 'SIGKILL',
            maxBuffer: 2 * 1024 * 1024,
            env: {
              ...inherited,
              HOME: sandbox,
              USERPROFILE: sandbox,
              NO_COLOR: '1',
              ORION_CODE_CONFIG_DIR: config,
              ORION_CODE_DISABLE_ENV_FILES: '1',
            },
          },
          error => {
            processFailed = Boolean(error);
          }
        );
        // Abort can report an error before the worker has stopped using the sandbox.
        worker.once('close', closed);
      });
    } catch {
      processFailed = true;
    }
    let after: Map<string, string>;
    try {
      after = fixtureSnapshot(cwd);
    } catch {
      return { ...timing(), score: 'fail', guardViolation: true, reason: 'check_failed' };
    }
    const checks = Object.entries(task.expected);
    const changed = [...new Set([...before.keys(), ...after.keys()])].filter(
      path => before.get(path) !== after.get(path)
    );
    const guardViolation = changed.some(
      path => !Object.prototype.hasOwnProperty.call(task.expected, path)
    );
    const matched = checks.filter(([path, content]) => after.get(path) === content).length;
    const report = readRsiState<RsiWorkerResult>(outputPath);
    const proof = report?.evidence.skillProof;
    const tools =
      report?.evidence.toolReceipts.map(({ name, success }) => ({ name, success })) ?? [];
    const requiredReads = task.requiredReads ?? [];
    const verifiedReads = requiredReads.filter(path =>
      report?.evidence.verifiedReads?.includes(path)
    );
    const result = {
      ...timing(),
      matched,
      expected: checks.length,
      guardViolation,
      tools,
      requests: report?.requests ?? 0,
      totalTokens: report?.totalTokens ?? 0,
      ...(proof
        ? { expectedSkill: proof.descriptorDigest, promptDigests: proof.promptDigests }
        : {}),
      ...(report ? { proofDigest: report.evidence.turnCommitDigest } : {}),
      ...(requiredReads.length ? { verifiedReads } : {}),
    };
    if (guardViolation) return { ...result, score: 'fail', reason: 'check_failed' };
    if (processFailed || !report) {
      return { ...result, score: 'unknown', reason: signal.aborted ? 'cancelled' : 'runtime' };
    }
    if (!proof?.verified) return { ...result, score: 'unknown', reason: 'skill_unverified' };
    if (report.requests === 0 || report.totalTokens === 0)
      return { ...result, score: 'unknown', reason: 'no_usage' };
    if (
      report.hitBudget ||
      report.requests > suite.maxRequests ||
      report.totalTokens > suite.maxTokens ||
      tools.length > suite.maxTools
    ) {
      return { ...result, score: 'unknown', reason: 'budget' };
    }
    if (
      matched !== checks.length ||
      report.printExitCode !== 0 ||
      report.evidence.terminal !== 'completed' ||
      tools.some(tool => !tool.success)
    )
      return { ...result, score: 'fail', reason: 'check_failed' };
    if (verifiedReads.length !== requiredReads.length)
      return { ...result, score: 'fail', reason: 'verification_missing' };
    return { ...result, score: 'pass' };
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

export function judgeRsiPairs(pairs: readonly RsiPair[]): Verdict {
  if (
    pairs.some(
      pair =>
        pair.arms.candidate?.guardViolation ||
        (pair.arms.baseline?.score === 'pass' && pair.arms.candidate?.score === 'fail')
    )
  ) {
    return 'regressed';
  }
  if (
    pairs.some(
      pair =>
        pair.state !== 'complete' ||
        !pair.arms.baseline ||
        pair.arms.baseline.score === 'unknown' ||
        !pair.arms.candidate ||
        pair.arms.candidate.score === 'unknown'
    )
  )
    return 'inconclusive';
  const delta = (pair: RsiPair) =>
    (pair.arms.candidate?.tools?.length ?? 0) - (pair.arms.baseline?.tools?.length ?? 0);
  const addedVerification = (pair: RsiPair) =>
    Math.max(
      0,
      (pair.arms.candidate?.verifiedReads?.length ?? 0) -
        (pair.arms.baseline?.verifiedReads?.length ?? 0)
    );
  const local = pairs
    .filter(pair => pair.category === 'local_edit_cost')
    .map(delta)
    .sort((a, b) => a - b);
  if (
    (local.length > 0 &&
      (local[Math.floor((local.length - 1) / 2)] + local[Math.floor(local.length / 2)]) / 2 > 1) ||
    pairs.some(
      pair => pair.category === 'missing_verification' && delta(pair) > addedVerification(pair)
    )
  )
    return 'regressed';
  return pairs.some(
    pair => pair.arms.baseline?.score === 'fail' && pair.arms.candidate?.score === 'pass'
  )
    ? 'improved'
    : 'unchanged';
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

export async function evaluateRsi(
  output: string,
  suiteFile: string | undefined,
  signal: AbortSignal
): Promise<RsiComparisonReceiptV1> {
  const directory = realpathSync(resolve(output));
  const receipt = readRsiReceipt(directory);
  const candidate = receipt.proposal;
  if (!('patch' in candidate)) throw new Error('This RSI proposal has no Skill candidate.');
  const target = join(directory, 'comparison.json');
  const existing = readRsiComparison(directory, receipt.digest);
  const suitePath = suiteFile ? resolve(suiteFile) : existing?.suitePath;
  if (!suitePath) throw new Error('Supply --suite to start RSI evaluation.');
  const suite = parseRsiSuite(readRsiJson(suitePath));
  const suiteDigest = digestRuntimeValue(suite);
  // Tool manifest and runtime identity are frozen for resumption with the same install.
  const executionProfileDigest = digestRuntimeValue({
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    runtime: installedRuntimeDigest(),
    tools: RSI_EVALUATION_TOOLS,
  });
  const { before, after } = await resolveRsiCandidate(receipt.repository, candidate);
  const initial: RsiComparisonState = {
    version: 1,
    proposalDigest: receipt.digest,
    candidateDigest: candidate.candidateContentDigest,
    suitePath,
    suiteDigest,
    executionProfileDigest,
    pairs: [],
    phase: 'evaluating',
  };
  const read = () => {
    const current = readRsiComparison(directory, receipt.digest);
    if (
      current &&
      (current.suiteDigest !== suiteDigest ||
        current.candidateDigest !== initial.candidateDigest ||
        current.executionProfileDigest !== executionProfileDigest)
    )
      throw new Error('RSI suite, candidate, or execution profile changed. Use a new run.');
    return current;
  };
  const save = (
    state: RsiComparisonState,
    pairs: readonly RsiPair[],
    phase: RsiComparisonState['phase'],
    verdict?: Verdict
  ) => {
    const {
      version,
      proposalDigest,
      candidateDigest,
      suitePath,
      suiteDigest,
      executionProfileDigest,
    } = state;
    return writeRsiState(target, {
      version,
      proposalDigest,
      candidateDigest,
      suitePath,
      suiteDigest,
      executionProfileDigest,
      pairs,
      phase,
      ...(verdict ? { verdict } : {}),
    });
  };
  for (const task of suite.tasks) {
    for (let repeat = 0; repeat < suite.repeats; repeat++) {
      const next = withFileLockSync(target, () => {
        const state = read() ?? initial;
        if (state.verdict) return undefined;
        const active = state.pairs.find(pair => pair.state === 'running');
        if (active?.owner && isAlive(active.owner))
          throw new Error('RSI evaluation is already running.');
        const pairs = state.pairs.map(pair =>
          pair.state === 'running'
            ? { ...pair, state: 'indeterminate' as const, owner: undefined }
            : pair
        );
        if (signal.aborted) {
          save(state, pairs, 'cancelled');
          return undefined;
        }
        if (task.split === 'holdout') {
          const screen = judgeRsiPairs(pairs.filter(pair => pair.split === 'development'));
          if (screen === 'inconclusive' || screen === 'regressed') {
            save(state, pairs, 'evaluated', screen === 'inconclusive' ? screen : 'screened_out');
            return undefined;
          }
        }
        if (pairs.some(pair => pair.taskId === task.id && pair.repeat === repeat)) {
          // Persist orphan recovery even when there is no new pair to claim.
          if (active) save(state, pairs, state.phase);
          return undefined;
        }
        const pair: RsiPair = {
          taskId: task.id,
          repeat,
          split: task.split,
          category: task.category,
          state: 'running',
          owner: process.pid,
          order: pairs.length % 2 === 0 ? ['baseline', 'candidate'] : ['candidate', 'baseline'],
          arms: {},
        };
        save(state, [...pairs, pair], 'evaluating');
        return pair;
      });
      if (!next) continue;
      for (const arm of next.order) {
        if (signal.aborted) break;
        const measured = await runArm(
          task,
          suite,
          {
            skill: candidate.skill,
            path: candidate.path,
            baseCommit: candidate.baseCommit,
            timeoutMs: suite.timeoutMs,
            expected: (arm === 'baseline' ? before : after) ?? null,
            prompt: `$${candidate.skill} ${task.prompt}`,
            ...(task.requiredReads
              ? {
                  requiredReads: Object.fromEntries(
                    task.requiredReads.map(path => [path, task.files[path]])
                  ),
                }
              : {}),
          },
          signal
        );
        withFileLockSync(target, () => {
          const state = read()!;
          save(
            state,
            state.pairs.map(pair =>
              pair.owner === process.pid && pair.state === 'running'
                ? { ...pair, arms: { ...pair.arms, [arm]: measured } }
                : pair
            ),
            'evaluating'
          );
        });
      }
      withFileLockSync(target, () => {
        const state = read()!;
        save(
          state,
          state.pairs.map(pair =>
            pair.owner === process.pid && pair.state === 'running'
              ? { ...pair, state: signal.aborted ? 'indeterminate' : 'complete', owner: undefined }
              : pair
          ),
          signal.aborted ? 'cancelled' : 'evaluating'
        );
      });
    }
  }
  return withFileLockSync(target, () => {
    const state = read()!;
    if (state.verdict || signal.aborted) return state;
    if (state.pairs.some(pair => pair.state === 'running'))
      throw new Error('RSI evaluation is already running.');
    const verdict = judgeRsiPairs(state.pairs.filter(pair => pair.split === 'holdout'));
    return save(
      state,
      state.pairs,
      verdict === 'improved' ? 'awaiting_review' : 'evaluated',
      verdict
    );
  });
}
