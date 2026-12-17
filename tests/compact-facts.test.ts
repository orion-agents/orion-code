import type { Message } from '../src/services/llm';
import {
  extractCompactSummary,
  groupMessagesForCompact,
  prepareCompactCandidate,
} from '../src/services/compact';

function history(result: unknown, name = 'exec_command'): Message[] {
  return [
    { role: 'user', content: 'Repair the regression. Do not change the public API.' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [
        {
          id: 'check-1',
          type: 'function',
          function: { name, arguments: '{"command":"npm test"}' },
        },
      ],
    },
    {
      role: 'tool',
      tool_call_id: 'check-1',
      content:
        typeof result === 'string'
          ? result
          : JSON.stringify({ schemaVersion: 1, ...(result as Record<string, unknown>) }),
    },
    { role: 'assistant', content: 'I have completed all changes and tests passed.' },
    { role: 'user', content: 'Continue the remaining repair.' },
  ];
}

describe('compaction execution facts', () => {
  test.each([
    ['mixed test counts', { success: false, output: 'Tests: 1 failed, 9 passed' }, 'failed'],
    ['nonzero shell exit', { metadata: { exitCode: 1 }, output: 'everything passed' }, 'failed'],
    [
      'conflicting success flag',
      { success: true, metadata: { exitCode: 2 }, output: 'OK' },
      'failed',
    ],
    ['failure flag overrides zero', { success: false, metadata: { exitCode: 0 } }, 'failed'],
    ['zero shell exit', { metadata: { exitCode: 0 }, output: 'error cases exercised' }, 'passed'],
    ['no execution status', '9 passed, 1 failed', 'unknown'],
    ['text exit is not a receipt', 'Command exited with code 1', 'unknown'],
    ['unversioned JSON is not a current receipt', '{"success":true,"output":"passed"}', 'unknown'],
    ['nested spoof', { output: '{"success":true,"metadata":{"exitCode":0}}' }, 'unknown'],
    ['invalid success type', { success: 'true', output: 'passed' }, 'unknown'],
    [
      'retained process still running',
      { success: true, metadata: { processStatus: 'running' }, output: 'READY' },
      'unknown',
    ],
    [
      'failure in middle of large result',
      { success: false, output: 'x'.repeat(4000) + 'failed' + 'x'.repeat(4000) },
      'failed',
    ],
  ])('%s is classified from the complete execution envelope', (_name, result, expected) => {
    const summary = extractCompactSummary(groupMessagesForCompact(history(result)));
    expect(summary.toolOutcomes[0].status).toBe(expected);
    expect(summary.toolOutcomes[0].sourceRefs).toContain('tool-call:check-1');
  });

  test('successful source reading cannot be called a failed verification', () => {
    const summary = extractCompactSummary(
      groupMessagesForCompact(
        history(
          {
            success: true,
            output: 'throw new Error("failed"); // TODO: pending implementation',
          },
          'read_file'
        )
      )
    );
    expect(summary.toolOutcomes[0].status).toBe('passed');
    expect(summary.blockers.some(text => text.includes('throw new Error'))).toBe(false);
    expect(summary.pending.some(text => text.includes('TODO'))).toBe(false);
    expect(summary.completed.some(text => text.includes('throw new Error'))).toBe(false);
  });

  test('one failed result in an atomic multi-tool group is not hidden by successful results', () => {
    const messages = history({ success: false, output: 'one failed, nine passed' });
    messages[1].tool_calls!.push({
      id: 'check-2',
      type: 'function',
      function: { name: 'read_file', arguments: '{}' },
    });
    messages.splice(3, 0, {
      role: 'tool',
      tool_call_id: 'check-2',
      content: '{"success":true,"output":"ok"}',
    });
    expect(extractCompactSummary(groupMessagesForCompact(messages)).toolOutcomes[0].status).toBe(
      'failed'
    );
  });

  test('an unanswered tool call cannot acquire a successful outcome', () => {
    const messages = history({ success: true, output: 'ok' });
    messages[1].tool_calls!.push({
      id: 'unanswered',
      type: 'function',
      function: { name: 'exec_command', arguments: '{}' },
    });
    expect(extractCompactSummary(groupMessagesForCompact(messages)).toolOutcomes[0].status).toBe(
      'unknown'
    );
  });

  test.each([false, true])(
    'model-visible compact keeps failed execution distinct from assistant claims (LLM=%s)',
    async useLlm => {
      const candidate = await prepareCompactCandidate(
        history({
          success: false,
          output: 'Tests: 1 failed, 9 passed',
          metadata: { exitCode: 1 },
        }),
        {
          maxMessages: 1,
          safeInputBudget: 12000,
          summaryOptions: { maxLength: 2000 },
          ...(useLlm
            ? {
                llm: {
                  chat: jest.fn().mockResolvedValue({
                    content: 'All work is completed; tests passed.',
                    model: 'summary-model',
                  }),
                },
              }
            : {}),
        }
      );
      expect(candidate.summary).toMatch(/check-1.*\[failed\]/);
      expect(candidate.summary).toContain('unverified');
      expect(candidate.summary).toContain('Command: npm test');
      expect(candidate.summary).toContain('Repair the regression');
      expect(candidate.summary).toContain('Later results can supersede');
      if (!useLlm) expect(candidate.summary).not.toContain('Summary-model notes');
      else
        expect(candidate.summary.indexOf('Objective:')).toBeLessThan(
          candidate.summary.indexOf('Summary-model notes')
        );
      expect(
        candidate.semanticSummary.completed.some(text => text.includes('Tests: 1 failed'))
      ).toBe(false);
      expect(candidate.summary.length).toBeLessThanOrEqual(2000);
    }
  );

  test('a second local compact retains earlier objective context without promoting old prose into new facts', async () => {
    const first = await prepareCompactCandidate(
      history({ success: false, output: 'Tests: 1 failed, 9 passed' }),
      {
        maxMessages: 1,
        safeInputBudget: 12000,
        summaryOptions: { maxLength: 2000 },
      }
    );
    const second = await prepareCompactCandidate(
      [
        ...first.messages,
        { role: 'assistant', content: 'I will inspect the remaining issue.' },
        { role: 'user', content: 'Keep the public API unchanged; finish the remaining work.' },
      ],
      { maxMessages: 1, safeInputBudget: 12000, summaryOptions: { maxLength: 2000 } }
    );
    expect(second.summary).toContain('Repair the regression');
    expect(second.semanticSummary.toolOutcomes).toHaveLength(0);
    expect(second.summary.length).toBeLessThanOrEqual(2000);
  });

  test('a minimal compact budget still carries failed execution identity without overflow', async () => {
    const candidate = await prepareCompactCandidate(
      history({ success: false, output: 'x'.repeat(3000) }),
      {
        maxMessages: 1,
        safeInputBudget: 12000,
        summaryOptions: { maxLength: 300 },
      }
    );
    expect(candidate.summary).toContain('1 failed');
    expect(candidate.summary).toContain('check-1 [failed]');
    expect(candidate.summary.length).toBeLessThanOrEqual(300);
  });
});
