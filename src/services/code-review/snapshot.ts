/**
 * v0.3.27 PR1 — the minimal shared Git snapshot reader for code review
 * (plan §4.2). One reader, two scopes:
 *
 *  - `worktree`: staged, unstaged and untracked changes are recorded as
 *    separate sources for the same path and are never merged into one
 *    composite diff.
 *  - `base`: the ref, HEAD and merge-base are resolved to immutable OIDs at
 *    admission; later ref movement cannot change the frozen input.
 *
 * Security posture (§4.2.7): git runs with argument arrays through the read
 * profile, never a shell; external diff drivers and textconv are disabled;
 * blobs are read by OID; untracked working files are read directly under the
 * same sensitive/binary/boundary policies as everything else. No optional
 * locks, no arbitrary subcommands exposed to the model.
 */
import { createHash } from 'crypto';
import { lstatSync, realpathSync, statSync } from 'fs';
import { readFile as readFilePromise } from 'fs/promises';
import { resolve, sep } from 'path';

import { isSensitiveFilePath } from '../redaction';
import { DEFAULT_REVIEW_BUDGETS, type ReviewBudgetsV1, type ReviewSelectorV1 } from './contract';

export interface ReviewSnapshotFileSideV1 {
  readonly source: 'staged' | 'unstaged' | 'untracked' | 'base' | 'head';
  readonly oid: string | null;
  readonly contentDigest: string;
  readonly byteSize: number;
  readonly truncated: boolean;
}

export interface ReviewSnapshotHunkV1 {
  readonly oldStart: number;
  readonly oldLines: number;
  readonly newStart: number;
  readonly newLines: number;
  readonly header: string;
}

type ReviewPatchSourceV1 = 'staged' | 'unstaged' | 'untracked' | 'base';

interface ReviewSnapshotPatchV1 {
  readonly source: ReviewPatchSourceV1;
  readonly text: string;
}

export interface ReviewSnapshotFileV1 {
  readonly fileKey: string;
  readonly path: string;
  readonly oldPath: string | null;
  readonly sensitive: boolean;
  readonly sides: readonly ReviewSnapshotFileSideV1[];
  readonly hunks: readonly ReviewSnapshotHunkV1[];
  readonly patches: readonly ReviewSnapshotPatchV1[];
}

export interface ReviewSnapshotSkipV1 {
  readonly path: string;
  readonly reason:
    | 'over_budget_files'
    | 'over_budget_bytes'
    | 'binary'
    | 'sensitive'
    | 'unreadable'
    | 'changed_during_review'
    | 'other';
  readonly detail?: string;
}

export interface CodeReviewSnapshotV1 {
  readonly schemaVersion: 1;
  readonly snapshotId: string;
  readonly kind: 'worktree' | 'base';
  readonly baseOid: string | null;
  readonly headOid: string | null;
  readonly requestedPaths: readonly string[];
  readonly files: readonly ReviewSnapshotFileV1[];
  readonly inputSnapshotDigest: string;
  readonly skipped: readonly ReviewSnapshotSkipV1[];
}

export class ReviewSnapshotError extends Error {
  constructor(
    message: string,
    readonly code:
      | 'not_a_repository'
      | 'ref_unresolved'
      | 'no_merge_base'
      | 'path_invalid'
      | 'worktree_changed'
  ) {
    super(message);
    this.name = 'ReviewSnapshotError';
  }
}

/** Runs a read-only git command with argument arrays. The caller injects this,
 *  so tests drive real temporary repositories without spawning beyond git. */
export type ReviewGitRunner = (args: readonly string[]) => Promise<string>;

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function assertSafePath(value: string): string {
  if (
    !value ||
    value.length > 1024 ||
    value.startsWith('/') ||
    value.includes('\0') ||
    value.split('/').includes('..')
  ) {
    throw new ReviewSnapshotError(`Unsafe review path: ${value}`, 'path_invalid');
  }
  return value;
}

interface NameStatusEntry {
  readonly status: string;
  readonly paths: string[];
}

