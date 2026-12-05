import stringWidth from 'string-width';
import { Terminal } from '@xterm/headless';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { TuiRunner } from '../src/tui-ui/runner';
import { TerminalViewport, MemoryOutput } from '../src/tui-ui/terminal-viewport';
import { renderFrameRows, renderStyledFrameRow, type TuiFrame } from '../src/tui-core/frame';
import { styleKey, type StyledRow } from '../src/tui-core/style';
import {
  makeToolStartedEvent,
  makeToolFinishedEvent,
  resetToolEventSequence,
} from './test-helpers';
import type { SessionMeta } from '../src/services/session-storage';
import type { ToolDetailRepository } from '../src/runtime/tool-detail-repository';

function createOutput() {
  const writes: string[] = [];
  return {
    writes,
    output: {
      write: (chunk: string | Uint8Array) => {
        writes.push(String(chunk));
        return true;
      },
    },
  };
}

function transcriptRowsFromFrame(frame: TuiFrame, count: number): StyledRow[] {
  return frame.rows.slice(0, count).map(row => {
    const spans = renderStyledFrameRow(row).map(span => ({ ...span }));
    const last = spans[spans.length - 1];
    if (last && styleKey(last.style) === '') {
      last.text = last.text.replace(/ +$/u, '');
      if (!last.text) spans.pop();
    }
    return spans;
  });
}

