import { digestRuntimeValue } from '../runtime/protocol/canonical';
import { evaluateRsi, readRsiComparison } from '../runtime/rsi/evaluation';
import { advanceRsi, readRsiLifecycle, summarizeRsiObservations } from '../runtime/rsi/lifecycle';
import { proposeRsiSkill, resolveRsiBase } from '../runtime/rsi/proposal';
import {
  buildRsiReceipt,
  readRsiJson,
  readRsiReceipt,
  writeRsiReceipt,
  type RsiProposalReceiptV1,
} from '../runtime/rsi/receipt';
import { collectRsiEvidence, parseRsiSelection } from '../runtime/rsi/trajectory';
import { triageRsiProject } from '../runtime/rsi/triage';

const HELP = `Orion RSI Skill optimization

  orion rsi triage [--repo <project-root>] [--limit <1–48>]
  orion rsi propose --input <selection.json> --out <run>
  orion rsi run --target skill --input <selection.json> --suite <suite.json> --out <run>
  orion rsi evaluate --run <run> --suite <suite.json>
  orion rsi resume --run <run>
  orion rsi status --run <run> [--json]
  orion rsi apply --run <run> --candidate <digest> --worktree <review-worktree>
  orion rsi accept --run <run> --commit <sha>
  orion rsi observe --run <run> --input <follow-up.json>
  orion rsi rollback --run <run> --worktree <review-worktree> [--commit <sha>]

Evaluation stops for manual review. Apply and rollback stage no Git changes.`;

function readFlags(
  args: readonly string[],
  names: readonly string[],
  optional: readonly string[] = []
): Map<string, string> {
  const flags = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index];
    const value = args[index + 1];
    if (
      (!names.includes(key) && !optional.includes(key)) ||
      !value ||
      value.startsWith('--') ||
      flags.has(key)
    ) {
      throw new Error(`Invalid RSI arguments. Expected ${names.join(' and ')}.`);
    }
    flags.set(key, value);
  }
  if (names.some(name => !flags.has(name)))
    throw new Error(`Required RSI options ${names.join(', ')}.`);
  return flags;
}

function formatReceipt(receipt: RsiProposalReceiptV1, phase: string, evaluation: string): string {
  const lines = [
    `RSI ${phase.replace(/_/gu, ' ')}`,
    `Decision ${receipt.proposal.decision}`,
    `Selected turns ${receipt.evidence.length}`,
    `Evaluation ${evaluation}`,
    `Proposal receipt ${receipt.digest}`,
  ];
  if ('reason' in receipt.proposal) lines.push(`Reason ${receipt.proposal.reason}`);
  if ('diagnosis' in receipt.proposal) lines.push(`Evidence ${receipt.proposal.diagnosis}`);
  if ('verification' in receipt.proposal) lines.push(`Verify ${receipt.proposal.verification}`);
  if ('path' in receipt.proposal) {
    lines.push(
      `Skill ${receipt.proposal.path}`,
      `Candidate ${receipt.proposal.candidateContentDigest}`
    );
  }
  return lines.join('\n');
}

function writeStatus(directory: string, asJson = false): void {
  const receipt = readRsiReceipt(directory);
  const comparison = readRsiComparison(directory, receipt.digest);
  const lifecycle = readRsiLifecycle(directory, receipt.digest, comparison?.digest);
  const phase = lifecycle?.phase ?? comparison?.phase ?? receipt.phase;
  const evaluation = comparison?.verdict ?? comparison?.phase ?? receipt.evaluation;
  const followUp =
    lifecycle && 'path' in receipt.proposal
      ? summarizeRsiObservations(lifecycle, receipt.proposal.category)
      : undefined;
  const summary = [
    formatReceipt(receipt, phase, evaluation),
    ...(comparison
      ? [
          `Paired evaluation ${comparison.pairs.filter(pair => pair.state === 'complete').length}/${comparison.pairs.length} recorded pairs`,
        ]
      : []),
    ...(lifecycle?.accepted ? [`Accepted commit ${lifecycle.accepted.commit}`] : []),
    ...(lifecycle?.rollback?.commit ? [`Rollback commit ${lifecycle.rollback.commit}`] : []),
    ...(followUp
      ? [
          `Follow-up recurrences ${followUp.recurrences}/${followUp.turns}, ${followUp.toolCalls} tool calls`,
        ]
      : []),
  ].join('\n');
  process.stdout.write(
    `${asJson ? JSON.stringify({ ...receipt, phase, evaluation, comparison, lifecycle, followUp }, null, 2) : summary}\n`
  );
}

