import type { ToolOutcome, TranscriptAppendEntry } from './ui-events';
import { isSensitiveFilePath, redactTraceText } from '../services/redaction';
import { sanitizeTerminalText } from '../tui-core/style';

const SENSITIVE_COMMAND_ARGUMENT =
  /(?:^|\s)--(?:password|passphrase|token|api[-_]?key|secret|authorization|cookie|credentials?)(?:[=\s]|$)/iu;
export const MAX_TOOL_TRANSCRIPT_OUTPUT_BYTES = 64 * 1024;
const TRANSCRIPT_OMISSION = '\n… tool output omitted …\n';

export const TOOL_OUTCOME_LABELS = {
  rejected: 'Rejected',
  blocked: 'Blocked',
  cancelled: 'Cancelled',
  unknown: 'Outcome unknown',
  timed_out: 'Timed out',
} as const satisfies Readonly<Record<ToolOutcome, string>>;

/** Bounded display text only. Credential-bearing invocations retain the tool name. */
export function toolCommandForDisplay(command: unknown): string | undefined {
  if (typeof command !== 'string') return undefined;
  const clean = sanitizeTerminalText(command).replace(/\n/gu, ' ⏎ ').trim();
  if (
    !clean ||
    SENSITIVE_COMMAND_ARGUMENT.test(clean) ||
    redactTraceText(clean) !== clean ||
    clean.split(/[\s"'<>|;]+/u).some(isSensitiveFilePath)
  ) {
    return undefined;
  }
  return clipDisplayText(clean, 160);
}

/** Read the optional display label in a durable intent; older records have none. */
export function toolCommandFromIntent(intent: string | undefined): string | undefined {
  if (!intent) return undefined;
  try {
    const record = JSON.parse(intent) as { toolName?: unknown; displayCommand?: unknown } | null;
    return record?.toolName === 'exec_command'
      ? toolCommandForDisplay(record.displayCommand)
      : undefined;
  } catch {
    return undefined;
  }
}

export function isToolTranscriptItem(kind: string): boolean {
  return kind === 'command' || kind === 'file_change' || kind === 'mcp';
}

/** A compact chat row with a separate, bounded source for expanded history. */
export function toolTranscriptEntry(input: {
  callId: string;
  turnId?: string;
  sequence: number;
  name: string;
  success: boolean;
  outcome?: ToolOutcome;
  command?: string;
  output?: string;
  historyOutput?: string;
  artifactRef?: { id: string; outputBytes: number };
  shellOutput?: readonly import('./tool-detail-repository').ShellOutputArtifactRef[];
}): TranscriptAppendEntry {
  const name = /^[A-Za-z0-9_.:/-]{1,120}$/u.test(input.name) ? input.name : 'tool';
  const command = toolCommandForDisplay(input.command);
  const displayOutput = input.command === undefined || command !== undefined;
  const compactOutput =
    displayOutput && (command || !input.success) && input.output
      ? sanitizeToolOutput(input.output)
      : '';
  const history = displayOutput ? (input.historyOutput ?? input.output) : undefined;
  const transcriptOutput = history
    ? boundToolTranscriptOutput(
        command && history === input.output ? compactOutput : sanitizeToolOutput(history)
      )
    : undefined;
  // Prefer the final lines, where test runners usually print their verdict.
  const body = compactOutput
    .split('\n')
    .filter(line => line.trim())
    .slice(-2)
    .map(line => clipDisplayText(line, 120))
    .join('\n');
  return {
    role: 'tool',
    title: name,
    content: `${input.outcome ? TOOL_OUTCOME_LABELS[input.outcome] : input.success ? 'Completed' : 'Failed'} ${name}`,
    toolActivity: {
      name,
      state: input.success ? 'success' : 'error',
      ...(input.outcome ? { outcome: input.outcome } : {}),
      detail: '',
      ...(command ? { command } : {}),
      body,
      ...(transcriptOutput ? { transcriptOutput } : {}),
      ...(displayOutput && input.artifactRef ? { artifactRef: { ...input.artifactRef } } : {}),
      ...(displayOutput && input.shellOutput?.length ? { shellOutput: input.shellOutput } : {}),
      callId: input.callId,
      ...(input.turnId ? { turnId: input.turnId } : {}),
      seq: input.sequence,
    },
  };
}

function sanitizeToolOutput(text: string): string {
  return redactTraceText(sanitizeTerminalText(text));
}

function boundToolTranscriptOutput(text: string): string {
  if (Buffer.byteLength(text, 'utf8') <= MAX_TOOL_TRANSCRIPT_OUTPUT_BYTES) return text;
  const output = Buffer.from(text, 'utf8');
  const bodyBudget = MAX_TOOL_TRANSCRIPT_OUTPUT_BYTES - Buffer.byteLength(TRANSCRIPT_OMISSION);
  let headEnd = Math.floor(bodyBudget / 2);
  let tailStart = output.length - (bodyBudget - headEnd);
  // Both ends must land before the lead byte of a complete UTF-8 character.
  while ((output[headEnd] & 0xc0) === 0x80) headEnd -= 1;
  while ((output[tailStart] & 0xc0) === 0x80) tailStart += 1;
  return (
    output.subarray(0, headEnd).toString('utf8') +
    TRANSCRIPT_OMISSION +
    output.subarray(tailStart).toString('utf8')
  );
}

function clipDisplayText(text: string, limit: number): string {
  const characters = [...text];
  return characters.length > limit ? `${characters.slice(0, limit - 1).join('')}…` : text;
}