/** Parses `git diff --name-status -z` records into status/path groups. */
function parseNameStatusZ(records: readonly string[]): NameStatusEntry[] {
  const parsed: NameStatusEntry[] = [];
  let index = 0;
  while (index < records.length) {
    const record = records[index];
    if (!record) {
      index += 1;
      continue;
    }
    const status = record.slice(0, 1);
    const paths: string[] = [];
    if (status === 'R' || status === 'C') {
      paths.push(records[index + 1] ?? '', records[index + 2] ?? '');
      index += 3;
    } else {
      paths.push(records[index + 1] ?? '');
      index += 2;
    }
    parsed.push({ status, paths });
  }
  return parsed;
}

function parseDiffHunks(diffText: string): ReviewSnapshotHunkV1[] {
  const hunks: ReviewSnapshotHunkV1[] = [];
  const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;
  for (const line of diffText.split('\n')) {
    const header = HUNK.exec(line);
    if (header) {
      hunks.push(
        Object.freeze({
          oldStart: Number(header[1]),
          oldLines: header[2] === undefined ? 1 : Number(header[2]),
          newStart: Number(header[3]),
          newLines: header[4] === undefined ? 1 : Number(header[4]),
          header: line,
        })
      );
    }
  }
  return hunks;
}

export interface ReviewSnapshotOptionsV1 {
  readonly root: string;
  readonly selector: ReviewSelectorV1;
  readonly budgets?: Partial<ReviewBudgetsV1>;
  readonly runGit: ReviewGitRunner;
  /** Reads one working-tree file relative to the root, or null when missing. */
  readonly readWorktreeFile?: (relativePath: string) => Promise<string | null>;
  readonly snapshotIdPrefix?: string;
}

function pathMatches(path: string, requestedPaths: readonly string[]): boolean {
  if (requestedPaths.length === 0) return true;
  return requestedPaths.some(filter => path === filter || path.startsWith(`${filter}/`));
}

interface ReviewFileChange {
  readonly source: ReviewPatchSourceV1;
  readonly revisionArgs: readonly string[];
  readonly status: string;
  readonly paths: readonly string[];
}

function diffArgs(revisionArgs: readonly string[]): string[] {
  return [
    '--literal-pathspecs',
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    '--no-color',
    '--find-renames',
    ...revisionArgs,
  ];
}

async function resolveIndexOid(runGit: ReviewGitRunner, path: string): Promise<string | null> {
  const entries = await runGit(['--literal-pathspecs', 'ls-files', '-s', '-z', '--', path]);
  const stageZero = entries.split('\0').find(entry => entry.split('\t', 1)[0].endsWith(' 0'));
  return stageZero?.split(' ')[1] ?? null;
}

async function blobSide(
  runGit: ReviewGitRunner,
  source: ReviewSnapshotFileSideV1['source'],
  oid: string
): Promise<ReviewSnapshotFileSideV1> {
  return Object.freeze({
    source,
    oid,
    contentDigest: oid,
    byteSize: Number((await runGit(['cat-file', '-s', oid])).trim()) || 0,
    truncated: false,
  });
}

function untrackedPatch(path: string, content: string): string {
  const oldPath = JSON.stringify(`a/${path}`);
  const newPath = JSON.stringify(`b/${path}`);
  const header = `diff --git ${oldPath} ${newPath}\nnew file (untracked)\n`;
  if (!content) return header;
  const trailingNewline = content.endsWith('\n');
  const lines = (trailingNewline ? content.slice(0, -1) : content).split('\n');
  const body = lines.map(line => `+${line}`).join('\n');
  const endMarker = trailingNewline ? '' : '\\ No newline at end of file\n';
  return `${header}--- /dev/null\n+++ ${newPath}\n@@ -0,0 +1,${lines.length} @@\n${body}\n${endMarker}`;
}

class ReviewWorktreeFileTooLarge extends Error {}

/** Resolves the selector to a frozen snapshot. Every OID and digest in the
 *  returned object was taken at admission time; callers persist the returned
 *  digest as the review's input identity. */
