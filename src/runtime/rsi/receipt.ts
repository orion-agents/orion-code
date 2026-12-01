import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync } from 'fs';
import { join, resolve } from 'path';
import { atomicWriteFileSync } from '../../services/atomic-write';
import { withFileLockSync } from '../../services/file-lock';
import { canonicalRuntimeJson, digestRuntimeValue } from '../protocol/canonical';
import type { RsiTurnEvidenceV1 } from './contracts';
import type { RsiProposalV1 } from './proposal';

const RECEIPT_NAME = 'proposal.json';
const PATCH_NAME = 'proposal.patch';
const MAX_RSI_DOCUMENT_BYTES = 512 * 1024;

export interface RsiProposalReceiptV1 {
  readonly version: 1;
  readonly repository: string;
  readonly inputDigest: string;
  readonly phase: 'awaiting_evaluation' | 'skipped' | 'tool_proposal' | 'harness_proposal';
  readonly evaluation: 'not_run';
  readonly evidence: readonly RsiTurnEvidenceV1[];
  readonly proposal: RsiProposalV1;
  readonly digest: string;
}

export function readRsiFile(path: string): string {
  const descriptor = openSync(
    path,
    constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW
  );
  try {
    const file = fstatSync(descriptor);
    if (!file.isFile() || file.size > MAX_RSI_DOCUMENT_BYTES) {
      throw new Error('Expected a small regular RSI file.');
    }
    const buffer = Buffer.alloc(MAX_RSI_DOCUMENT_BYTES + 1);
    let bytes = 0;
    while (bytes < buffer.length) {
      const read = readSync(descriptor, buffer, bytes, buffer.length - bytes, null);
      if (read === 0) break;
      bytes += read;
    }
    if (bytes > MAX_RSI_DOCUMENT_BYTES) throw new Error('RSI file exceeds the size limit.');
    return buffer.toString('utf8', 0, bytes);
  } finally {
    closeSync(descriptor);
  }
}

export function readRsiJson(path: string): unknown {
  return JSON.parse(readRsiFile(path));
}

export function buildRsiReceipt(
  repository: string,
  inputDigest: string,
  evidence: readonly RsiTurnEvidenceV1[],
  proposal: RsiProposalV1
): RsiProposalReceiptV1 {
  const body = {
    version: 1 as const,
    repository,
    inputDigest,
    phase:
      proposal.decision === 'skip'
        ? ('skipped' as const)
        : proposal.decision === 'tool_proposal' || proposal.decision === 'harness_proposal'
          ? proposal.decision
          : ('awaiting_evaluation' as const),
    evaluation: 'not_run' as const,
    evidence,
    proposal,
  };
  return { ...body, digest: digestRuntimeValue(body) };
}

export function readRsiReceipt(output: string): RsiProposalReceiptV1 {
  const directory = resolve(output);
  const parsed = readRsiJson(join(directory, RECEIPT_NAME)) as RsiProposalReceiptV1 | null;
  if (
    !parsed ||
    parsed.version !== 1 ||
    typeof parsed.repository !== 'string' ||
    !parsed.proposal ||
    !Array.isArray(parsed.evidence)
  ) {
    throw new Error('Invalid RSI proposal receipt.');
  }
  const { digest, ...body } = parsed;
  if (digestRuntimeValue(body) !== digest) throw new Error('RSI proposal receipt digest mismatch.');
  if (
    'patch' in parsed.proposal &&
    readRsiFile(join(directory, PATCH_NAME)) !== parsed.proposal.patch
  ) {
    throw new Error('RSI proposal patch differs from its receipt.');
  }
  return parsed;
}

export function readIfPresent(path: string): string | undefined {
  try {
    return readRsiFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

export function readRsiState<T extends { version: 1; digest: string }>(
  path: string
): T | undefined {
  const content = readIfPresent(path);
  if (content === undefined) return undefined;
  const saved = JSON.parse(content) as T | null;
  if (saved?.version !== 1) throw new Error('Invalid RSI run state.');
  const { digest, ...body } = saved;
  if (digestRuntimeValue(body) !== digest) throw new Error('RSI run state digest mismatch.');
  return saved;
}

export function writeRsiState<T extends { version: 1 }>(
  path: string,
  body: T
): T & { digest: string } {
  const entry = { ...body, digest: digestRuntimeValue(body) };
  const content = `${canonicalRuntimeJson(entry)}\n`;
  if (Buffer.byteLength(content) > MAX_RSI_DOCUMENT_BYTES) {
    throw new Error('RSI run state exceeds the size limit.');
  }
  atomicWriteFileSync(path, content, { mode: 0o600, fsync: true });
  return entry;
}

export function writeRsiReceipt(output: string, receipt: RsiProposalReceiptV1): void {
  const directory = resolve(output);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!lstatSync(directory).isDirectory())
    throw new Error('RSI output must be a regular directory.');
  const receiptPath = join(directory, RECEIPT_NAME);
  const patchPath = join(directory, PATCH_NAME);
  const contents = `${canonicalRuntimeJson(receipt)}\n`;
  if (Buffer.byteLength(contents) > MAX_RSI_DOCUMENT_BYTES)
    throw new Error('RSI receipt exceeds the size limit.');
  withFileLockSync(receiptPath, () => {
    const current = readIfPresent(receiptPath);
    const oldPatch = readIfPresent(patchPath);
    const patch = 'patch' in receipt.proposal ? receipt.proposal.patch : undefined;
    if (
      (current !== undefined && current !== contents) ||
      (oldPatch !== undefined && oldPatch !== patch)
    ) {
      throw new Error(
        'RSI output already contains a different proposal. Choose another run directory.'
      );
    }
    if (patch !== undefined && oldPatch === undefined) {
      if (current !== undefined) throw new Error('The saved RSI proposal patch is missing.');
      atomicWriteFileSync(patchPath, patch, { mode: 0o600, fsync: true });
    }
    if (current === undefined)
      atomicWriteFileSync(receiptPath, contents, { mode: 0o600, fsync: true });
  });
}
