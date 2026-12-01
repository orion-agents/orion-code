import { createTuiChromeViewModel } from '../src/tui-ui/chrome-view-model';
import { initialTuiUiState, tuiUiReducer } from '../src/tui-ui/state';
import { createStatusSnapshot } from '../src/runtime/ui-view-model';

describe('TUI chrome tool decisions', () => {
  it('indicates when a tool awaits a decision', () => {
    const state = tuiUiReducer(initialTuiUiState, {
      type: 'showPermissionRequest',
      request: { id: 'request', name: 'exec_command', args: { command: 'npm publish --dry-run' } },
    });

    expect(createTuiChromeViewModel(state)).toMatchObject({ phase: 'waiting', pose: 'waiting' });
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
        expect.objectContaining({ id: 'model', label: 'model=gpt-4' }),
        expect.objectContaining({ id: 'context', label: 'COMPACTING HISTORY' }),
      ])
    );
  });
});
