import { toolTranscriptEntry } from '../src/runtime/tool-transcript-entry';
import { renderFrameRows } from '../src/tui-core/frame';
import { renderTranscriptPagerFrame, renderTuiUiFrame } from '../src/tui-ui/layout';
import { initialTuiUiState, tuiUiReducer, type TuiTranscriptRecord } from '../src/tui-ui/state';
import { TranscriptPager } from '../src/tui-ui/transcript-pager';

function tool(
  name: string,
  seq: number,
  turnId?: string,
  success = true,
  command?: string
): TuiTranscriptRecord {
  const id = `tool-${seq}`;
  return {
    ...toolTranscriptEntry({
      name,
      callId: id,
      sequence: seq,
      turnId,
      success,
      command,
      historyOutput: `stdout-${id}`,
    }),
    id,
    revision: 1,
    finalized: true,
  };
}

describe('TUI exploration grouping', () => {
  it('groups adjacent successful typed calls in one turn and retains the underlying detail', () => {
    const transcript = [
      tool('read_file', 1, 'turn-1'),
      tool('glob', 2, 'turn-1'),
      tool('grep', 3, 'turn-1'),
      tool('list_files', 4, 'turn-1'),
      tool('read_file', 5, 'turn-1', false),
      tool('read_file', 6, 'turn-1'),
      tool('exec_command', 7, 'turn-1', true, 'cat file'),
      tool('write_file', 8, 'turn-1'),
      tool('list_files', 9, 'turn-1'),
      tool('glob', 10, 'turn-2'),
      tool('read_file', 11),
      tool('grep', 12),
    ];
    const state = { ...initialTuiUiState, transcript };
    const options = { width: 96, height: 40 };
    const chat = renderFrameRows(renderTuiUiFrame(state, options)).join('\n');
    expect(chat.match(/Explored/gu)).toHaveLength(1);
    expect(chat).toContain('• Explored 4 calls · 1 read · 2 searches · 1 listing');
    expect(chat).toContain('✗ read_file');
    expect(chat).toContain('✓ read_file');
    expect(chat).toContain('$ cat file');
    expect(chat).toContain('✓ write_file');
    expect(chat).toContain('✓ list_files');
    expect(chat).toContain('✓ glob');
    expect(chat).toContain('✓ grep');

    const history = renderTranscriptPagerFrame(state, {
      ...options,
      transcriptPager: new TranscriptPager(),
    });
    const detail = renderFrameRows(history).join('\n');
    expect(detail).not.toContain('Explored');
    expect(detail).toContain('stdout-tool-1');
    expect(detail).toContain('stdout-tool-2');
    expect(detail).toContain('stdout-tool-3');
    expect(detail).toContain('stdout-tool-4');

    const full = tuiUiReducer(state, { type: 'setToolOutputViewMode', mode: 'full' });
    const fullChat = renderFrameRows(renderTuiUiFrame(full, options)).join('\n');
    expect(fullChat).not.toContain('Explored');
    expect(fullChat).toContain('stdout-tool-1');
    expect(fullChat).toContain('stdout-tool-4');
  });

  it('renders a single summary as the active view reflows and a read group grows', () => {
    const pager = new TranscriptPager();
    const state = {
      ...initialTuiUiState,
      transcript: [tool('read_file', 1, 'turn'), tool('list_files', 2, 'turn')],
    };
    const show = (width: number, transcript: TuiTranscriptRecord[]) =>
      renderFrameRows(
        renderTuiUiFrame(
          { ...state, transcript },
          { width, height: 5, transcriptPager: pager }
        )
      );
    expect(show(96, state.transcript).join('\n')).toContain('• Explored 2 calls');
    expect(show(10, state.transcript).join('\n')).toContain('Explored 2');
    const continued = [...state.transcript, tool('grep', 3, 'turn')];
    expect(show(96, continued).join('\n')).toContain('• Explored 3 calls');
    expect(show(10, continued).join('\n').match(/Explored/gu)).toHaveLength(1);
  });

  it('lays out only visible raw records and ignores earlier groups while following the tail', () => {
    const earlier = tool('grep', 0, 'earlier-turn');
    const readEarlier = jest.fn(() => tool('grep', 0).toolActivity);
    Object.defineProperty(earlier, 'toolActivity', { get: readEarlier });
    const transcript = [
      earlier,
      {
        id: 'turn-boundary',
        content: 'Earlier answer',
        role: 'assistant',
        finalized: true,
        revision: 1,
      } as const,
      ...Array.from({ length: 5_000 }, (_, index) => tool('read_file', index + 1, 'turn')),
      tool('write_file', 5_001, 'turn'),
    ];
    const layoutExploration = jest.fn(() => [[{ text: 'group', style: {} }]]);
    const layoutRecord = jest.fn(() => [[{ text: 'raw', style: {} }]]);
    const rows = new TranscriptPager().rows(transcript, 80, 2, layoutRecord, {
      layoutExploration,
    });
    expect(rows.map(row => row[0].text)).toEqual(['group', 'raw']);
    expect(layoutRecord).toHaveBeenCalledTimes(1);
    expect(layoutExploration).toHaveBeenCalledTimes(1);
    expect(layoutExploration).toHaveBeenCalledWith({ reads: 5_000, searches: 0, listings: 0 }, 80);
    expect(readEarlier).not.toHaveBeenCalled();
  });
});
