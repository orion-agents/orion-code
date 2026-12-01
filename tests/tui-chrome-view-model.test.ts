import { createTuiChromeViewModel } from '../src/tui-ui/chrome-view-model';
import { initialTuiUiState, tuiUiReducer } from '../src/tui-ui/state';

describe('TUI chrome tool decisions', () => {
  it('indicates when a tool awaits a decision', () => {
    const state = tuiUiReducer(initialTuiUiState, {
      type: 'showPermissionRequest',
      request: { id: 'request', name: 'exec_command', args: { command: 'npm publish --dry-run' } },
    });

    expect(createTuiChromeViewModel(state)).toMatchObject({ phase: 'waiting', pose: 'waiting' });
  });
});