export async function captureReviewSnapshot(
  options: ReviewSnapshotOptionsV1
): Promise<CodeReviewSnapshotV1> {
  const budgets = { ...DEFAULT_REVIEW_BUDGETS, ...options.budgets };
  const { runGit } = options;
  const requestedPaths = (options.selector.paths ?? []).map(assertSafePath);
  const headOid = (await runGit(['rev-parse', '--verify', 'HEAD']).catch(() => '')).trim() || null;
  let baseOid: string | null = null;
  const changesByPath = new Map<string, ReviewFileChange[]>();
  const record = (change: ReviewFileChange): void => {
    const path = change.paths.at(-1);
    if (!path || !pathMatches(path, requestedPaths)) return;
    for (const value of change.paths) assertSafePath(value);
    const changes = changesByPath.get(path);
    if (changes) changes.push(change);
    else changesByPath.set(path, [change]);
  };
  const recordDiff = async (source: ReviewPatchSourceV1, revisionArgs: string[]): Promise<void> => {
    const raw = await runGit([...diffArgs(revisionArgs), '--name-status', '-z']);
    for (const change of parseNameStatusZ(raw.split('\0'))) {
      record({ ...change, source, revisionArgs });
    }
  };

  if (options.selector.kind === 'base') {
    const refOid = (
      await runGit([
        'rev-parse',
        '--verify',
        '--end-of-options',
        `${options.selector.ref}^{commit}`,
      ]).catch(() => '')
    ).trim();
    if (!refOid) {
      throw new ReviewSnapshotError(
        `Review base ref could not be resolved: ${options.selector.ref}`,
        'ref_unresolved'
      );
    }
    if (headOid) baseOid = (await runGit(['merge-base', refOid, headOid]).catch(() => '')).trim();
    if (!baseOid || !headOid) {
      throw new ReviewSnapshotError(
        `No merge base between ${options.selector.ref} and HEAD`,
        'no_merge_base'
      );
    }
    await recordDiff('base', [baseOid, headOid]);
  } else {
    await recordDiff('staged', headOid ? ['--cached', headOid] : ['--cached']);
    await recordDiff('unstaged', []);
    const untracked = await runGit(['ls-files', '--others', '--exclude-standard', '-z']);
    for (const path of untracked.split('\0').filter(Boolean)) {
      record({ source: 'untracked', revisionArgs: [], status: 'A', paths: [path] });
    }
  }

  const files: ReviewSnapshotFileV1[] = [];
  const skipped: ReviewSnapshotSkipV1[] = [];
  const readWorkingFile =
    options.readWorktreeFile ??
    (options.selector.kind === 'worktree'
      ? createContainedWorktreeReader(options.root, budgets.maxBodyBytes)
      : undefined);
  let diffBytes = 0;
  for (const [path, changes] of changesByPath) {
    if (changes.some(change => change.paths.some(isSensitiveFilePath))) {
      skipped.push({ path, reason: 'sensitive' });
      continue;
    }
    if (files.length >= budgets.maxFiles) {
      skipped.push({ path, reason: 'over_budget_files' });
      continue;
    }
    if (changes.some(change => change.status === 'U')) {
      skipped.push({ path, reason: 'unreadable', detail: 'unmerged file' });
      continue;
    }

    const oldPath = changes.find(change => change.paths.length > 1)?.paths[0] ?? null;
    const working = changes.filter(
      change => change.source === 'unstaged' || change.source === 'untracked'
    );
    const readWorking = working.length > 0 && readWorkingFile;
    try {
      const worktreeContent = readWorking ? await readWorking(path) : null;
      if (
        readWorking &&
        worktreeContent === null &&
        working.some(change => change.status !== 'D')
      ) {
        skipped.push({ path, reason: 'unreadable' });
        continue;
      }
      const indexOid =
        options.selector.kind === 'worktree' ? await resolveIndexOid(runGit, path) : null;
      const patches: ReviewSnapshotPatchV1[] = [];
      for (const change of changes) {
        const patch =
          change.source === 'untracked'
            ? untrackedPatch(path, worktreeContent ?? '')
            : await runGit([...diffArgs(change.revisionArgs), '--patch', '--', ...change.paths]);
        if (!patch) {
          throw new ReviewSnapshotError(
            `File changed while snapshotting: ${path}`,
            'worktree_changed'
          );
        }
        patches.push(Object.freeze({ source: change.source, text: patch }));
      }
      if (
        patches.some(
          patch =>
            patch.text.includes('\0') ||
            /^Binary files .* differ$|^GIT binary patch$/m.test(patch.text)
        )
      ) {
        skipped.push({ path, reason: 'binary' });
        continue;
      }
      const fileDiffBytes = patches.reduce(
        (bytes, patch) => bytes + Buffer.byteLength(patch.text),
        0
      );
      if (diffBytes + fileDiffBytes > budgets.maxDiffBytes) {
        skipped.push({ path, reason: 'over_budget_bytes' });
        continue;
      }

      const sides: ReviewSnapshotFileSideV1[] = [];
      if (options.selector.kind === 'base') {
        const targetSide = await runGit(['rev-parse', '--verify', `${headOid}:${path}`]).catch(
          () => ''
        );
        const baseSide = await runGit([
          'rev-parse',
          '--verify',
          `${baseOid}:${oldPath ?? path}`,
        ]).catch(() => '');
        if (targetSide.trim()) sides.push(await blobSide(runGit, 'head', targetSide.trim()));
        if (baseSide.trim()) sides.push(await blobSide(runGit, 'base', baseSide.trim()));
      } else {
        const workingChanged = readWorking && (await readWorking(path)) !== worktreeContent;
        if (workingChanged || indexOid !== (await resolveIndexOid(runGit, path))) {
          throw new ReviewSnapshotError(
            `Working file changed while snapshotting: ${path}`,
            'worktree_changed'
          );
        }
        if (indexOid) sides.push(await blobSide(runGit, 'staged', indexOid));
        if (readWorking) {
          const content = worktreeContent ?? '';
          sides.push(
            Object.freeze({
              source: working.some(change => change.source === 'untracked')
                ? 'untracked'
                : 'unstaged',
              oid: null,
              contentDigest: sha256(content),
              byteSize: Buffer.byteLength(content),
              truncated: false,
            })
          );
        }
      }
      diffBytes += fileDiffBytes;
      files.push(
        Object.freeze({
          fileKey: sha256(`${changes[0].status}:${oldPath ?? ''}:${path}`).slice(0, 16),
          path,
          oldPath,
          sensitive: false,
          sides: Object.freeze(sides),
          hunks: Object.freeze(patches.flatMap(patch => parseDiffHunks(patch.text))),
          patches: Object.freeze(patches),
        })
      );
    } catch (error) {
      if (!(error instanceof ReviewWorktreeFileTooLarge)) throw error;
      skipped.push({ path, reason: 'over_budget_bytes' });
    }
  }

  const manifest = {
    kind: options.selector.kind,
    baseOid,
    headOid,
    requestedPaths,
    files: files.map(file => ({
      fileKey: file.fileKey,
      path: file.path,
      oldPath: file.oldPath,
      sides: file.sides,
      patches: file.patches.map(patch => ({ source: patch.source, digest: sha256(patch.text) })),
    })),
    skipped,
  };
  const inputSnapshotDigest = sha256(JSON.stringify(manifest));
  return Object.freeze({
    schemaVersion: 1 as const,
    snapshotId: `${options.snapshotIdPrefix ?? 'rev'}-${inputSnapshotDigest.slice(0, 16)}`,
    kind: options.selector.kind,
    baseOid,
    headOid,
    requestedPaths: Object.freeze(requestedPaths),
    files: Object.freeze(files),
    inputSnapshotDigest,
    skipped: Object.freeze(skipped),
  });
}

/** Reads one working-tree file for review purposes, refusing to leave the
 *  repository root (same containment discipline as the v0.3.25 conflict
 *  reader). Returns null when the file is missing or unreadable. */
export function createContainedWorktreeReader(
  rootInput: string,
  maxBytes = DEFAULT_REVIEW_BUDGETS.maxBodyBytes
): (relativePath: string) => Promise<string | null> {
  const root = realpathSync(rootInput);
  return async (relativePath: string): Promise<string | null> => {
    try {
      const absolute = resolve(root, relativePath);
      const fileReal = realpathSync(absolute);
      if (fileReal !== root && !fileReal.startsWith(root + sep)) return null;
      if (lstatSync(absolute).isSymbolicLink()) return null;
      const stat = statSync(fileReal);
      if (!stat.isFile()) return null;
      if (stat.size > maxBytes) throw new ReviewWorktreeFileTooLarge();
      const content = await readFilePromise(fileReal);
      if (content.length > maxBytes) throw new ReviewWorktreeFileTooLarge();
      return content.toString('utf8');
    } catch (error) {
      if (error instanceof ReviewWorktreeFileTooLarge) throw error;
      return null;
    }
  };
}
