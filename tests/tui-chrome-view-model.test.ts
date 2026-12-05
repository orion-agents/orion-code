import { createTuiChromeViewModel } from '../src/tui-ui/chrome-view-model';
import { initialTuiUiState, tuiUiReducer } from '../src/tui-ui/state';
import { createStatusSnapshot } from '../src/runtime/ui-view-model';

describe('TUI chrome metadata and notices', () => {
  it('indicates when a tool awaits a decision', () => {
    const state = tuiUiReducer(initialTuiUiState, {
      type: 'showPermissionRequest',
      request: { id: 'request', name: 'exec_command', args: { command: 'npm publish --dry-run' } },
    });

    const chrome = createTuiChromeViewModel(state);
    expect(chrome).toMatchObject({ phase: 'waiting', pose: 'waiting' });
    expect(chrome.segments.some(segment => segment.id === 'activity')).toBe(false);
  });

  it('projects background compact progress without replacing foreground activity', () => {
    const state = tuiUiReducer(initialTuiUiState, {
      type: 'setStatusSnapshot',
      phase: 'running',
      snapshot: createStatusSnapshot({
        model: 'gpt-4',
        backgroundCompact: { state: 'preparing', elapsedMs: 42, summaryAttempts: 1 },
      }),
    });
    const segments = createTuiChromeViewModel(state).segments;
    expect(segments).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'model', label: 'gpt-4' }),
        expect.objectContaining({
          id: 'context',
          label: 'COMPACTING HISTORY',
          compactLabel: 'COMPACTING HISTORY',
        }),
      ])
    );
  });

  it('projects only configured metadata and keeps one current mode', () => {
    const state = tuiUiReducer(initialTuiUiState, {
      type: 'effortEvent',
      event: {
        type: 'effort_resolved',
        model: 'orion-model',
        provider: 'fixture',
        requested: 'high',
        effective: 'high',
        supportedLevels: ['high'],
      },
    });
    const stateWithMetadata = tuiUiReducer(state, {
      type: 'setStatus',
      message: 'model=orion-model  ctx=47%  session=abcd  tokens=1.2K',
    });

    expect(
      createTuiChromeViewModel(stateWithMetadata, ['model', 'effort', 'mode']).segments
    ).toEqual([
      expect.objectContaining({ id: 'mode', label: 'BUILD' }),
      expect.objectContaining({ id: 'model', label: 'orion-model' }),
      expect.objectContaining({ id: 'effort', label: 'effort high', compactLabel: 'high' }),
    ]);
    const segments = createTuiChromeViewModel(stateWithMetadata).segments;
    expect(segments).toContainEqual(
      expect.objectContaining({ id: 'context', label: 'CTX=47%', compactLabel: 'CTX=47%' })
    );
    expect(segments.some(segment => segment.id === 'activity')).toBe(false);
  });

  it.each([
    'Ready',
    'Running · BUILD',
    'Running · PLAN',
    'Working: reading tool results',
    'Working: running 2 tools',
    'Waiting: permission required for exec_command',
  ])('omits the transient runtime status %s from the footer', statusMessage => {
    const chrome = createTuiChromeViewModel({
      ...initialTuiUiState,
      statusMessage,
      processing: true,
      statusState: { ...initialTuiUiState.statusState, activeTools: 2 },
    });

    expect(chrome.segments).toEqual([expect.objectContaining({ id: 'mode', label: 'BUILD' })]);
  });

  it('shows a deferred mode change without changing the current mode label', () => {
    const state = tuiUiReducer(initialTuiUiState, {
      type: 'agentModeChanged',
      snapshot: { baseMode: 'interactive', pendingBaseMode: 'plan' },
    });

    expect(createTuiChromeViewModel(state).segments).toEqual([
      expect.objectContaining({ id: 'mode', label: 'BUILD' }),
      expect.objectContaining({ id: 'activity', label: 'PLAN next' }),
    ]);
  });

  it('retains Goal stop reasons and decisions even after a research event', () => {
    const research = tuiUiReducer(initialTuiUiState, {
      type: 'researchEvent',
      event: {
        type: 'research_started',
        packetId: 'research-fixture',
        mode: 'local',
        objective: 'Check fixture',
      },
    });
    const goal = tuiUiReducer(research, {
      type: 'goalEvent',
      event: {
        type: 'goal_updated',
        reason: 'turn_finalized',
        goal: {
          goalId: 'goal-fixture',
          revision: 1,
          objective: 'Verify release evidence',
          status: 'blocked',
          tokensUsed: 4200,
          timeUsedMs: 10,
          continuationCount: 1,
          updatedAt: 100,
          stopReason: 'Output verification is missing.',
          criteria: { passed: 1, total: 2, failed: 1, stale: 0 },
        },
      },
    });
    expect(createTuiChromeViewModel(goal).segments).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'goal',
          compactLabel: 'goal:blocked 1/2 /goal resume /goal clear tokens:4.2K',
        }),
        expect.objectContaining({
          id: 'activity',
          label: 'Goal blocked: Output verification is missing.',
          compactLabel: 'Goal blocked',
        }),
      ])
    );

    const audit = tuiUiReducer(goal, {
      type: 'goalEvent',
      event: {
        type: 'goal_audit_failed',
        goalId: 'goal-fixture',
        audit: 'completion',
        summary: 'Output verification is missing.',
      },
    });
    expect(createTuiChromeViewModel(audit).segments).toContainEqual(
      expect.objectContaining({
        id: 'activity',
        label: 'Goal audit failed (completion): Output verification is missing.',
        compactLabel: 'Goal audit failed',
      })
    );
  });

  it.each([
    'model=orion-model unavailable. Use /model to switch.',
    'Running · BUILD is blocked by a missing fixture.',
    'Permission denied: user declined',
  ])('keeps an actionable status %s', statusMessage => {
    const state = tuiUiReducer(initialTuiUiState, { type: 'setStatus', message: statusMessage });
    expect(createTuiChromeViewModel(state).segments).toContainEqual(
      expect.objectContaining({ id: 'activity', label: statusMessage })
    );
  });
});
