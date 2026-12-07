import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  writeFileSync,
  type Stats,
} from 'node:fs';

import type { ToolContext, WorkspaceFileReview } from '../../framework/tool';
import { isSensitiveFilePath, redactTraceText } from '../../services/redaction';
import { isWithinWorkspace } from './common';

type Unavailable = Extract<WorkspaceFileReview, { unavailable: string }>;
type Snapshot = { text: string | null } | Unavailable;

const MAX_REVIEW_FILE_BYTES = 64 * 1024;

/** Review captures the same synchronous write used by the original tool. */
export function writeWorkspaceText(
  file: string,
  next: string,
  context: ToolContext,
  expectedBefore?: string
): void {
  const record = context.reviewWorkspaceWrite;
  if (!record) {
    writeFileSync(file, next, 'utf-8');
    return;
  }

  const before = snapshot(file, context.cwd, next);
  writeFileSync(file, next, 'utf-8');
  if ('unavailable' in before) {
    record(before);
    return;
  }
  if (expectedBefore !== undefined && before.text !== expectedBefore) {
    record({ unavailable: 'changed' });
    return;
  }
  const after = snapshot(file, context.cwd);
  if ('unavailable' in after) {
    record(after);
    return;
  }
  if (after.text !== next) {
    record({ unavailable: 'changed' });
    return;
  }
  if (before.text !== after.text) {
    record({ path: file, oldText: before.text, newText: after.text });
  }
}

function snapshot(file: string, cwd: string, pendingWrite?: string): Snapshot {
  if (isSensitiveFilePath(file)) return { unavailable: 'sensitive' };
  if (pendingWrite !== undefined) {
    if (Buffer.byteLength(pendingWrite) > MAX_REVIEW_FILE_BYTES)
      return { unavailable: 'too_large' };
    if (pendingWrite.includes('\0')) return { unavailable: 'not_text' };
    if (redactTraceText(pendingWrite) !== pendingWrite) return { unavailable: 'sensitive' };
  }

  let fd: number | undefined;
  try {
    let named: Stats;
    try {
      named = lstatSync(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { text: null };
      return { unavailable: 'changed' };
    }
    if (!named.isFile()) return { unavailable: 'not_text' };
    if (named.size > MAX_REVIEW_FILE_BYTES) return { unavailable: 'too_large' };
    const canonical = realpathSync(file);
    if (isSensitiveFilePath(canonical)) return { unavailable: 'sensitive' };
    if (canonical !== file || !isWithinWorkspace(canonical, cwd)) return { unavailable: 'changed' };

    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const opened = fstatSync(fd);
    if (!sameVersion(named, opened)) return { unavailable: 'changed' };
    const bytes = Buffer.alloc(opened.size + 1);
    const read = readSync(fd, bytes, 0, bytes.length, 0);
    if (
      opened.size !== read ||
      !sameVersion(opened, fstatSync(fd)) ||
      !sameVersion(opened, lstatSync(file)) ||
      realpathSync(file) !== canonical
    ) {
      return { unavailable: 'changed' };
    }
    const content = bytes.subarray(0, read);
    if (content.includes(0)) return { unavailable: 'not_text' };
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(content);
    } catch {
      return { unavailable: 'not_text' };
    }
    return redactTraceText(text) !== text ? { unavailable: 'sensitive' } : { text };
  } catch {
    return { unavailable: 'changed' };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function sameVersion(first: Stats, second: Stats): boolean {
  return (
    second.isFile() &&
    first.dev === second.dev &&
    first.ino === second.ino &&
    first.size === second.size &&
    first.mtimeMs === second.mtimeMs &&
    first.ctimeMs === second.ctimeMs
  );
}
