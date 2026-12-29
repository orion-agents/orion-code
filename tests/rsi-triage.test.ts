import { randomUUID } from 'crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createStopDecision } from '../src/framework/stop-decision';
import { serializeToolResult } from '../src/framework/tool-serializer';
import { deterministicRuntimeId } from '../src/runtime/agent-loop';
import {
  materializeLegacyThreadV1,
  openSessionStorageV1,
} from '../src/runtime/legacy-thread-materializer';
import { diagnoseRsiTurn } from '../src/runtime/rsi/diagnosis';
import { proposeRsiSkill, rsiGit } from '../src/runtime/rsi/proposal';
import {
  collectRsiEvidence,
  hasCompleteReadInHistory,
  scanRsiProject,
} from '../src/runtime/rsi/trajectory';
import type { Message } from '../src/services/llm';
import { summarizeRsiFindings, triageRsiProject } from '../src/runtime/rsi/triage';
import { createTaskContextService } from '../src/runtime/task-context-service';
import { ThreadTurnCommitJournalV1 } from '../src/runtime/turn-commit';
import { createSession } from '../src/services/session-storage';

describe('RSI evidence triage', () => {
  const typed = (code: string) =>
    JSON.stringify({ reason: { code }, privateMessage: 'PRIVATE_TEXT' });
  const observed = (finishReason: string, code?: string) =>
    JSON.stringify({
      finishReason,
      ...(code ? { stopDecision: { reason: { code } } } : {}),
    });

  test.each([
    ['no_progress_after_recovery', 'adaptive_no_progress'],
    ['request_safety_limit', 'request_safety_limit'],
    ['empty_output', 'provider_empty_output'],
    ['llm_request_budget', 'request_budget_reached'],
    ['budget_paused_compact_pending', 'request_budget_reached'],
  ])('reads runtime reason %s from a durable request boundary', (code, diagnostic) => {
    expect(diagnoseRsiTurn({ terminal: 'failed', stopDecision: typed(code) }, new Set())).toBe(
      diagnostic
    );
  });

  it('keeps blockers and healthy recoveries distinct', () => {
    expect(
      diagnoseRsiTurn({ terminal: 'completed', outcome: 'legacy summary' }, new Set(['execute']))
    ).toBeUndefined();
    expect(
      diagnoseRsiTurn({ terminal: 'completed', outcome: '[]' }, new Set(['capability']))
    ).toBeUndefined();
    expect(
      diagnoseRsiTurn(
        { terminal: 'failed', outcome: observed('blocked') },
        new Set(['capability', 'approval'])
      )
    ).toBe('tool_gate_denied');
    expect(
      diagnoseRsiTurn(
        { terminal: 'completed', outcome: observed('blocked') },
        new Set(['capability'])
      )
    ).toBe('capability_not_exposed');
    expect(diagnoseRsiTurn({ terminal: 'failed' }, new Set(['execute']))).toBe(
      'tool_execution_failed'
    );
    expect(diagnoseRsiTurn({ terminal: 'failed' }, new Set())).toBe('unclassified_failure');
    expect(
      diagnoseRsiTurn({ terminal: 'completed', outcome: observed('compact_paused') }, new Set())
    ).toBe('automatic_compaction_paused');
    expect(
      diagnoseRsiTurn({ terminal: 'completed', outcome: observed('budget_exceeded') }, new Set())
    ).toBe('request_budget_reached');
    expect(
      diagnoseRsiTurn({ terminal: 'completed', outcome: observed('completion_gate') }, new Set())
    ).toBe('completion_needs_verification');
    expect(
      diagnoseRsiTurn(
        {
          terminal: 'completed',
          outcome: observed('budget_exceeded', 'request_safety_limit'),
          stopDecision: typed('llm_request_budget'),
        },
        new Set()
      )
    ).toBe('request_safety_limit');
  });

  it('credits full content only from the matching invocation in committed model history', () => {
    const keys = { threadId: 'thread', turnId: 'turn', stepId: 'step' };
    const receipt = {
      ...keys,
      invocationId: deterministicRuntimeId([
        keys.threadId,
        keys.turnId,
        keys.stepId,
        'read-1',
        '1',
      ]),
    };
    const content = 'first line\nlast line\n';
    const assistant: Message = {
      role: 'assistant',
      content: '',
      tool_calls: ['other', 'read-1'].map(id => ({
        id,
        type: 'function',
        function: { name: 'read_file', arguments: '{}' },
      })),
    };
    const result = (id: string, output: string): Message => ({
      role: 'tool',
      tool_call_id: id,
      content: serializeToolResult({ success: true, output }),
    });

    expect(hasCompleteReadInHistory(receipt, [assistant, result('read-1', content)], content)).toBe(
      true
    );
    expect(
      hasCompleteReadInHistory(
        receipt,
        [assistant, result('read-1', 'first line'), result('other', content)],
        content
      )
    ).toBe(false);
    expect(
      hasCompleteReadInHistory(
        receipt,
        [assistant, result('read-1', content), result('read-1', 'first line')],
        content
      )
    ).toBe(false);
  });

  it('routes verified recurring Runtime facts and leaves user-set boundaries for operator review', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'orion-rsi-triage-test-')));
    const previousConfig = process.env.ORION_CODE_CONFIG_DIR;
    process.env.ORION_CODE_CONFIG_DIR = join(root, 'profile');
    const project = join(root, 'project');
    mkdirSync(project);
    try {
      rsiGit(project, ['init', '-q']);
      rsiGit(project, [
        '-c',
        'user.name=RSI Fixture',
        '-c',
        'user.email=fixture@example.invalid',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '--allow-empty',
        '-qm',
        'Base',
      ]);
      const baseCommit = rsiGit(project, ['rev-parse', 'HEAD']).trim();
      function settled(code?: string) {
        const { id: sessionId } = createSession(project, 'fixture-model', {});
        materializeLegacyThreadV1({ projectPath: project, sessionId });
        const opened = openSessionStorageV1(project, sessionId);
        if (!('store' in opened)) throw new Error('Expected durable fixture thread.');
        const turnId = randomUUID();
        opened.store.appendDurable({
          turnId,
          payload: { type: 'turn.started', data: { input: 'PRIVATE_PROMPT_TASK', mode: 'build' } },
        });
        const taskContext = createTaskContextService({ cwd: project, modelId: 'fixture-model' });
        const terminal = {
          status: 'completed' as const,
          outcome: observed(code ? 'budget_exceeded' : 'completed', code),
        };
        const commit = new ThreadTurnCommitJournalV1(opened.store).commit({
          turnId,
          history: [
            { role: 'user', content: 'PRIVATE_PROMPT_TASK' },
            { role: 'assistant', content: 'PRIVATE_ANSWER' },
          ],
          taskContextState: taskContext.exportState(),
          taskContextRevision: taskContext.revision,
          terminal,
          ...(code
            ? {
                stopDecision: createStopDecision({
                  scope: 'request',
                  status: 'stopped',
                  disposition: 'pause_scope',
                  reason: { code, message: 'PRIVATE_PROVIDER_DATA' },
                  evidence: [],
                  nextActions: [],
                  resources: {},
                }),
              }
            : {}),
        });
        opened.store.appendDurable({
          turnId,
          payload: { type: 'turn.completed', data: { outcome: terminal.outcome } },
        });
        return {
          sessionId,
          turnId,
          category: 'cross_module_callers' as const,
          result: 'corrected' as const,
          digest: commit.digest,
        };
      }
      const repeated = [
        settled('no_progress_after_recovery'),
        settled('no_progress_after_recovery'),
      ];
      const explicitlyBound = settled('user_hard_budget_reached');
      settled();

      const report = triageRsiProject(project, 16);
      expect(report).toMatchObject({
        baseCommit,
        inspectedSessions: 4,
        inspectedTurns: 4,
        unreadableTurns: 0,
      });
      expect(report.findings).toMatchObject([
        { code: 'adaptive_no_progress', route: 'harness', affectedTurns: 2, affectedSessions: 2 },
        { code: 'request_budget_reached', route: 'operator', affectedTurns: 1 },
      ]);
      expect(JSON.stringify(report)).not.toContain('PRIVATE_');
      expect(report.findings[0].evidence.map(item => item.turnCommitDigest).sort()).toEqual(
        repeated.map(item => item.digest).sort()
      );
      expect(scanRsiProject(project, 1).inspectedTurns).toBe(1);
      expect(() => scanRsiProject(project, 49)).toThrow('between 1 and 48');
      expect(summarizeRsiFindings([])).toEqual([]);

      const corrected = collectRsiEvidence({
        version: 1,
        repository: project,
        baseCommit,
        turns: repeated,
      });
      expect(await proposeRsiSkill(project, baseCommit, corrected)).toMatchObject({
        decision: 'harness_proposal',
        diagnosis: 'adaptive_no_progress',
        evidenceDigests: repeated.map(item => item.digest),
      });
      const bounded = collectRsiEvidence({
        version: 1,
        repository: project,
        baseCommit,
        turns: [explicitlyBound],
      });
      expect(await proposeRsiSkill(project, baseCommit, bounded)).toMatchObject({
        decision: 'skip',
        reason: 'runtime_review_required',
      });
      expect(rsiGit(project, ['status', '--porcelain'])).toBe('');
    } finally {
      process.env.ORION_CODE_CONFIG_DIR = previousConfig;
      rmSync(root, { recursive: true, force: true });
    }
  });
});
