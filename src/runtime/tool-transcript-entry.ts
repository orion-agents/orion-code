import type { TranscriptAppendEntry } from './ui-events';

export function isToolTranscriptItem(kind: string): boolean {
  return kind === 'command' || kind === 'file_change' || kind === 'mcp';
}

/** A bounded transcript row. Tool details and output stay on their existing surfaces. */
export function toolTranscriptEntry(input: {
  callId: string;
  sequence: number;
  name: string;
  success: boolean;
}): TranscriptAppendEntry {
  const name = /^[A-Za-z0-9_.:/-]{1,120}$/u.test(input.name) ? input.name : 'tool';
  return {
    role: 'tool',
    title: name,
    content: `${input.success ? 'Completed' : 'Failed'} ${name}`,
    toolActivity: {
      name,
      state: input.success ? 'success' : 'error',
      detail: '',
      body: '',
      callId: input.callId,
      seq: input.sequence,
    },
  };
}
