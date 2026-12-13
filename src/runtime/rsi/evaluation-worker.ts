import { launchPrintMode } from '../../print-ui/launch';
import { loadUsageLedger } from '../../services/usage-state';
import { createProductUiRuntime, createWorkspaceRuntimeKernelV1 } from '../product-bootstrap';
import { loadThreadCutoverIndexV1, openSessionStorageV1 } from '../legacy-thread-materializer';
import { RSI_EVALUATION_TOOLS } from './evaluation-suite';
import { readRsiJson, writeRsiState } from './receipt';
import { inspectRsiSkill } from './skill-state';
import { collectRsiEvidence } from './trajectory';
import { parseTurnCommitV1 } from '../turn-commit';
import type { RsiTurnEvidenceV1 } from './contracts';

export interface RsiWorkerInput {
  readonly path: string;
  readonly skill: string;
  readonly expected: string | null;
  readonly prompt: string;
  readonly baseCommit: string;
  readonly timeoutMs: number;
  readonly requiredReads?: Readonly<Record<string, string>>;
}

export interface RsiWorkerResult {
  readonly version: 1;
  readonly evidence: RsiTurnEvidenceV1;
  readonly requests: number;
  readonly totalTokens: number;
  readonly printExitCode: number;
  readonly hitBudget: boolean;
  readonly digest: string;
}

async function main(): Promise<void> {
  const [input, output] = process.argv.slice(2);
  const request = readRsiJson(input) as RsiWorkerInput;
  setTimeout(() => process.exit(124), request.timeoutMs).unref();
  const cwd = process.cwd();
  const expected = await inspectRsiSkill(cwd, request, request.expected ?? undefined);
  const kernel = createWorkspaceRuntimeKernelV1({ cwd, toolNames: RSI_EVALUATION_TOOLS });
  let printExitCode: number;
  try {
    const runtime = await createProductUiRuntime({ cwd, workspaceRuntimeKernel: kernel });
    printExitCode = await launchPrintMode(runtime, request.prompt, { outputFormat: 'json' });
  } finally {
    kernel.releaseOwner();
  }
  const sessions = Object.keys(loadThreadCutoverIndexV1(cwd).sessions);
  if (sessions.length !== 1) throw new Error('RSI needs exactly one isolated Session.');
  const [sessionId] = sessions;
  const opened = openSessionStorageV1(cwd, sessionId);
  if (!('store' in opened)) throw new Error('RSI evaluation Session did not persist a Thread.');
  const turns = Object.values(opened.store.loadProjection().turns);
  if (turns.length !== 1) throw new Error('RSI needs exactly one isolated turn.');
  const [turn] = turns;
  if (!turn.commit) throw new Error('RSI evaluation turn did not commit.');
  const commit = parseTurnCommitV1(turn.commit.receipt);
  const hitBudget =
    commit.outcome !== undefined &&
    (JSON.parse(commit.outcome) as { finishReason?: string }).finishReason === 'budget_exceeded';
  const [evidence] = collectRsiEvidence(
    {
      version: 1,
      repository: cwd,
      baseCommit: request.baseCommit,
      turns: [
        { sessionId, turnId: turn.turnId, category: 'missing_verification', result: 'accepted' },
      ],
    },
    expected,
    request.requiredReads
  );
  const usage = loadUsageLedger();
  writeRsiState(output, {
    version: 1,
    evidence,
    requests: Math.max(usage.length, commit.capabilityReceiptDigests.length),
    totalTokens: usage.reduce((total, entry) => total + entry.totalTokens, 0),
    printExitCode,
    hitBudget,
  });
}

if (require.main === module) {
  void main().then(
    () => process.exit(0),
    () => process.exit(1)
  );
}
