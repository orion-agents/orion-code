import type { TranscriptAppendEntry } from './ui-events';
import { isSensitiveFilePath, redactTraceText } from '../services/redaction';
import { sanitizeTerminalText } from '../tui-core/style';

const SENSITIVE_COMMAND_ARGUMENT =
  /(?:^|\s)--(?:password|passphrase|token|api[-_]?key|secret|authorization|cookie|credentials?)(?:[=\s]|$)/iu;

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

/** A bounded transcript row. Tool details and output stay on their existing surfaces. */
export function toolTranscriptEntry(input: {
  callId: string;
  sequence: number;
  name: string;
  success: boolean;
  command?: string;
  output?: string;
}): TranscriptAppendEntry {
  const name = /^[A-Za-z0-9_.:/-]{1,120}$/u.test(input.name) ? input.name : 'tool';
  const command = toolCommandForDisplay(input.command);
  const lines =
    command && input.output
      ? sanitizeTerminalText(redactTraceText(input.output))
          .split('\n')
          .filter(line => line.trim())
      : [];
  // Prefer the final lines, where test runners usually print their verdict.
  const body = lines
    .slice(-2)
    .map(line => clipDisplayText(line, 120))
    .join('\n');
  return {
    role: 'tool',
    title: name,
    content: `${input.success ? 'Completed' : 'Failed'} ${name}`,
    toolActivity: {
      name,
      state: input.success ? 'success' : 'error',
      detail: '',
      ...(command ? { command } : {}),
      body,
      callId: input.callId,
      seq: input.sequence,
    },
  };
}

function clipDisplayText(text: string, limit: number): string {
  const characters = [...text];
  return characters.length > limit ? `${characters.slice(0, limit - 1).join('')}…` : text;
}
