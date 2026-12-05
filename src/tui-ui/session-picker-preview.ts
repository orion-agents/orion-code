import { open } from 'fs/promises';
import { getProjectSessionMessagesPath } from '../product/paths';
import { peekSessionCheckpointStorageV1 } from '../runtime/legacy-thread-materializer';
import { loadThreadSessionIndexedPageV1 } from '../runtime/thread-session-index';
import { redactTraceText } from '../services/redaction';
import type { SessionMeta } from '../services/session-storage';
import { READ_REGULAR_FILE_FLAGS } from '../utils/bounded-file';
import { sanitizeTerminalText } from '../utils/terminal-text';

const MAX_INDEX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_LEGACY_TAIL_BYTES = 64 * 1024;
const MAX_INDEX_MESSAGES = 40;
const MAX_PREVIEW_MESSAGES = 4;
const MAX_PREVIEW_TEXT_BYTES = 480;

export interface SessionPickerPreviewMessage {
  readonly role: 'user' | 'assistant';
  readonly text: string;
}

/** Read a bounded preview without activating a session or repairing its derived index. */
export async function loadSessionPickerPreview(
  session: SessionMeta
): Promise<readonly SessionPickerPreviewMessage[]> {
  const { projectPath, id } = session;
  if (!id || /[/\\\0]/u.test(id)) return [];
  try {
    const binding = peekSessionCheckpointStorageV1(projectPath, id, MAX_INDEX_FILE_BYTES);
    if (binding.kind === 'thread') {
      const { checkpoint } = binding;
      if (!checkpoint) return [];
      const page = loadThreadSessionIndexedPageV1({
        rootDir: checkpoint.store.rootDir,
        threadId: checkpoint.store.threadId,
        head: checkpoint.head,
        pageSize: MAX_INDEX_MESSAGES,
        maxFileBytes: MAX_INDEX_FILE_BYTES,
      });
      return projectRecentMessages(page?.items ?? []);
    }
    if (session.threadReadModel) return [];

    const records = await readLegacyTail(getProjectSessionMessagesPath(projectPath, id));
    // The async read may overlap a cutover by another process. Its former
    // transcript is no longer the authority once the binding changes.
    return peekSessionCheckpointStorageV1(projectPath, id, MAX_INDEX_FILE_BYTES).kind === 'legacy'
      ? projectRecentMessages(records)
      : [];
  } catch {
    return [];
  }
}

async function readLegacyTail(path: string): Promise<readonly unknown[]> {
  const handle = await open(path, READ_REGULAR_FILE_FLAGS);
  try {
    const stats = await handle.stat();
    if (!stats.isFile() || !stats.size) return [];
    const buffer = Buffer.allocUnsafe(Math.min(stats.size, MAX_LEGACY_TAIL_BYTES));
    const start = stats.size - buffer.length;
    let read = 0;
    while (read < buffer.length) {
      const { bytesRead } = await handle.read(buffer, read, buffer.length - read, start + read);
      if (!bytesRead) break;
      read += bytesRead;
    }

    const tail = buffer.subarray(0, read);
    const firstNewline = start > 0 ? tail.indexOf(0x0a) : -1;
    if (start > 0 && firstNewline === -1) return [];
    return tail
      .subarray(firstNewline + 1)
      .toString('utf8')
      .split('\n')
      .filter(Boolean)
      .flatMap(line => {
        try {
          return [JSON.parse(line) as unknown];
        } catch {
          return [];
        }
      });
  } finally {
    await handle.close();
  }
}

function projectRecentMessages(records: readonly unknown[]): SessionPickerPreviewMessage[] {
  const recent: SessionPickerPreviewMessage[] = [];
  for (
    let index = records.length - 1;
    index >= 0 && recent.length < MAX_PREVIEW_MESSAGES;
    index--
  ) {
    const record = records[index];
    if (!record || typeof record !== 'object') continue;
    const { role, content, kind, tool_calls: toolCalls } = record as Record<string, unknown>;
    if ((role !== 'user' && role !== 'assistant') || typeof content !== 'string') continue;
    if (kind === 'reasoning' || (Array.isArray(toolCalls) && toolCalls.length > 0)) continue;
    const text = redactTraceText(sanitizeTerminalText(content)).replace(/\s+/gu, ' ').trim();
    if (!/[^\s\p{Default_Ignorable_Code_Point}]/u.test(text)) continue;
    recent.push({ role, text: clipPreviewText(text) });
  }
  return recent.reverse();
}

function clipPreviewText(text: string): string {
  if (Buffer.byteLength(text, 'utf8') <= MAX_PREVIEW_TEXT_BYTES) return text;
  const ellipsis = '…';
  const max = MAX_PREVIEW_TEXT_BYTES - Buffer.byteLength(ellipsis, 'utf8');
  let bytes = 0;
  let end = 0;
  for (const point of text) {
    bytes += Buffer.byteLength(point, 'utf8');
    if (bytes > max) break;
    end += point.length;
  }
  return text.slice(0, end) + ellipsis;
}
