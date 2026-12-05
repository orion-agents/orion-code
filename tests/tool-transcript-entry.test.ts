import { projectThreadResumeDisplay } from '../src/runtime/thread-session-index';
import {
  MAX_TOOL_TRANSCRIPT_OUTPUT_BYTES,
  toolCommandForDisplay,
  toolTranscriptEntry,
} from '../src/runtime/tool-transcript-entry';

describe('tool display metadata', () => {
  it('keeps arguments intact, makes line breaks visible and removes terminal controls', () => {
    expect(toolCommandForDisplay("\x1b[31mprintf 'a  b'\nwc -l")).toBe("printf 'a  b' ⏎ wc -l");
    expect(toolCommandForDisplay('x'.repeat(300))).toBe('x'.repeat(159) + '…');
  });

  it.each(['curl --token sample', 'OPENAI_API_KEY=fixture-value npm test', "cat '.env.local'"])(
    'omits credential-bearing command labels',
    command => {
      expect(toolCommandForDisplay(command)).toBeUndefined();
      const entry = toolTranscriptEntry({
        command,
        callId: 'command',
        sequence: 1,
        name: 'exec_command',
        success: true,
        output: 'fixture-value',
        artifactRef: { id: 'credential-fixture', outputBytes: 13 },
      });
      expect(entry.toolActivity).not.toHaveProperty('command');
      expect(entry.toolActivity?.body).toBe('');
      expect(entry.toolActivity).not.toHaveProperty('transcriptOutput');
      expect(entry.toolActivity).not.toHaveProperty('artifactRef');
    }
  );

  it('restores the same bounded command label and preview from a durable tool item', () => {
    const entries = projectThreadResumeDisplay({
      command: {
        kind: 'command',
        name: 'exec_command',
        itemId: 'command',
        turnId: 'turn',
        stepId: 'step',
        status: 'completed',
        startedSeq: 3,
        intent: JSON.stringify({ toolName: 'exec_command', displayCommand: 'npm test' }),
        summary: '> test\n> node verify.cjs\n\nfixture.ok rows=3',
      },
    }).entries;
    expect(entries[0]?.toolActivity).toMatchObject({
      command: 'npm test',
      body: '> node verify.cjs\nfixture.ok rows=3',
      transcriptOutput: '> test\n> node verify.cjs\n\nfixture.ok rows=3',
      callId: 'command',
      seq: 3,
    });
  });

  it('projects redacted detailed output without changing the compact two-line preview', () => {
    const entry = toolTranscriptEntry({
      name: 'exec_command',
      callId: 'fixture-command',
      sequence: 4,
      success: true,
      command: 'npm test',
      output: 'compact summary\nstatus: ok\nfinished fixture',
      historyOutput: 'complete output\n\x1b[31msecret=fixture-secret-value\x1b[0m\nCJK 中文 🧪',
      artifactRef: { id: 'fixture-output', outputBytes: 20_000 },
    });
    expect(entry.toolActivity).toMatchObject({
      body: 'status: ok\nfinished fixture',
      transcriptOutput: 'complete output\nsecret=[REDACTED_SECRET]\nCJK 中文 🧪',
      artifactRef: { id: 'fixture-output', outputBytes: 20_000 },
    });
  });

  it('bounds UTF-8 detail on character boundaries and retains both ends', () => {
    const entry = toolTranscriptEntry({
      name: 'exec_command',
      callId: 'fixture-large',
      sequence: 5,
      success: true,
      command: 'printf fixture',
      output: `start-fixture\n${'中🙂'.repeat(MAX_TOOL_TRANSCRIPT_OUTPUT_BYTES)}\nend-fixture`,
    });
    const text = entry.toolActivity?.transcriptOutput ?? '';
    expect(text.startsWith('start-fixture\n')).toBe(true);
    expect(text.endsWith('\nend-fixture')).toBe(true);
    expect(text).toContain('… tool output omitted …');
    expect(text).not.toContain('�');
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(MAX_TOOL_TRANSCRIPT_OUTPUT_BYTES);
  });

  it('keeps completed plans ordered and marks interrupted assistant text as a runtime failure', () => {
    const entries = projectThreadResumeDisplay({
      interrupted: {
        itemId: 'interrupted',
        turnId: 'turn',
        stepId: 'step',
        kind: 'message',
        role: 'assistant',
        status: 'interrupted',
        startedSeq: 7,
        content: 'partial response',
        error: 'Turn interrupted',
      },
      plan: {
        itemId: 'plan',
        turnId: 'turn',
        stepId: 'step',
        kind: 'plan',
        status: 'completed',
        startedSeq: 2,
        content: '1. Verify completion',
      },
    }).entries;
    expect(entries).toEqual([
      {
        id: 'plan',
        role: 'assistant',
        title: 'plan',
        content: '1. Verify completion',
      },
      {
        id: 'interrupted',
        role: 'assistant',
        content: 'Turn interrupted',
        errorLayer: 'runtime',
      },
    ]);
  });
});
