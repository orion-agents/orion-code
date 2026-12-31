/**
 * orion code - Tool Result Serializer
 *
 * Unified envelope for tool results. All tool outputs go through this
 * serializer so that the LLM-facing format is consistent and forward-compatible.
 */

import type { ToolResult } from '../framework/tool';
import { isToolExternalAssertion } from './external-assertion';

export const TOOL_RESULT_SCHEMA_VERSION = 1;

const PROCESS_STATUSES = [
  'running',
  'exited',
  'failed',
  'cancelled',
  'timed_out',
  'aborted',
] as const;

export interface ProcessToolMetadata {
  processId: string;
  processStatus: (typeof PROCESS_STATUSES)[number];
  outputTruncated: boolean;
  outputIncomplete?: true;
  exitCode?: number;
  signal?: string;
  inputQueued?: true;
}

/** Keep only bounded lifecycle fields when projecting a first-party process receipt. */
export function projectProcessMetadata(
  metadata?: Record<string, unknown>
): ProcessToolMetadata | undefined {
  if (!metadata) return undefined;
  const {
    processId,
    processStatus,
    outputTruncated,
    outputIncomplete,
    exitCode,
    signal,
    inputQueued,
  } = metadata;
  if (
    typeof processId !== 'string' ||
    !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/u.test(processId) ||
    !PROCESS_STATUSES.includes(processStatus as ProcessToolMetadata['processStatus'])
  )
    return undefined;
  return {
    processId,
    processStatus: processStatus as ProcessToolMetadata['processStatus'],
    outputTruncated: outputTruncated === true,
    ...(processStatus !== 'running' && outputIncomplete === true ? { outputIncomplete } : {}),
    ...(processStatus !== 'running' &&
    typeof exitCode === 'number' &&
    Number.isSafeInteger(exitCode)
      ? { exitCode }
      : {}),
    ...(processStatus !== 'running' &&
    typeof signal === 'string' &&
    /^SIG[A-Z0-9]{1,12}$/u.test(signal)
      ? { signal }
      : {}),
    ...(inputQueued === true ? { inputQueued } : {}),
  };
}

/**
 * Serialize a ToolResult to a JSON string with schema version.
 */
export function serializeToolResult(
  result: ToolResult,
  { metadataFirst = false }: { metadataFirst?: boolean } = {}
): string {
  return JSON.stringify({
    schemaVersion: TOOL_RESULT_SCHEMA_VERSION,
    success: result.success,
    ...(metadataFirst && { metadata: result.metadata }),
    output: result.output,
    error: result.error,
    summary: result.summary,
    outputBytes: result.outputBytes,
    artifactRef: result.artifactRef,
    externalAssertion: result.externalAssertion,
    ...(!metadataFirst && { metadata: result.metadata }),
  });
}

/**
 * Parse a tool result string into a ToolResult envelope.
 * Handles both serialized envelope (v1) and legacy raw JSON formats.
 * Non-JSON strings are wrapped as success with output.
 */
export function parseToolResultEnvelope(raw: string): ToolResult & { schemaVersion?: number } {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;

    // Recognize v1 envelope
    if (typeof parsed.success === 'boolean' && parsed.schemaVersion === 1) {
      return {
        schemaVersion: 1,
        success: parsed.success,
        output: typeof parsed.output === 'string' ? parsed.output : '',
        error: typeof parsed.error === 'string' ? parsed.error : undefined,
        summary: typeof parsed.summary === 'string' ? parsed.summary : undefined,
        outputBytes: typeof parsed.outputBytes === 'number' ? parsed.outputBytes : undefined,
        artifactRef:
          typeof parsed.artifactRef === 'object'
            ? (parsed.artifactRef as { id: string; outputBytes: number })
            : undefined,
        externalAssertion: isToolExternalAssertion(parsed.externalAssertion)
          ? parsed.externalAssertion
          : undefined,
        metadata:
          typeof parsed.metadata === 'object'
            ? (parsed.metadata as Record<string, unknown>)
            : undefined,
      };
    }

    // Legacy JSON (no schemaVersion) — treat as raw result with success=true
    return {
      success: parsed.success === true,
      output: typeof parsed.output === 'string' ? parsed.output : raw,
      error: typeof parsed.error === 'string' ? parsed.error : undefined,
      summary: typeof parsed.summary === 'string' ? parsed.summary : undefined,
      outputBytes:
        typeof parsed.outputBytes === 'number'
          ? parsed.outputBytes
          : Buffer.byteLength(raw, 'utf8'),
      artifactRef:
        typeof parsed.artifactRef === 'object'
          ? (parsed.artifactRef as { id: string; outputBytes: number })
          : undefined,
      externalAssertion: isToolExternalAssertion(parsed.externalAssertion)
        ? parsed.externalAssertion
        : undefined,
    };
  } catch {
    // Non-JSON output — wrap as success
    return {
      success: true,
      output: raw,
      outputBytes: Buffer.byteLength(raw, 'utf8'),
    };
  }
}
