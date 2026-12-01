import { digestRuntimeValue } from '../runtime/protocol/canonical';
import { proposeRsiSkill, resolveRsiBase } from '../runtime/rsi/proposal';
import {
  buildRsiReceipt,
  readRsiJson,
  readRsiReceipt,
  writeRsiReceipt,
  type RsiProposalReceiptV1,
} from '../runtime/rsi/receipt';
import { collectRsiEvidence, parseRsiSelection } from '../runtime/rsi/trajectory';

const HELP = `Orion RSI proposal workflow

  orion rsi propose --input <selection.json> --out <run>
  orion rsi status --run <run> [--json]

Proposals stop at the evaluation boundary. A proposal does not modify project Skills.`;

function readFlags(args: readonly string[], names: readonly string[]): Map<string, string> {
  const flags = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index];
    const value = args[index + 1];
    if (!names.includes(key) || !value || value.startsWith('--') || flags.has(key)) {
      throw new Error(`Invalid RSI arguments. Expected ${names.join(' and ')}.`);
    }
    flags.set(key, value);
  }
  if (flags.size !== names.length) throw new Error(`Required RSI options ${names.join(', ')}.`);
  return flags;
}

function formatReceipt(receipt: RsiProposalReceiptV1): string {
  const lines = [
    `RSI ${receipt.phase.replace(/_/gu, ' ')}`,
    `Decision ${receipt.proposal.decision}`,
    `Selected turns ${receipt.evidence.length}`,
    `Evaluation ${receipt.evaluation}`,
    `Receipt ${receipt.digest}`,
  ];
  if ('reason' in receipt.proposal) lines.push(`Reason ${receipt.proposal.reason}`);
  if ('path' in receipt.proposal) lines.push(`Candidate ${receipt.proposal.path}`);
  return lines.join('\n');
}

export async function runRsiCommand(args: readonly string[]): Promise<void> {
  const [action, ...flags] = args;
  if (!action || action === '--help' || action === '-h') {
    process.stdout.write(`${HELP}\n`);
    return;
  }
  if (action === 'status') {
    const asJson = flags.includes('--json');
    const options = readFlags(
      flags.filter(flag => flag !== '--json'),
      ['--run']
    );
    const receipt = readRsiReceipt(options.get('--run')!);
    process.stdout.write(`${asJson ? JSON.stringify(receipt, null, 2) : formatReceipt(receipt)}\n`);
    return;
  }
  if (action !== 'propose') throw new Error('Unknown RSI subcommand. Use orion rsi --help.');
  const options = readFlags(flags, ['--input', '--out']);
  const selection = parseRsiSelection(readRsiJson(options.get('--input')!));
  const repository = resolveRsiBase(selection);
  const normalized = { ...selection, repository };
  const evidence = collectRsiEvidence(normalized);
  const proposal = await proposeRsiSkill(repository, selection.baseCommit, evidence);
  const receipt = buildRsiReceipt(digestRuntimeValue(normalized), evidence, proposal);
  writeRsiReceipt(options.get('--out')!, receipt);
  process.stdout.write(`${formatReceipt(receipt)}\n`);
}
