/**
 * v0.2.23 — Tool Detail Repository.
 *
 * Read-only interface for accessing tool output details from durable sources
 * (artifacts, session traces). Supports paginated reads with byte-offset
 * limits. Never loads full multi-MB artifacts into memory at once.
 */

import { closeSync, constants, fstatSync, openSync, readSync } from 'fs';
import {
  channelFromArtifactToolName,
  listArtifacts,
  type ToolOutputChannel,
  TOOL_ARTIFACT_WEB_SAFE_SUFFIX,
} from '../core/tool-artifacts';
import { getProjectArtifactsDir } from '../services/config-dir';
import { join } from 'path';

// ============================================================================
// Types
// ============================================================================

export interface ToolDetailSummary {
  callId: string;
  sequence: number;
  turnId?: string;
  toolName: string;
  state: 'success' | 'error' | 'skipped';
  outputBytes: number;
  artifactId?: string;
  hasArtifact: boolean;
  /** Captured stream when the artifact is per-channel shell evidence. */
  channel?: ToolOutputChannel;
}

export interface ToolDetailPage {
  content: string;
  offsetBytes: number;
  nextOffsetBytes?: number;
  totalBytes: number;
  redacted: boolean;
}

export interface ToolDetailRepository {
  list(projectPath: string): Promise<ToolDetailSummary[]>;
  read(
    ref: ToolDetailRef,
    options: { offsetBytes: number; limitBytes: number },
    projectPath: string
  ): Promise<ToolDetailPage>;
}

export interface ToolDetailRef {
  callId: string;
  sequence: number;
  artifactId?: string;
  outputBytes: number;
  sourceExitCode?: number;
}

export interface ShellOutputArtifactRef {
  channel: ToolOutputChannel;
  id: string;
  retainedBytes: number;
  originalBytes: number;
}

/** Project the bounded, retained streams from a validated tool result. */
export function shellOutputArtifactRefs(
  metadata?: Record<string, unknown>
): ShellOutputArtifactRef[] {
  const evidence = metadata?.outputEvidence;
  if (!evidence || typeof evidence !== 'object') return [];
  const refs: ShellOutputArtifactRef[] = [];
  for (const channel of ['stdout', 'stderr'] as const) {
    const value = (evidence as Record<string, unknown>)[channel];
    if (!value || typeof value !== 'object') continue;
    const { artifactId, retainedBytes, originalBytes } = value as Record<string, unknown>;
    if (
      typeof artifactId === 'string' &&
      typeof retainedBytes === 'number' &&
      typeof originalBytes === 'number' &&
      Number.isSafeInteger(retainedBytes) &&
      Number.isSafeInteger(originalBytes) &&
      retainedBytes > 0 &&
      originalBytes >= retainedBytes
    ) {
      refs.push({ channel, id: artifactId, retainedBytes, originalBytes });
    }
  }
  return refs;
}

// ============================================================================
// Implementation
// ============================================================================

const MAX_PAGE_BYTES = 1024 * 1024; // 1 MB max per page
const DEFAULT_LIMIT_BYTES = 64 * 1024; // 64 KB default page

export class FileToolDetailRepository implements ToolDetailRepository {
  async list(projectPath: string): Promise<ToolDetailSummary[]> {
    try {
      const artifacts = listArtifacts(projectPath);
      return artifacts.map(a => ({
        callId: artifactIdToCallId(a.id),
        sequence: 0, // sequence not stored in artifact metadata currently
        toolName: a.toolName,
        state: 'success' as const,
        outputBytes: a.outputBytes,
        artifactId: a.id,
        hasArtifact: true,
        ...(channelFromArtifactToolName(a.toolName)
          ? { channel: channelFromArtifactToolName(a.toolName) }
          : {}),
      }));
    } catch {
      return [];
    }
  }

  async read(
    ref: ToolDetailRef,
    options: { offsetBytes: number; limitBytes: number },
    projectPath: string
  ): Promise<ToolDetailPage> {
    const limitBytes = Math.min(options.limitBytes || DEFAULT_LIMIT_BYTES, MAX_PAGE_BYTES);
    const offsetBytes = Math.max(0, options.offsetBytes || 0);

    // Try reading from artifact file on disk.
    if (ref.artifactId) {
      // v0.2.23: reject path traversal in artifact IDs.
      if (
        ref.artifactId.includes('..') ||
        ref.artifactId.includes('/') ||
        ref.artifactId.includes('\\')
      ) {
        return { content: 'detail unavailable', offsetBytes: 0, totalBytes: 0, redacted: false };
      }
      try {
        const artifactDir = getProjectArtifactsDir(projectPath);
        const filePath = join(artifactDir, `${ref.artifactId}.txt${TOOL_ARTIFACT_WEB_SAFE_SUFFIX}`);
        const fd = openSync(
          filePath,
          constants.O_RDONLY | (typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0)
        );
        try {
          const opened = fstatSync(fd);
          if (!opened.isFile()) {
            return {
              content: 'detail unavailable',
              offsetBytes: 0,
              totalBytes: 0,
              redacted: false,
            };
          }
          const totalBytes = opened.size;
          if (offsetBytes >= totalBytes) {
            return { content: '', offsetBytes, totalBytes, redacted: false };
          }
          const requestedBytes = Math.min(limitBytes + 6, totalBytes - offsetBytes);
          const buffer = Buffer.allocUnsafe(requestedBytes);
          const bytesRead = readSync(fd, buffer, 0, requestedBytes, offsetBytes);
          // Explicit offsets may start in the middle of a multi-byte character.
          let start = 0;
          while (start < bytesRead && (buffer[start] & 0xc0) === 0x80) start++;
          const targetBytes = Math.min(limitBytes, bytesRead - start);
          const safeBytes = utf8SafePrefixLength(buffer.subarray(start, start + targetBytes));
          const consumedBytes =
            safeBytes > 0
              ? safeBytes
              : Math.min(bytesRead - start, utf8SequenceLength(buffer[start]));
          const content = buffer.subarray(start, start + consumedBytes).toString('utf8');
          const nextOffset = offsetBytes + start + consumedBytes;
          return {
            content,
            offsetBytes: offsetBytes + start,
            nextOffsetBytes: nextOffset < totalBytes ? nextOffset : undefined,
            totalBytes,
            redacted: true,
          };
        } finally {
          closeSync(fd);
        }
      } catch {
        // Fall through to unavailable.
      }
    }

    return {
      content: 'detail unavailable',
      offsetBytes: 0,
      totalBytes: 0,
      redacted: false,
    };
  }
}

function artifactIdToCallId(id: string): string {
  // artifact IDs look like "toolName-seq-random" — use as callId fallback.
  return id;
}

function utf8SafePrefixLength(buffer: Buffer): number {
  if (buffer.length === 0) return 0;
  let lead = buffer.length - 1;
  while (lead >= 0 && (buffer[lead] & 0xc0) === 0x80) lead -= 1;
  if (lead < 0) return 0;
  const first = buffer[lead];
  const expected =
    (first & 0x80) === 0
      ? 1
      : (first & 0xe0) === 0xc0
        ? 2
        : (first & 0xf0) === 0xe0
          ? 3
          : (first & 0xf8) === 0xf0
            ? 4
            : 1;
  return buffer.length - lead < expected ? lead : buffer.length;
}

function utf8SequenceLength(first: number): number {
  if ((first & 0x80) === 0) return 1;
  if ((first & 0xe0) === 0xc0) return 2;
  if ((first & 0xf0) === 0xe0) return 3;
  if ((first & 0xf8) === 0xf0) return 4;
  return 1;
}