describe('tui-ui runner', () => {
  beforeEach(() => resetToolEventSequence());

  it('keeps CJK input and the native cursor in the prompt frame', () => {
    const { output } = createOutput();
    const runner = new TuiRunner({ output, width: 48, height: 10 });
    const bytes = Buffer.from('开源小？事收到', 'utf8');

    runner.feedInput(bytes.subarray(0, 5));
    runner.feedInput(bytes.subarray(5));

    expect(runner.getState().prompt.value).toBe('开源小？事收到');
    const frame = runner.renderFullFrame();
    expect(frame.cursor).toEqual({
      row: 8,
      column: 4 + stringWidth('开源小？事收到'),
      visible: true,
    });
  });

  it('maps macOS DEL to backspace and removes the previous grapheme', () => {
    const { output } = createOutput();
    const runner = new TuiRunner({ output, width: 48, height: 10 });

    runner.feedInput(Buffer.from('开源小？事收到', 'utf8'));
    runner.feedInput(Buffer.from('\x7f'));

    expect(runner.getState().prompt.value).toBe('开源小？事收');
    expect(runner.renderFullFrame().cursor.column).toBe(4 + stringWidth('开源小？事收'));
  });

  it('submits once, clears the prompt, and parks the cursor at prompt start', () => {
    const { output } = createOutput();
    const submitted: string[] = [];
    const runner = new TuiRunner({
      output,
      width: 42,
      height: 9,
      onSubmit: input => {
        submitted.push(input);
      },
    });

    runner.feedInput(Buffer.from('hello'));
    runner.feedInput(Buffer.from('\r'));

    expect(submitted).toEqual(['hello']);
    expect(runner.getState().prompt).toEqual({ value: '', cursor: 0 });
    expect(runner.renderFullFrame().cursor).toEqual({ row: 7, column: 4, visible: true });
  });

  it('uses Tab to queue a follow-up while processing without submitting a revision', () => {
    const { output } = createOutput();
    const submitted: string[] = [];
    const queued: string[] = [];
    const runner = new TuiRunner({
      output,
      width: 60,
      height: 10,
      onSubmit: input => {
        submitted.push(input);
      },
      onQueueSubmit: input => {
        queued.push(input);
      },
    });
    runner.events.setProcessing(true);
    runner.feedInput(Buffer.from('run tests'));
    runner.feedInput(Buffer.from('\t'));

    expect(queued).toEqual(['run tests']);
    expect(submitted).toEqual([]);
    expect(runner.getState().prompt.value).toBe('');
  });

  it.each(['\t', '\r'])('retains a rejected queue draft on %p', key => {
    const { output } = createOutput();
    const runner = new TuiRunner({
      output,
      width: 60,
      height: 10,
      onQueueSubmit: () => false,
      onSubmit: () => false,
    });
    runner.events.setProcessing(true);
    runner.feedInput(Buffer.from('keep this draft'));
    runner.feedInput(Buffer.from(key));

    expect(runner.getState().prompt).toMatchObject({ value: 'keep this draft', cursor: 15 });
  });

  it('uses Shift+Tab to cycle mode without changing the draft, cursor, history, or Tab queue', () => {
    const { output } = createOutput();
    const onCycleAgentMode = jest.fn();
    const queued: string[] = [];
    const runner = new TuiRunner({
      output,
      width: 60,
      height: 10,
      onCycleAgentMode,
      onQueueSubmit: input => {
        queued.push(input);
      },
    });
    runner.feedInput(Buffer.from('draft'));
    runner.feedInput(Buffer.from('\x1b[D'));

    const before = runner.getState().prompt;
    runner.feedInput(Buffer.from('\x1b[Z'));
    expect(onCycleAgentMode).toHaveBeenCalledTimes(1);
    expect(runner.getState().prompt).toEqual(before);

    runner.events.setProcessing(true);
    runner.feedInput(Buffer.from('\t'));
    expect(queued).toEqual(['draft']);
    expect(onCycleAgentMode).toHaveBeenCalledTimes(1);
  });

  it('stages a mode cycle without dismissing a modal permission decision', () => {
    const { output } = createOutput();
    const onCycleAgentMode = jest.fn();
    const runner = new TuiRunner({ output, width: 60, height: 10, onCycleAgentMode });
    runner.events.showPermissionRequest?.({ id: 'p1', name: 'exec_command', args: {} });

    runner.feedInput(Buffer.from('\x1b[Z'));
    expect(onCycleAgentMode).toHaveBeenCalledTimes(1);
    expect(runner.getState().overlay?.type).toBe('permission');
  });

  it('uses Escape to interrupt work without invoking the Ctrl+C exit flow', () => {
    const { output } = createOutput();
    const onInterrupt = jest.fn();
    const onCtrlC = jest.fn();
    const runner = new TuiRunner({ output, width: 60, height: 10, onInterrupt, onCtrlC });
    jest.useFakeTimers();
    try {
      runner.events.setProcessing(true);
      runner.feedInput(Buffer.from('\x1b'));
      runner.feedInput(Buffer.from('[D'));
      jest.advanceTimersByTime(100);
      expect(onInterrupt).not.toHaveBeenCalled();

      runner.feedInput(Buffer.from('\x1b'));
      jest.advanceTimersByTime(100);
      expect(onInterrupt).toHaveBeenCalledTimes(1);
      expect(onCtrlC).not.toHaveBeenCalled();
    } finally {
      runner.stop();
      jest.useRealTimers();
    }
  });

  it('cycles matching input history with repeated Ctrl+R', () => {
    const { output } = createOutput();
    const runner = new TuiRunner({ output, width: 60, height: 10, onSubmit: jest.fn() });

    runner.feedInput(Buffer.from('alpha task\r'));
    runner.feedInput(Buffer.from('beta alpha task\r'));
    runner.feedInput(Buffer.from('alpha'));
    runner.feedInput(Buffer.from('\x12'));
    expect(runner.getState().prompt.value).toBe('beta alpha task');

    runner.feedInput(Buffer.from('\x12'));
    expect(runner.getState().prompt.value).toBe('alpha task');
    expect(runner.getState().statusMessage).toBe('History 2/2');
  });

  it('round-trips the draft through Ctrl+E and deletes the private temporary file', async () => {
    const { output } = createOutput();
    let editorPath = '';
    const runner = new TuiRunner({
      output,
      width: 60,
      height: 10,
      onOpenExternalEditor: filePath => {
        editorPath = filePath;
        expect(readFileSync(filePath, 'utf8')).toBe('draft');
        writeFileSync(filePath, 'edited 日本語 🚀');
      },
    });

    runner.feedInput(Buffer.from('draft'));
    runner.feedInput(Buffer.from('\x05'));
    await runner.waitForModalSurface();

    expect(runner.getState().prompt.value).toBe('edited 日本語 🚀');
    expect(editorPath).toContain('orion-code-prompt-');
    expect(() => readFileSync(editorPath, 'utf8')).toThrow();
  });

  it('exits on empty Ctrl+D and preserves a non-empty draft', () => {
    const { output } = createOutput();
    const onExit = jest.fn();
    const runner = new TuiRunner({ output, width: 60, height: 10, onExit });

    runner.feedInput(Buffer.from('keep me'));
    runner.feedInput(Buffer.from('\x04'));
    expect(onExit).not.toHaveBeenCalled();
    expect(runner.getState().prompt.value).toBe('keep me');

    runner.feedInput(Buffer.from('\x15\x04'));
    expect(onExit).toHaveBeenCalledTimes(1);
  });

  it.each(['full', 'reduced', undefined] as const)(
    'animates with motion=%s independently of the mascot and stops when idle',
    motion => {
      jest.useFakeTimers();
      try {
        const { output } = createOutput();
        const runner = new TuiRunner({
          output,
          width: 60,
          height: 10,
          mascot: false,
          motion,
        });
        const baseline = runner.counters.paintCount;

        runner.events.setProcessing(true);
        runner.getScheduler().flush();
        expect(runner.getVisibleRows().join('\n')).toContain('⠋ Working');
        jest.advanceTimersByTime(motion === 'reduced' ? 550 : 300);
        expect(runner.getVisibleRows().join('\n')).toContain('⠙ Working');
        jest.advanceTimersByTime(motion === 'reduced' ? 450 : 700);
        const activePaints = runner.counters.paintCount - baseline;
        expect(activePaints).toBeGreaterThan(0);
        expect(activePaints).toBeLessThanOrEqual(5);

        runner.events.setProcessing(false);
        jest.runOnlyPendingTimers();
        const idlePaints = runner.counters.paintCount;
        jest.advanceTimersByTime(2000);
        expect(runner.counters.paintCount).toBe(idlePaints);
        expect(runner.getVisibleRows().join('\n')).not.toContain('Working');
        runner.stop();
      } finally {
        jest.useRealTimers();
      }
    }
  );

  it('honors a conflict-free semantic keymap override', () => {
    const { output } = createOutput();
    const queued: string[] = [];
    const runner = new TuiRunner({
      output,
      width: 60,
      height: 10,
      keymap: { queue: ['ctrl+r'] },
      onQueueSubmit: input => {
        queued.push(input);
      },
    });
    runner.events.setProcessing(true);
    runner.feedInput(Buffer.from('follow up'));
    runner.feedInput(Buffer.from('\x12'));

    expect(queued).toEqual(['follow up']);
  });

  it('submits a full slash command after the cursor leaves the name', () => {
    const { output } = createOutput();
    const submitted: string[] = [];
    const runner = new TuiRunner({
      output,
      width: 80,
      height: 10,
      onSubmit: input => {
        submitted.push(input);
      },
    });

    runner.feedInput(Buffer.from('/goal status'));
    expect(runner.getState().overlay).toBeNull();
    runner.feedInput(Buffer.from('\r'));

    expect(submitted).toEqual(['/goal status']);
    expect(runner.getState().prompt).toEqual({ value: '', cursor: 0 });
    expect(runner.getState().overlay).toBeNull();
  });

  it('handles tool output mode and Ctrl+L locally', () => {
    const { output } = createOutput();
    const submitted: string[] = [];
    const runner = new TuiRunner({
      output,
      width: 48,
      height: 10,
      onSubmit: input => {
        submitted.push(input);
      },
    });

    runner.feedInput(Buffer.from('/tool-output full'));
    runner.feedInput(Buffer.from('\r'));
    expect(runner.getState().toolOutputViewMode).toBe('full');
    expect(runner.getState().statusMessage).toBe('tool output: full');

    runner.feedInput(Buffer.from('\x0c'));
    expect(submitted).toEqual([]);
  });

  it('preserves draft and parser ownership across the Ctrl+O Inspector', async () => {
    const output = new MemoryOutput();
    const surface = new TerminalViewport({ output });
    await surface.mount();
    const editorViews: string[] = [];
    const repository: ToolDetailRepository = {
      list: async () => [],
      read: async () => ({
        content: '完整工具输出',
        offsetBytes: 0,
        totalBytes: 18,
        redacted: false,
      }),
    };
    const runner = new TuiRunner({
      output,
      width: 80,
      height: 24,
      surface,
      detailRepository: repository,
      onOpenExternalEditor: filePath => {
        editorViews.push(readFileSync(filePath, 'utf8'));
      },
    });
    runner.events.toolFinished?.({
      callId: 'call-inspector',
      name: 'read_file',
      args: { path: 'README.md' },
      success: true,
      duration: 2,
      summary: 'read README.md',
      outputBytes: 18,
      artifactRef: { id: 'artifact-inspector', outputBytes: 18 },
      sequence: 1,
    });
    runner.feedInput(Buffer.from('未提交草稿'));
    runner.feedInput(Buffer.from('\x0f'));
    await runner.waitForModalSurface();

    expect(runner.getVisibleRows().join('\n')).toContain('Orion Code Tool Inspector');
    expect(runner.getState().prompt.value).toBe('未提交草稿');
    runner.feedInput(Buffer.from('\x05'));
    expect(runner.getState().inspector?.expandedCallIds).toEqual(['call-inspector']);

    runner.feedInput(Buffer.from('q'));
    await runner.waitForModalSurface();
    expect(runner.getState().inspector).toBeNull();
    expect(runner.getState().prompt.value).toBe('未提交草稿');
    expect(output.text().match(/\x1b\[\?1049h/gu)).toHaveLength(1);
    expect(output.text()).not.toContain('\x1b[?1049l');

    runner.feedInput(Buffer.from('\x0f'));
    await runner.waitForModalSurface();
    runner.feedInput(Buffer.from('['));
    await runner.waitForModalSurface();
    expect(output.text()).toContain('完整工具输出');
    expect(runner.getState().statusMessage).toBe('Exported 1 tool result to transcript.');
    expect(runner.getState().transcript.at(-1)?.content).toContain('完整工具输出');

    runner.feedInput(Buffer.from('\x0f'));
    await runner.waitForModalSurface();
    runner.feedInput(Buffer.from('v'));
    await runner.waitForModalSurface();
    expect(editorViews).toEqual(['完整工具输出']);
    expect(runner.getState().prompt.value).toBe('未提交草稿');
    runner.stop();
    await surface.unmount();
  });

  it('routes the complete Inspector keyboard navigation set', async () => {
    const output = new MemoryOutput();
    const repository: ToolDetailRepository = {
      list: async () => [],
      read: async () => ({ content: 'detail', offsetBytes: 0, totalBytes: 6, redacted: false }),
    };
    const runner = new TuiRunner({
      output,
      width: 80,
      height: 24,
      detailRepository: repository,
    });
    ['read_file', 'exec_command', 'grep'].forEach((name, index) => {
      runner.events.toolFinished?.({
        callId: `call-${index}`,
        name,
        args: {},
        success: true,
        duration: 1,
        summary: `${name} summary`,
        outputBytes: 6,
        sequence: index + 1,
      });
    });

    runner.feedInput(Buffer.from('\x0f'));
    await runner.waitForModalSurface();
    expect(runner.getState().inspector?.selectedIndex).toBe(2);
    runner.feedInput(Buffer.from('k'));
    expect(runner.getState().inspector?.selectedIndex).toBe(1);
    runner.feedInput(Buffer.from('j'));
    expect(runner.getState().inspector?.selectedIndex).toBe(2);
    runner.feedInput(Buffer.from('g'));
    expect(runner.getState().inspector?.selectedIndex).toBe(0);
    runner.feedInput(Buffer.from('G'));
    expect(runner.getState().inspector?.selectedIndex).toBe(2);
    runner.feedInput(Buffer.from('\x04'));
    expect(runner.getState().inspector?.detailOffset).toBe(0);
    runner.feedInput(Buffer.from('\x15'));
    expect(runner.getState().inspector?.detailOffset).toBe(0);

    runner.feedInput(Buffer.from('/'));
    runner.feedInput(Buffer.from('read'));
    runner.feedInput(Buffer.from('\r'));
    expect(runner.getState().inspector?.searchQuery).toBe('read');
    expect(runner.getState().inspector?.selectedIndex).toBe(0);
    runner.feedInput(Buffer.from('n'));
    expect(runner.getState().inspector?.selectedIndex).toBe(0);
    runner.feedInput(Buffer.from('q'));
    await runner.waitForModalSurface();
  });

  it('pages a tool result forward and scrolls it back without fetching the first page again', async () => {
    const { output } = createOutput();
    const lines = (first: number) =>
      Array.from({ length: 16 }, (_, index) => `DETAIL-${first + index}\n`).join('');
    const read = jest.fn<
      ReturnType<ToolDetailRepository['read']>,
      Parameters<ToolDetailRepository['read']>
    >(async (_entry, page) => ({
      content: lines(page.offsetBytes ? 16 : 0),
      offsetBytes: page.offsetBytes ?? 0,
      totalBytes: 256,
      nextOffsetBytes: page.offsetBytes ? undefined : 128,
      redacted: false,
    }));
    const runner = new TuiRunner({
      output,
      width: 80,
      height: 12,
      detailRepository: { list: async () => [], read },
    });
    runner.events.toolFinished?.({
      callId: 'detail-pagination',
      name: 'read_file',
      args: {},
      success: true,
      duration: 1,
      outputBytes: 256,
      sequence: 1,
      artifactRef: { id: 'two-pages', outputBytes: 256 },
    });
    const settle = async () => {
      await new Promise<void>(resolve => setImmediate(resolve));
      return renderFrameRows(runner.renderFullFrame()).join('\n');
    };
    runner.feedInput('\x0f\r');
    expect(await settle()).toContain('DETAIL-0');
    for (let count = 0; count < 4; count += 1) {
      runner.feedInput('\x1b[6~');
      await settle();
    }
    expect(await settle()).toContain('DETAIL-31');
    runner.feedInput('\x1b[<64;20;5M');
    expect(await settle()).toContain('DETAIL-26');
    for (let count = 0; count < 4; count += 1) runner.feedInput('\x1b[5~');
    expect(await settle()).toContain('DETAIL-0');
    expect(read.mock.calls.map(([, page]) => page.offsetBytes)).toEqual([0, 128]);
    runner.stop();
  });

  it('keeps unbracketed multiline paste as one prompt value instead of submitting per line', () => {
    const { output } = createOutput();
    const submitted: string[] = [];
    const runner = new TuiRunner({
      output,
      width: 52,
      height: 10,
      onSubmit: input => {
        submitted.push(input);
      },
    });

    expect(runner.feedInput(Buffer.from('one\ntwo\nthree'))).toEqual([
      { type: 'paste', value: 'one\ntwo\nthree' },
    ]);

    expect(submitted).toEqual([]);
    expect(runner.getState().prompt.value).toBe('one\ntwo\nthree');

    runner.feedInput(Buffer.from('\r'));

    expect(submitted).toEqual(['one\ntwo\nthree']);
  });

  it('routes UI event sink updates through the same frame instead of stdout side channels', () => {
    const { output } = createOutput();
    const runner = new TuiRunner({ output, width: 50, height: 10 });

    runner.events.setStatus('model=glm-5 session=abcd');
    const liveId = runner.events.append({ role: 'assistant', content: 'partial', live: true });
    runner.events.update(liveId, { content: 'done' });
    runner.events.finalize(liveId);

    const visible = runner.renderFullFrame();
    const rows = visible.rows
      .map(row => row.map(cell => (cell.width === 0 ? '' : cell.char)).join(''))
      .join('\n');
    expect(rows).toContain('done');
    expect(rows).toContain('model=glm-5 session=abcd');
    expect(runner.getState().transcript.map(entry => [entry.id, entry.finalized])).toEqual([
      [liveId, true],
    ]);
  });

  it('keeps tool transcript output and structured runtime tool events ordered', () => {
    const { output } = createOutput();
    const runner = new TuiRunner({ output, width: 72, height: 12 });

    runner.events.toolStarted?.(
      makeToolStartedEvent({
        callId: 'call-1',
        name: 'read_file',
        args: { path: 'src/index.ts' },
      })
    );
    const toolId = runner.events.append({
      role: 'tool',
      title: 'tool',
      content: 'Running read_file src/index.ts',
    });
    runner.events.toolFinished?.(
      makeToolFinishedEvent({
        callId: 'call-1',
        name: 'read_file',
        args: { path: 'src/index.ts' },
        success: true,
        duration: 12,
        summary: '✓ read_file src/index.ts (12ms)',
      })
    );
    runner.events.finalize(toolId, {
      role: 'tool',
      title: 'tool',
      content: '✓ read_file src/index.ts (12ms)',
    });
    const assistantId = runner.events.append({
      role: 'assistant',
      content: 'Done.',
      live: true,
    });
    runner.events.finalize(assistantId);

    const fullFrame = runner.renderFullFrame();
    const rows = fullFrame.rows
      .map(row => row.map(cell => (cell.width === 0 ? '' : cell.char)).join(''))
      .join('\n');
    expect(rows).toContain('✓ read_file src/index.ts (12ms)');
    expect(rows).toContain('Done.');
    expect(rows.indexOf('✓ read_file')).toBeLessThan(rows.indexOf('Done.'));
    expect(runner.getState().runtimeToolEvents).toEqual([
      {
        type: 'started',
        callId: 'call-1',
        name: 'read_file',
        args: { path: 'src/index.ts' },
        sequence: 1,
      },
      {
        type: 'finished',
        callId: 'call-1',
        name: 'read_file',
        args: { path: 'src/index.ts' },
        success: true,
        duration: 12,
        summary: '✓ read_file src/index.ts (12ms)',
        sequence: 1,
      },
    ]);
    expect(runner.getState().transcript.map(entry => entry.id)).toEqual([toolId, assistantId]);
  });

  it('navigates session picker overlay and submits the selected row with empty Enter', () => {
    const { output } = createOutput();
    const submitted: string[] = [];
    const runner = new TuiRunner({
      output,
      width: 64,
      height: 12,
      onSubmit: input => {
        submitted.push(input);
      },
    });

    runner.events.showSessionPicker({
      title: 'Pick a Session',
      maxVisibleItems: 3,
      sessions: Array.from({ length: 5 }, (_, index) => ({
        id: `session-${index}`,
        projectPath: '/tmp/project',
        model: 'glm-5',
        startTime: index,
        tokenCount: 0,
        cost: 0,
        messageCount: 1,
      })),
    });

    runner.feedInput(Buffer.from('\x1b[B\x1b[B\r'));

    expect(runner.getState().overlay).toMatchObject({ type: 'sessions', selectedIndex: 2 });
    expect(submitted).toEqual(['']);
  });

  it('ignores permanent approval shortcuts while awaiting a tool decision', () => {
    const { output } = createOutput();
    const onPermissionDecision = jest.fn();
    const runner = new TuiRunner({ output, width: 64, height: 12, onPermissionDecision });

    runner.events.showPermissionRequest!({
      id: 'permission-1',
      name: 'exec_command',
      args: { command: 'npm publish --dry-run' },
      reason: 'requires confirmation',
    });
    runner.feedInput(Buffer.from('p'));
    runner.feedInput(Buffer.from('g'));

    expect(onPermissionDecision).not.toHaveBeenCalled();
    expect(runner.getState().overlay?.type).toBe('permission');

    runner.feedInput(Buffer.from('y'));
    expect(onPermissionDecision).toHaveBeenCalledWith('permission-1', true, 'once');
    expect(runner.getState().overlay).toBeNull();
  });

  it('resizes the live frame on resize', () => {
    const { output } = createOutput();
    const runner = new TuiRunner({ output, width: 30, height: 8 });

    runner.feedInput(Buffer.from('resize me'));
    runner.resize(44, 12);

    runner.getScheduler().flush();
    expect(runner.getLastFrame()).toMatchObject({ width: 44, height: 12 });
  });

  it('opens the slash command overlay and completes with Tab', () => {
    const { output } = createOutput();
    const runner = new TuiRunner({ output, width: 72, height: 12 });

    runner.feedInput(Buffer.from('/sta'));

    expect(runner.getState().overlay).toMatchObject({ type: 'commands' });
    const frame = runner.renderFullFrame();
    const rows = frame.rows
      .map(row => row.map(cell => (cell.width === 0 ? '' : cell.char)).join(''))
      .join('\n');
    expect(rows).toContain('› /status');

    runner.feedInput(Buffer.from('\t'));

    expect(runner.getState().prompt.value).toBe('/status');
    expect(runner.getState().overlay).toBeNull();
  });

  it('submits an exact slash command on Enter even while the overlay is visible', () => {
    const { output } = createOutput();
    const submitted: string[] = [];
    const runner = new TuiRunner({
      output,
      width: 72,
      height: 12,
      onSubmit: input => {
        submitted.push(input);
      },
    });

    runner.feedInput(Buffer.from('/resume\r'));

    expect(submitted).toEqual(['/resume']);
    expect(runner.getState().prompt.value).toBe('');
  });

  it('keeps a rejected command in the composer with its picker closed', () => {
    const { output } = createOutput();
    const onSubmit = jest.fn(() => false);
    const runner = new TuiRunner({ output, width: 72, height: 12, onSubmit });

    runner.feedInput(Buffer.from('/resume\r'));

    expect(onSubmit).toHaveBeenCalledWith('/resume');
    expect(runner.getState().prompt).toEqual({ value: '/resume', cursor: 7 });
    expect(runner.getState().overlay).toBeNull();
  });

  it('completes the name without rewriting arguments or queuing a slash command', () => {
    const { output } = createOutput();
    const onQueueSubmit = jest.fn();
    const onSubmit = jest.fn();
    const runner = new TuiRunner({ output, width: 72, height: 12, onSubmit, onQueueSubmit });
    runner.events.setProcessing(true);

    runner.feedInput(Buffer.from('/resum  abc'));
    runner.feedInput(Buffer.from('\t'));
    expect(onQueueSubmit).not.toHaveBeenCalled();
    expect(runner.getState().overlay).toBeNull();
    runner.feedInput(Buffer.from('\x1b[D'.repeat(5)));
    expect(runner.getState().overlay).toMatchObject({
      type: 'commands',
      items: [expect.objectContaining({ label: '/resume' })],
    });
    runner.feedInput(Buffer.from('\t'));
    expect(runner.getState().prompt).toEqual({ value: '/resume  abc', cursor: 7 });
    expect(runner.getState().overlay).toBeNull();
    runner.feedInput(Buffer.from('\r'));
    expect(onSubmit).toHaveBeenCalledWith('/resume  abc');
    runner.events.setProcessing(false);
  });

  it('keeps an absolute path out of the slash menu and never submits a bare slash', () => {
    const { output } = createOutput();
    const onSubmit = jest.fn();
    const runner = new TuiRunner({ output, width: 40, height: 8, onSubmit });
    runner.feedInput(Buffer.from('/\r'));
    expect(onSubmit).not.toHaveBeenCalled();
    runner.feedInput(Buffer.from('Users/hope/project.ts'));
    expect(runner.getState().overlay).toBeNull();
    runner.feedInput(Buffer.from('\r'));
    expect(onSubmit).toHaveBeenCalledWith('/Users/hope/project.ts');
  });

  it('opens shortcuts without inserting ? into the prompt', () => {
    const { output } = createOutput();
    const runner = new TuiRunner({ output, width: 72, height: 12 });

    runner.feedInput(Buffer.from('?'));

    expect(runner.getState().prompt.value).toBe('');
    expect(runner.getState().overlay).toEqual({ type: 'shortcuts' });
    const shortcutFrame = runner.renderFullFrame();
    const shortcutRows = shortcutFrame.rows
      .map(row => row.map(cell => (cell.width === 0 ? '' : cell.char)).join(''))
      .join('\n');
    expect(shortcutRows).toContain('Shortcuts');
  });

  it('opens the file picker and completes the active @ token', () => {
    const dir = mkdtempSync(join(tmpdir(), 'orion-code-tui-runner-'));
    try {
      mkdirSync(join(dir, 'src'));
      writeFileSync(join(dir, 'src', 'cli.ts'), '');
      const { output } = createOutput();
      const runner = new TuiRunner({ output, width: 72, height: 12, cwd: dir });

      runner.feedInput(Buffer.from('open @src/c'));

      expect(runner.getState().overlay).toMatchObject({ type: 'files' });
      const fileFrame = runner.renderFullFrame();
      const fileRows = fileFrame.rows
        .map(row => row.map(cell => (cell.width === 0 ? '' : cell.char)).join(''))
        .join('\n');
      expect(fileRows).toContain('file src/cli.ts');

      runner.feedInput(Buffer.from('\t'));

      expect(runner.getState().prompt.value).toBe('open @src/cli.ts ');
      expect(runner.getState().overlay).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // --- 切片2: prompt / input edge cases ---

  it('keeps long prompt value intact in state even when truncated in viewport', () => {
    const { output } = createOutput();
    const runner = new TuiRunner({ output, width: 30, height: 10 });
    const long = 'A'.repeat(200);
    runner.feedInput(Buffer.from(long));
    // State must hold full value
    expect(runner.getState().prompt.value).toBe(long);
    // Render full frame and check viewport truncation
    const frame = runner.renderFullFrame();
    const rows = frame.rows.map(row =>
      row.map(cell => (cell.width === 0 ? '' : cell.char)).join('')
    );
    // Prompt box borders are intact
    expect(rows.join('\n')).toContain('┌');
    expect(rows.join('\n')).toContain('└');
    // Status row is still present
    expect(rows.join('\n')).toContain('BUILD');
  });

  it('does not leak paste content past submit', () => {
    const { output } = createOutput();
    const runner = new TuiRunner({ output, width: 72, height: 12 });

    runner.feedInput(Buffer.from('line1\nline2\nline3'));
    // Paste should NOT auto-submit; prompt holds the full value
    expect(runner.getState().prompt.value).toBe('line1\nline2\nline3');

    // Submit clears the prompt
    runner.feedInput(Buffer.from('\r'));
    expect(runner.getState().prompt.value).toBe('');
    expect(runner.getState().overlay).toBeNull();
  });

  it('handles rapid emoji input without corrupting cursor', () => {
    const { output } = createOutput();
    const runner = new TuiRunner({ output, width: 72, height: 12 });
    const emoji = '👋🌍🚀';
    runner.feedInput(Buffer.from(emoji));
    expect(runner.getState().prompt.value).toBe(emoji);
    expect(runner.getState().prompt.cursor).toBe(emoji.length);

    // Backspace through emojis one by one
    runner.feedInput(Buffer.from('\x7f'));
    expect(runner.getState().prompt.value).toBe('👋🌍');
    runner.feedInput(Buffer.from('\x7f'));
    expect(runner.getState().prompt.value).toBe('👋');
    runner.feedInput(Buffer.from('\x7f'));
    expect(runner.getState().prompt.value).toBe('');
  });

  it('does not collapse status line when prompt is long', () => {
    const { output } = createOutput();
    const runner = new TuiRunner({ output, width: 40, height: 8 });
    runner.events.setStatus('model=gpt-4o  ctx=85%');
    runner.feedInput(
      Buffer.from('This is a relatively long prompt that should not break the status line at all')
    );
    const frame = runner.renderFullFrame();
    const rows = frame.rows
      .map(row => row.map(cell => (cell.width === 0 ? '' : cell.char)).join(''))
      .join('\n');
    expect(rows).toContain('model=gpt-4o');
    expect(rows).toContain('┌');
    expect(rows).toContain('│ ›');
    expect(rows).toContain('└');
  });

  // --- 切片4: overlay / picker integrity ---

  it('dismisses command picker on Escape and reopens only after the token changes', () => {
    const { output } = createOutput();
    const runner = new TuiRunner({ output, width: 72, height: 12 });
    jest.useFakeTimers();
    try {
      runner.events.append({ role: 'assistant', content: 'Prior reply' });
      const transcript = runner.getState().transcript;
      runner.feedInput(Buffer.from('/resum'));
      expect(runner.getState().overlay).toMatchObject({ type: 'commands' });
      runner.feedInput(Buffer.from('\x1b'));
      jest.advanceTimersByTime(75);
      expect(runner.getState().overlay).toBeNull();
      expect(runner.getState().prompt.value).toBe('/resum');
      expect(runner.getState().transcript).toBe(transcript);

      runner.feedInput(Buffer.from('\x1b[D\x1b[C'));
      expect(runner.getState().overlay).toBeNull();
      runner.feedInput(Buffer.from('e'));
      expect(runner.getState().overlay).toMatchObject({ type: 'commands', query: 'resume' });
    } finally {
      jest.useRealTimers();
    }
  });

  it('dismisses shortcuts overlay on Escape without inserting ?', () => {
    const { output } = createOutput();
    const runner = new TuiRunner({ output, width: 72, height: 12 });

    runner.feedInput(Buffer.from('?'));
    expect(runner.getState().overlay).toEqual({ type: 'shortcuts' });

    // Escape dismisses the overlay, any trailing text goes into prompt
    runner.feedInput(Buffer.from('\x1ba')); // Escape + 'a' → close overlay, prompt='a'
    expect(runner.getState().overlay).toBeNull();
    // Trailing char enters prompt (acceptable beta behavior)
    expect(runner.getState().prompt.value).toBe('a');
  });

  it('dismisses permission overlay on Escape (deny)', () => {
    const { output } = createOutput();
    const decisions: Array<{ requestId: string; approved: boolean }> = [];
    const runner = new TuiRunner({
      output,
      width: 72,
      height: 12,
      onPermissionDecision: (requestId, approved) => {
        decisions.push({ requestId, approved });
      },
    });

    runner.events.showPermissionRequest?.({
      id: 'perm-esc',
      name: 'exec_command',
      args: { command: 'rm -rf /tmp' },
      reason: 'dangerous',
    });

    runner.feedInput(Buffer.from('\x1bX')); // Escape dismisses permission (deny), trailing char ignored

    expect(decisions).toEqual([{ requestId: 'perm-esc', approved: false }]);
    expect(runner.getState().overlay).toBeNull();
  });

  it('confirms permission on Enter when Allow is selected (index 0)', () => {
    const { output } = createOutput();
    const decisions: Array<{ requestId: string; approved: boolean }> = [];
    const runner = new TuiRunner({
      output,
      width: 72,
      height: 12,
      onPermissionDecision: (requestId, approved) => {
        decisions.push({ requestId, approved });
      },
    });

    runner.events.showPermissionRequest?.({
      id: 'perm-enter',
      name: 'read_file',
      args: { path: 'src/index.ts' },
    });

    // Default selected index is 0 (Allow)
    runner.feedInput(Buffer.from('\r'));

    expect(decisions).toEqual([{ requestId: 'perm-enter', approved: true }]);
    expect(runner.getState().overlay).toBeNull();
  });

  it('selects deny using the tool decision picker', () => {
    const { output } = createOutput();
    const onPermissionDecision = jest.fn();
    const runner = new TuiRunner({ output, width: 72, height: 14, onPermissionDecision });

    runner.events.showPermissionRequest?.({ id: 'deny', name: 'exec_command', args: {} });
    runner.feedInput(Buffer.from('\x1b[B\r'));

    expect(onPermissionDecision).toHaveBeenCalledWith('deny', false, 'once');
  });

  it('does not insert text into prompt while permission overlay is active (except y/n)', () => {
    const { output } = createOutput();
    const runner = new TuiRunner({
      output,
      width: 72,
      height: 12,
    });

    runner.events.showPermissionRequest?.({
      id: 'perm-text',
      name: 'exec_command',
      args: { command: 'ls' },
    });

    // Type random text — should be ignored
    runner.feedInput(Buffer.from('abc'));
    expect(runner.getState().prompt.value).toBe('');
    expect(runner.getState().overlay).toMatchObject({ type: 'permission' });
  });

  it('ignores prompt editing keys while permission is pending', () => {
    const { output } = createOutput();
    const decisions: Array<{ requestId: string; approved: boolean }> = [];
    const runner = new TuiRunner({
      output,
      width: 72,
      height: 12,
      onPermissionDecision: (requestId, approved) => {
        decisions.push({ requestId, approved });
      },
    });

    runner.events.showPermissionRequest?.({
      id: 'perm-edit-key',
      name: 'exec_command',
      args: { command: 'npm publish' },
    });

    runner.feedInput(Buffer.from('\x15'));
    runner.feedInput(Buffer.from('\x17'));

    expect(decisions).toEqual([]);
    expect(runner.getState().overlay).toMatchObject({ type: 'permission' });
    runner.feedInput(Buffer.from('n'));
    expect(decisions).toEqual([{ requestId: 'perm-edit-key', approved: false }]);
  });

  it('keeps the TUI alive when submission throws synchronously', () => {
    const { output } = createOutput();
    const runner = new TuiRunner({
      output,
      width: 72,
      height: 12,
      onSubmit: () => {
        throw new Error('submit failed');
      },
    });

    expect(() => {
      runner.feedInput(Buffer.from('hello\r'));
    }).not.toThrow();
    expect(runner.getState().transcript.at(-1)).toMatchObject({
      role: 'error',
      content: 'Input submission failed.',
    });
  });

  it('keeps session picker row labels and selection stable on pageup/pagedown', () => {
    const { output } = createOutput();
    const runner = new TuiRunner({ output, width: 72, height: 20 });
    const sessions: SessionMeta[] = Array.from({ length: 20 }, (_, i) => ({
      id: `session-${String(i).padStart(2, '0')}-aaaa-bbbb-cccc-eeee`,
      projectPath: `/tmp/p${i}`,
      model: 'gpt-4o',
      startTime: i,
      tokenCount: 0,
      cost: 0,
      messageCount: i,
      historySizeBytes: i * 2048,
      name: `task-${i}`,
    }));

    runner.events.showSessionPicker({ title: 'Resume', sessions, maxVisibleItems: 6 });

    // PageDown moves selection forward
    runner.feedInput(Buffer.from('\x1b[6~')); // PageDown
    const afterDown = runner.getState().overlay;
    expect(afterDown && 'selectedIndex' in afterDown && afterDown.selectedIndex).toBeGreaterThan(0);

    // PageUp moves selection backward
    runner.feedInput(Buffer.from('\x1b[5~')); // PageUp
    // Should clamp to 0
    const afterUp = runner.getState().overlay;
    expect(afterUp && 'selectedIndex' in afterUp && afterUp.selectedIndex).toBe(0);
  });

  // --- 切片3: tool timeline ---

  it('records multiple tool events preserving sequence order', () => {
    const { output } = createOutput();
    const runner = new TuiRunner({ output, width: 72, height: 12 });

    const ev1 = makeToolStartedEvent({
      callId: 'call-x',
      name: 'list_files',
      args: {},
      sequence: 1,
    });
    const ev2 = makeToolFinishedEvent({
      callId: 'call-x',
      name: 'list_files',
      args: {},
      success: true,
      duration: 5,
      sequence: 1,
    });
    const ev3 = makeToolStartedEvent({
      callId: 'call-y',
      name: 'grep',
      args: { pattern: 'TODO' },
      sequence: 2,
    });
    const ev4 = makeToolFinishedEvent({
      callId: 'call-y',
      name: 'grep',
      args: { pattern: 'TODO' },
      success: false,
      duration: 34,
      error: 'not found',
      sequence: 2,
    });

    runner.events.toolStarted?.(ev1);
    runner.events.toolFinished?.(ev2);
    runner.events.toolStarted?.(ev3);
    runner.events.toolFinished?.(ev4);

    const events = runner.getState().runtimeToolEvents;
    expect(events).toHaveLength(4);
    expect(events[0]).toMatchObject({ type: 'started', sequence: 1, name: 'list_files' });
    expect(events[1]).toMatchObject({ type: 'finished', sequence: 1, success: true });
    expect(events[2]).toMatchObject({ type: 'started', sequence: 2, name: 'grep' });
    expect(events[3]).toMatchObject({
      type: 'finished',
      sequence: 2,
      success: false,
      error: 'not found',
    });
  });

  it('keeps runtimeToolEvents separate from transcript entries (no cross-contamination)', () => {
    const { output } = createOutput();
    const runner = new TuiRunner({ output, width: 72, height: 12 });

    runner.events.append({ role: 'assistant', content: 'Hello' });
    runner.events.toolStarted?.(
      makeToolStartedEvent({ callId: 'c1', name: 'read_file', args: {} })
    );

    // Verifies tool events don't appear in transcript and vice versa
    expect(runner.getState().runtimeToolEvents).toHaveLength(1);
    expect(runner.getState().runtimeToolEvents[0]).toMatchObject({ type: 'started', sequence: 1 });
    const transcriptText = runner
      .getState()
      .transcript.map(e => e.content)
      .join('\n');
    expect(transcriptText).toContain('Hello');
  });

  // --- v0.2.19 completion: Ctrl+U/Ctrl+W/Home/End/arrow keys ---

  it('clears prompt and closes overlay on Ctrl+U', () => {
    const { output } = createOutput();
    const runner = new TuiRunner({ output, width: 72, height: 12 });

    // Type some text
    runner.feedInput(Buffer.from('some text'));
    expect(runner.getState().prompt.value).toBe('some text');

    // Ctrl+U should clear the prompt (overlay closure tested when overlay is active)
    runner.feedInput(Buffer.from('\x15'));
    expect(runner.getState().prompt.value).toBe('');
    expect(runner.getState().prompt.cursor).toBe(0);

    // Also verify overlay closure: open shortcuts with empty prompt, then Ctrl+U
    runner.feedInput(Buffer.from('?'));
    expect(runner.getState().overlay).toEqual({ type: 'shortcuts' });

    // Ctrl+U clears the (already empty) prompt and closes overlay
    runner.feedInput(Buffer.from('\x15'));
    expect(runner.getState().overlay).toBeNull();
  });

  it('deletes word before cursor on Ctrl+W', () => {
    const { output } = createOutput();
    const runner = new TuiRunner({ output, width: 72, height: 12 });

    runner.feedInput(Buffer.from('hello world test'));
    // Cursor is at end; Ctrl+W should delete " test" (word + trailing whitespace)
    runner.feedInput(Buffer.from('\x17'));
    expect(runner.getState().prompt.value).toBe('hello world');
    expect(runner.getState().prompt.cursor).toBe('hello world'.length);

    // Another Ctrl+W should delete " world"
    runner.feedInput(Buffer.from('\x17'));
    expect(runner.getState().prompt.value).toBe('hello');
  });

  it('moves cursor to start on Home key', () => {
    const { output } = createOutput();
    const runner = new TuiRunner({ output, width: 72, height: 12 });

    runner.feedInput(Buffer.from('hello world'));
    expect(runner.getState().prompt.cursor).toBe('hello world'.length);

    // Home key: \x1b[H
    runner.feedInput(Buffer.from('\x1b[H'));
    expect(runner.getState().prompt.cursor).toBe(0);
    expect(runner.getState().prompt.value).toBe('hello world');
  });

  it('moves cursor to end on End key', () => {
    const { output } = createOutput();
    const runner = new TuiRunner({ output, width: 72, height: 12 });

    runner.feedInput(Buffer.from('hello world'));
    // Move to start first
    runner.feedInput(Buffer.from('\x1b[H'));
    expect(runner.getState().prompt.cursor).toBe(0);

    // End key: \x1b[F
    runner.feedInput(Buffer.from('\x1b[F'));
    expect(runner.getState().prompt.cursor).toBe('hello world'.length);
  });

  it('moves cursor left and right by grapheme boundaries', () => {
    const { output } = createOutput();
    const runner = new TuiRunner({ output, width: 72, height: 12 });

    runner.feedInput(Buffer.from('👋🌍🚀'));
    expect(runner.getState().prompt.cursor).toBe('👋🌍🚀'.length);

    // Left arrow moves cursor back one grapheme
    runner.feedInput(Buffer.from('\x1b[D'));
    expect(runner.getState().prompt.cursor).toBe('👋🌍'.length);

    runner.feedInput(Buffer.from('\x1b[D'));
    expect(runner.getState().prompt.cursor).toBe('👋'.length);

    // Right arrow moves cursor forward one grapheme
    runner.feedInput(Buffer.from('\x1b[C'));
    expect(runner.getState().prompt.cursor).toBe('👋🌍'.length);
  });

  it('handles Home key variant \\x1b[1~', () => {
    const { output } = createOutput();
    const runner = new TuiRunner({ output, width: 72, height: 12 });

    runner.feedInput(Buffer.from('abc'));
    runner.feedInput(Buffer.from('\x1b[1~'));
    expect(runner.getState().prompt.cursor).toBe(0);
  });

  it('handles End key variant \\x1b[4~', () => {
    const { output } = createOutput();
    const runner = new TuiRunner({ output, width: 72, height: 12 });

    runner.feedInput(Buffer.from('abc'));
    runner.feedInput(Buffer.from('\x1b[H')); // Home
    runner.feedInput(Buffer.from('\x1b[4~')); // End
    expect(runner.getState().prompt.cursor).toBe(3);
  });

  // --- v0.2.19 completion: edit preview overlay ---

  it('navigates edit preview overlay with arrows and dismisses on Enter', () => {
    const { output } = createOutput();
    const runner = new TuiRunner({ output, width: 72, height: 12 });

    runner.events.showEditPreview?.({
      path: 'src/index.ts',
      newString: 'new-value',
      kind: 'exact',
      candidates: [
        {
          index: 0,
          line: 10,
          match: 'old-value',
          contextBefore: 'const x = ',
          contextAfter: ';',
          isReplaceAll: false,
        },
        {
          index: 1,
          line: 20,
          match: 'old-value',
          contextBefore: 'const y = ',
          contextAfter: ';',
          isReplaceAll: false,
        },
      ],
    });

    expect(runner.getState().overlay).toMatchObject({ type: 'edit', selectedIndex: 0 });

    // Down arrow moves to next candidate
    runner.feedInput(Buffer.from('\x1b[B'));
    expect(runner.getState().overlay).toMatchObject({ type: 'edit', selectedIndex: 1 });

    // Up arrow moves back
    runner.feedInput(Buffer.from('\x1b[A'));
    expect(runner.getState().overlay).toMatchObject({ type: 'edit', selectedIndex: 0 });

    // Enter closes the overlay
    runner.feedInput(Buffer.from('\r'));
    expect(runner.getState().overlay).toBeNull();
  });

  it('dismisses edit preview overlay on Escape', () => {
    const { output } = createOutput();
    const runner = new TuiRunner({ output, width: 72, height: 12 });

    runner.events.showEditPreview?.({
      path: 'src/main.ts',
      newString: 'updated',
      kind: 'fuzzy',
      candidates: [
        {
          index: 0,
          line: 5,
          match: 'old',
          contextBefore: 'return ',
          contextAfter: ';',
          isReplaceAll: false,
        },
      ],
    });

    expect(runner.getState().overlay).toMatchObject({ type: 'edit' });

    // Escape + trailing char: Esc closes overlay, trailing char enters prompt
    runner.feedInput(Buffer.from('\x1bX'));
    expect(runner.getState().overlay).toBeNull();
  });

  it('navigates edit preview with Tab and PageUp/PageDown', () => {
    const { output } = createOutput();
    const runner = new TuiRunner({ output, width: 72, height: 12 });

    const candidates = Array.from({ length: 5 }, (_, i) => ({
      index: i,
      line: (i + 1) * 10,
      match: 'target',
      contextBefore: `line ${(i + 1) * 10}: `,
      contextAfter: ';',
      isReplaceAll: false,
    }));

    runner.events.showEditPreview?.({
      path: 'src/app.ts',
      newString: 'replacement',
      kind: 'exact',
      candidates,
    });

    // Tab moves selection forward
    runner.feedInput(Buffer.from('\t'));
    expect(runner.getState().overlay).toMatchObject({ type: 'edit', selectedIndex: 1 });

    // PageDown moves by 10 (clamped to max)
    runner.feedInput(Buffer.from('\x1b[6~'));
    expect(runner.getState().overlay).toMatchObject({ type: 'edit', selectedIndex: 4 });

    // PageUp moves back by 10 (clamped to 0)
    runner.feedInput(Buffer.from('\x1b[5~'));
    expect(runner.getState().overlay).toMatchObject({ type: 'edit', selectedIndex: 0 });
  });

  // --- v0.2.22: surface integration tests ---

  it('folds finalized Thinking and reflows its selectable history after resizing', async () => {
    const out = new MemoryOutput();
    const surface = new TerminalViewport({ output: out });
    await surface.mount();
    const runner = new TuiRunner({ output: out, width: 80, height: 24, surface });
    runner.events.append({ role: 'user', content: 'Earlier turn' });
    runner.events.append({ role: 'assistant', title: 'reasoning', content: 'EARLIER-THINKING' });
    runner.events.append({ role: 'user', content: 'Latest turn' });
    const content =
      'REASONING-START 检查配置和构建结果。\n' +
      'Check the configuration, dependencies and test results. '.repeat(5) +
      '\nREASONING-END';
    const id = runner.events.append({ role: 'assistant', title: 'reasoning', content, live: true });
    runner.getScheduler().flush();
    await surface.whenIdle();
    expect(runner.getVisibleRows().join('\n')).not.toContain('REASONING-END');
    runner.events.finalize(id);
    runner.events.append({ role: 'assistant', content: 'Final answer' });
    runner.getScheduler().flush();
    await runner.waitForModalSurface();
    expect(runner.getState().transcript).toHaveLength(5);
    expect(out.text()).toContain('▸ Thinking');
    expect(out.text()).not.toContain('REASONING-END');

    const screen = () => renderFrameRows(runner.renderFullFrame()).join('\n');
    const measuredLines = () => {
      const rows = renderFrameRows(runner.renderFullFrame());
      return (
        rows.findIndex(row => row.includes('REASONING-END')) -
        rows.findIndex(row => row.includes('REASONING-START'))
      );
    };
    runner.feedInput('还未发送🙂');
    runner.feedInput('\x0f');
    await runner.waitForModalSurface();
    runner.feedInput('\t');
    expect(screen()).toContain('Latest turn');
    expect(screen()).not.toContain('REASONING-START');
    runner.feedInput('\r');
    expect(screen()).toContain('REASONING-END');
    const wideLines = measuredLines();
    runner.resize(33, 24);
    expect(screen()).toContain('REASONING-END');
    expect(measuredLines()).toBeGreaterThan(wideLines);
    runner.resize(100, 24);
    expect(measuredLines()).toBeLessThan(wideLines);

    runner.resize(33, 8);
    expect(screen()).not.toContain('REASONING-END');
    for (let index = 0; index < 12; index += 1) runner.feedInput('\x1b[6~');
    expect(screen()).toContain('REASONING-END');
    runner.feedInput('\r');
    expect(screen()).not.toContain('REASONING-END');
    runner.feedInput('\x1b[A\r');
    expect(screen()).toContain('EARLIER-THINKING');
    runner.feedInput('q');
    await runner.waitForModalSurface();
    expect(runner.getState().prompt.value).toBe('还未发送🙂');

    runner.events.replaceTranscript([
      { id: 'restored-user', role: 'user', content: 'Restored turn' },
      {
        id: 'restored-thinking',
        role: 'assistant',
        title: 'reasoning',
        content: 'RESTORED-THINKING',
      },
    ]);
    await runner.waitForModalSurface();
    runner.feedInput('\x0f');
    await runner.waitForModalSurface();
    runner.feedInput('\t\r');
    expect(screen()).toContain('RESTORED-THINKING');
    expect(screen()).not.toContain('Latest turn');
    runner.feedInput('q');
    await runner.waitForModalSurface();
    runner.stop();
    await surface.unmount();
  });

  it('browses a single retained transcript with Ctrl+T, paging, and split SGR wheel reports', () => {
    const { output } = createOutput();
    const runner = new TuiRunner({ output, width: 75, height: 12 });
    for (let index = 0; index < 40; index += 1) {
      runner.events.append({ role: 'assistant', content: `MESSAGE-${index}` });
    }
    runner.feedInput('中文草稿🙂\x1b[D');
    const draft = runner.getState().prompt;
    const screen = () => renderFrameRows(runner.renderFullFrame()).join('\n');
    expect(screen()).toContain('MESSAGE-39');
    runner.feedInput('\x1b[5~');
    expect(screen()).not.toContain('MESSAGE-39');
    runner.feedInput('\x14');
    expect(screen()).toContain('Transcript');
    expect(screen()).toContain('MESSAGE-39');
    runner.feedInput('\x1b[<6');
    runner.feedInput('4;10;4M');
    expect(screen()).not.toContain('MESSAGE-39');
    runner.feedInput('\x1b[H');
    expect(screen()).toContain('MESSAGE-0');
    runner.feedInput('\x1b[F');
    expect(screen()).toContain('MESSAGE-39');
    runner.feedInput('\x14');
    expect(screen()).not.toContain('Transcript');
    expect(screen()).not.toContain('MESSAGE-39');
    expect(runner.getState().prompt).toEqual(draft);
    runner.feedInput('\x1b[6~');
    expect(screen()).toContain('MESSAGE-39');
    runner.stop();
  });

  it('gives a permission decision focus even when viewing tool or transcript history', () => {
    const { output } = createOutput();
    const decide = jest.fn();
    const runner = new TuiRunner({ output, width: 75, height: 16, onPermissionDecision: decide });
    runner.feedInput('unsent draft');
    for (const viewKey of ['\x14', '\x0f']) {
      runner.feedInput(viewKey);
      runner.dispatch({
        type: 'showPermissionRequest',
        request: {
          id: 'permission-1',
          name: 'test-tool',
          args: {},
          reason: 'Verify focus',
        },
      });
      expect(runner.getState().inspector).toBeNull();
      runner.feedInput('y');
      expect(runner.getState().overlay).toBeNull();
      expect(runner.getState().prompt.value).toBe('unsent draft');
    }
    expect(decide).toHaveBeenCalledTimes(2);
    runner.stop();
  });

  it.each(['normal', 'legacy buffer'] as const)(
    'keeps only finalized history after repeated resizes in the %s',
    async mode => {
      const terminal = new Terminal({
        cols: 110,
        rows: 24,
        scrollback: 256,
        allowProposedApi: true,
        ...(mode === 'legacy buffer' && { windowsPty: { backend: 'winpty', buildNumber: 19044 } }),
      });
      const write = (text: string) => new Promise<void>(resolve => terminal.write(text, resolve));
      const output = new MemoryOutput();
      jest.spyOn(output, 'write').mockImplementation(chunk => {
        terminal.write(chunk);
        return true;
      });
      const surface = new TerminalViewport({ output });
      await write('BEFORE-ORION\r\n');
      await surface.mount();
      const runner = new TuiRunner({ output, width: 110, height: 24, surface, motion: 'off' });
      runner.events.setProcessing(true);
      const thinking = runner.events.append({
        role: 'assistant',
        title: 'reasoning',
        content: 'LIVE-THINKING',
        live: true,
      });
      const response = runner.events.append({
        role: 'assistant',
        content: 'LIVE-ANSWER',
        live: true,
      });
      runner.feedInput('仅草稿🙂');
      for (const [width, height] of [
        [52, 24],
        [10, 4],
        [90, 19],
        [25, 24],
        [110, 24],
      ]) {
        terminal.resize(width, height);
        runner.resize(width, height);
        runner.events.update(thinking, { content: 'LIVE-THINKING '.repeat(12) + width });
        await runner.waitForModalSurface();
        await write('');
        expect(terminal.buffer.active.type).toBe('alternate');
        expect(terminal.buffer.active.length).toBe(height);
      }
      runner.events.finalize(thinking);
      runner.events.finalize(response, { content: 'FINAL-ANSWER 中文 ✅' });
      runner.events.setProcessing(false);
      await runner.waitForModalSurface();
      expect(runner.getState().transcript).toHaveLength(2);
      runner.stop();
      await surface.unmount(runner.completedHistoryRows());
      await write('');
      const primary = terminal.buffer.active;
      const history = Array.from({ length: primary.length }, (_, index) =>
        primary.getLine(index)?.translateToString(true)
      ).join('\n');
      expect(primary.type).toBe('normal');
      expect(history).toContain('BEFORE-ORION');
      expect(history.match(/Thinking/gu)).toHaveLength(1);
      expect(history.match(/FINAL-ANSWER/gu)).toHaveLength(1);
      expect(history).not.toMatch(/Working|LIVE-THINKING|LIVE-ANSWER|仅草稿/u);
      terminal.dispose();
    }
  );

  it('uses the final styled revision for both the viewport and exit replay', () => {
    const { output } = createOutput();
    const runner = new TuiRunner({ output, width: 80, height: 24 });
    const id = runner.events.append({ role: 'assistant', content: '# One', live: true });
    runner.events.update(id, { content: '# Two' });
    const liveFrame = runner.renderFullFrame();
    expect(runner.getVisibleRows().join('\n')).toContain('Two');
    expect(runner.getVisibleRows().join('\n')).not.toContain('# Two');
    expect(runner.completedHistoryRows()).toEqual([]);
    runner.events.finalize(id);
    const rows = runner.completedHistoryRows();
    const text = rows
      .flat()
      .map(span => span.text)
      .join('');
    expect(text).toContain('Two');
    expect(text).not.toContain('One');
    expect(rows.flat().some(span => span.text.includes('Two') && span.style?.bold)).toBe(true);
    expect(transcriptRowsFromFrame(liveFrame, rows.length)).toEqual(
      rows.map(row => row.map(span => ({ text: span.text, style: span.style ?? {} })))
    );
    runner.stop();
  });

  it('uses the same grapheme-aware multi-span user rows in the viewport and replay', () => {
    const { output } = createOutput();
    const runner = new TuiRunner({ output, width: 40, height: 12 });
    const id = runner.events.append({
      role: 'user',
      content: '你好 👨‍👩‍👧 multi-span question that wraps',
      live: true,
    });
    const frame = runner.renderFullFrame();
    runner.events.finalize(id);
    const rows = runner.completedHistoryRows();
    expect(rows.length).toBeGreaterThan(1);
    expect(transcriptRowsFromFrame(frame, rows.length)).toEqual(
      rows.map(row => row.map(span => ({ text: span.text, style: span.style ?? {} })))
    );
    runner.stop();
  });
});