async function runEvaluation(directory: string, suite?: string) {
  const abort = new AbortController();
  const cancel = () => abort.abort();
  process.once('SIGINT', cancel);
  process.once('SIGTERM', cancel);
  try {
    await evaluateRsi(directory, suite, abort.signal);
    writeStatus(directory);
    if (abort.signal.aborted) process.exitCode = 130;
  } finally {
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
  }
}

export async function runRsiCommand(args: readonly string[]): Promise<void> {
  const [action, ...flags] = args;
  if (!action || action === '--help' || action === '-h') {
    process.stdout.write(`${HELP}\n`);
    return;
  }
  if (action === 'triage') {
    const options = readFlags(flags, [], ['--repo', '--limit']);
    const report = triageRsiProject(options.get('--repo'), Number(options.get('--limit') ?? '16'));
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }
  if (action === 'status') {
    const asJson = flags.includes('--json');
    const options = readFlags(
      flags.filter(flag => flag !== '--json'),
      ['--run']
    );
    writeStatus(options.get('--run')!, asJson);
    return;
  }
  if (action === 'evaluate' || action === 'resume') {
    const options = readFlags(flags, action === 'evaluate' ? ['--run', '--suite'] : ['--run']);
    await runEvaluation(options.get('--run')!, options.get('--suite'));
    return;
  }
  if (action === 'apply' || action === 'accept' || action === 'observe' || action === 'rollback') {
    const required = {
      apply: ['--candidate', '--worktree'],
      accept: ['--commit'],
      observe: ['--input'],
      rollback: ['--worktree'],
    };
    const options = readFlags(
      flags,
      ['--run', ...required[action]],
      action === 'rollback' ? ['--commit'] : []
    );
    const directory = options.get('--run')!;
    switch (action) {
      case 'apply':
        await advanceRsi(directory, {
          action,
          candidate: options.get('--candidate')!,
          worktree: options.get('--worktree')!,
        });
        break;
      case 'accept':
        await advanceRsi(directory, { action, commit: options.get('--commit')! });
        break;
      case 'observe':
        await advanceRsi(directory, { action, input: options.get('--input')! });
        break;
      case 'rollback':
        await advanceRsi(directory, {
          action,
          worktree: options.get('--worktree')!,
          commit: options.get('--commit'),
        });
    }
    writeStatus(directory);
    return;
  }
  if (action !== 'propose' && action !== 'run')
    throw new Error('Unknown RSI subcommand. Use orion rsi --help.');
  const options = readFlags(
    flags,
    action === 'run' ? ['--target', '--input', '--suite', '--out'] : ['--input', '--out']
  );
  if (action === 'run' && options.get('--target') !== 'skill') {
    throw new Error('RSI supports the skill target.');
  }
  const selection = parseRsiSelection(readRsiJson(options.get('--input')!));
  const repository = resolveRsiBase(selection);
  const normalized = { ...selection, repository };
  const evidence = collectRsiEvidence(normalized);
  const proposal = await proposeRsiSkill(repository, selection.baseCommit, evidence);
  const receipt = buildRsiReceipt(repository, digestRuntimeValue(normalized), evidence, proposal);
  const directory = options.get('--out')!;
  writeRsiReceipt(directory, receipt);
  if (action === 'run' && 'patch' in proposal) {
    await runEvaluation(directory, options.get('--suite')!);
  } else {
    writeStatus(directory);
  }
}
