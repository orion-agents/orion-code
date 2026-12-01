import { existsSync, readFileSync } from 'fs';
import { atomicWriteFileSync } from '../services/atomic-write';
import { withFileLockSync } from '../services/file-lock';
import { getProjectSessionFollowupQueuePath, getProjectSessionMetaPath } from '../product/paths';
import type { SessionMeta } from '../services/session-storage';
import { isRuntimeId } from './protocol/runtime-protocol-v1';
import type { FollowupQueueItem } from './ui-events';

export const FOLLOWUP_QUEUE_LIMIT = 16;
export const FOLLOWUP_INPUT_BYTES = 256 * 1024;

export interface QueuedFollowupItem extends FollowupQueueItem {
  readonly resolvedText: string;
  readonly contextSuffix: string;
}

type QueueSession = Pick<SessionMeta, 'id' | 'projectPath'>;

export interface FollowupQueueStore {
  load(session: QueueSession): QueuedFollowupItem[];
  replace(
    session: QueueSession,
    previous: readonly QueuedFollowupItem[],
    next: readonly QueuedFollowupItem[]
  ): void;
}

function queuePath(session: QueueSession): string {
  if (!isRuntimeId(session.id)) throw new Error('Invalid session ID for follow-up queue.');
  return getProjectSessionFollowupQueuePath(session.projectPath, session.id);
}

function readQueue(path: string): QueuedFollowupItem[] {
  let contents: string;
  try {
    contents = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }

  let document: { version?: unknown; items?: unknown } | null;
  try {
    document = JSON.parse(contents) as typeof document;
  } catch {
    throw new Error('Invalid saved follow-up queue.');
  }
  if (
    document?.version !== 1 ||
    !Array.isArray(document.items) ||
    document.items.length > FOLLOWUP_QUEUE_LIMIT ||
    !document.items.every(validItem) ||
    new Set(document.items.map(item => item.id)).size !== document.items.length
  ) {
    throw new Error('Invalid saved follow-up queue.');
  }
  return document.items;
}

function validItem(value: unknown): value is QueuedFollowupItem {
  if (!value || typeof value !== 'object') return false;
  const item = value as Partial<QueuedFollowupItem>;
  return (
    isRuntimeId(item.id) &&
    typeof item.text === 'string' &&
    Boolean(item.text.trim()) &&
    typeof item.resolvedText === 'string' &&
    Boolean(item.resolvedText.trim()) &&
    typeof item.contextSuffix === 'string' &&
    Number.isSafeInteger(item.queuedAt) &&
    Number.isSafeInteger(item.revision)
  );
}

export const sessionFollowupQueueStore: FollowupQueueStore = {
  load: session => readQueue(queuePath(session)),
  replace: (session, previous, next) => {
    const path = queuePath(session);
    // Share the Session metadata lock with deleteSession, so a stale controller
    // cannot recreate a queue after that Session has been removed.
    const metaPath = getProjectSessionMetaPath(session.projectPath, session.id);
    withFileLockSync(metaPath, () => {
      if (!existsSync(metaPath)) throw new Error('The queued follow-up session no longer exists.');
      if (JSON.stringify(readQueue(path)) !== JSON.stringify(previous)) {
        throw new Error('Saved follow-up queue changed in another process. Reopen the session.');
      }
      atomicWriteFileSync(path, JSON.stringify({ version: 1, items: next }), {
        mode: 0o600,
        fsync: true,
      });
    });
  },
};
