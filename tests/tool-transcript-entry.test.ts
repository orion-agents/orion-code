import { projectThreadResumeDisplay } from '../src/runtime/thread-session-index';
import { toolCommandForDisplay, toolTranscriptEntry } from '../src/runtime/tool-transcript-entry';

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
      });
      expect(entry.toolActivity).not.toHaveProperty('command');
      expect(entry.toolActivity?.body).toBe('');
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
      callId: 'command',
      seq: 3,
    });
  });
});
