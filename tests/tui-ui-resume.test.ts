/** Regression tests for source-backed `/resume` history ownership. */

import { MemoryOutput, TerminalViewport } from '../src/tui-ui/terminal-viewport';
import { Terminal } from '@xterm/headless';
import { initialTuiUiState, tuiUiReducer, type TuiUiState } from '../src/tui-ui/state';
import { renderTuiUiFrame } from '../src/tui-ui/layout';
import { renderFrameRows } from '../src/tui-core/frame';
import { TuiRunner } from '../src/tui-ui/runner';
import type { TranscriptEntry } from '../src/runtime/ui-events';

function makeEntries(count: number): TranscriptEntry[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `e${i}`,
    role: i % 2 === 0 ? 'user' : 'assistant',
    // Zero-padded so substrings are unambiguous (e.g. "restored-005" vs "restored-05").
    content: `restored-${String(i).padStart(3, '0')}`,
  }));
}

/** Walk the reducer state to a post-resume shape, exactly as the runtime does. */
function resumeState(count: number): TuiUiState {
  return tuiUiReducer(initialTuiUiState, {
    type: 'replaceTranscript',
    entries: makeEntries(count),
  });
}

describe('resume: replaceTranscript creates an canonical finalized prefix', () => {
  it.each([30, 60, 500])('marks all %i restored entries finalized ', count => {
    const state = resumeState(count);
    expect(state.transcript).toHaveLength(count);
    expect(state.transcript.every(entry => entry.finalized)).toBe(true);
    expect(state.completedTranscriptCount).toBe(count);
  });

  it('does not let restored entries block a subsequent finalized turn', () => {
    const restored = resumeState(60);
    const next = tuiUiReducer(restored, {
      type: 'appendTranscript',
      entry: { id: 'new-user', role: 'user', content: 'new turn' },
    });
    expect(next.completedTranscriptCount).toBe(61);
  });
});

describe('resume: live frame geometry after restore', () => {
  it('renders restored history above the prompt and status together', () => {
    const state = resumeState(60);
    const frame = renderTuiUiFrame(state, { width: 100, height: 8 });
    const rows = renderFrameRows(frame);
    const joined = rows.join('\n');
    expect(joined).toContain('restored-059');
    expect(joined).toContain('BUILD');
    expect(joined).toContain('›');
  });
});

describe('resume: app history and shell replay', () => {
  it('keeps the earliest restored record browsable and replays completed records only', async () => {
    const terminal = new Terminal({ cols: 100, rows: 24, scrollback: 300, allowProposedApi: true });
    const output = new MemoryOutput();
    jest.spyOn(output, 'write').mockImplementation(chunk => {
      terminal.write(chunk);
      return true;
    });
    const surface = new TerminalViewport({ output });
    const write = (text: string) => new Promise<void>(resolve => terminal.write(text, resolve));
    await write('shell-before\r\n');
    await surface.mount();
    const runner = new TuiRunner({ output, width: 100, height: 24, surface });
    runner.events.replaceTranscript(makeEntries(60));
    runner.feedInput('unsent after resume');
    runner.feedInput('\x14\x1b[H');
    await runner.waitForModalSurface();
    expect(runner.getVisibleRows().join('\n')).toContain('restored-000');
    expect(runner.getVisibleRows().join('\n')).not.toContain('unsent after resume');
    runner.feedInput('\x1b[F');
    await runner.waitForModalSurface();
    expect(runner.getVisibleRows().join('\n')).toContain('restored-059');
    runner.events.append({ role: 'user', content: 'new-after-resume' });
    runner.events.append({ role: 'assistant', content: 'active-not-saved', live: true });
    runner.stop();
    await surface.unmount(runner.completedHistoryRows());
    await write('');
    const buffer = terminal.buffer.active;
    const history = Array.from({ length: buffer.length }, (_, index) =>
      buffer.getLine(index)?.translateToString(true)
    ).join('\n');
    expect(buffer.type).toBe('normal');
    expect(history).toContain('shell-before');
    expect(history).toContain('restored-000');
    expect(history.match(/restored-059/gu)).toHaveLength(1);
    expect(history).toContain('new-after-resume');
    expect(history).not.toContain('unsent after resume');
    expect(history).not.toContain('active-not-saved');
    terminal.dispose();
  });
});
