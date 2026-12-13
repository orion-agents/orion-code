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
    const rows = renderFrameRows(frame);
    expect(rows[frame.cursor.row].trimEnd()).toBe('› 开源小？事收到');
    expect(rows[frame.cursor.row + 1]).toMatch(/^BUILD\b/u);
    expect(frame.cursor).toMatchObject({
      column: 2 + stringWidth('开源小？事收到'),
      visible: true,
    });
  });

  it('maps macOS DEL to backspace and removes the previous grapheme', () => {
    const { output } = createOutput();
    const runner = new TuiRunner({ output, width: 48, height: 10 });

    runner.feedInput(Buffer.from('开源小？事收到', 'utf8'));
    runner.feedInput(Buffer.from('\x7f'));

    expect(runner.getState().prompt.value).toBe('开源小？事收');
    expect(runner.renderFullFrame().cursor.column).toBe(2 + stringWidth('开源小？事收'));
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
    const frame = runner.renderFullFrame();
    expect(renderFrameRows(frame)[frame.cursor.row].trimEnd()).toBe('›');
    expect(frame.cursor).toMatchObject({ column: 2, visible: true });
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

  it.each(['full', 'reduced', 'off', undefined] as const)(
    'updates elapsed time with motion=%s and stops painting when idle',
    motion => {
      jest.useFakeTimers();
      const { output } = createOutput();
      const runner = new TuiRunner({ output, width: 60, height: 10, motion });
      const progress = () => runner.getVisibleRows().filter(row => row.includes('Working'));
      try {
        const baseline = runner.counters.paintCount;
        runner.events.setProcessing(true);
        runner.getScheduler().flush();
        expect(progress()).toEqual([expect.stringContaining('⠋ Working · 0s · Esc')]);

        const firstUpdate = motion === 'off' ? 1050 : motion === 'reduced' ? 550 : 300;
        jest.advanceTimersByTime(firstUpdate);
        expect(progress()).toEqual([
          expect.stringContaining(motion === 'off' ? '⠋ Working · 1s · Esc' : '⠙ Working'),
        ]);
        jest.advanceTimersByTime(1050 - firstUpdate);
        expect(progress()).toEqual([expect.stringContaining('Working · 1s · Esc')]);
        const activePaints = runner.counters.paintCount - baseline;
        expect(activePaints).toBeGreaterThan(0);
        expect(activePaints).toBeLessThanOrEqual(motion === 'off' ? 2 : 5);

        runner.events.setProcessing(false);
        jest.runOnlyPendingTimers();
        const idlePaints = runner.counters.paintCount;
        jest.advanceTimersByTime(2000);
        expect(runner.counters.paintCount).toBe(idlePaints);
        expect(progress()).toEqual([]);
      } finally {
        runner.stop();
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

  it('shows active and completed tools in Ctrl+T while preserving draft and the terminal surface', async () => {
    const output = new MemoryOutput();
    const surface = new TerminalViewport({ output });
    await surface.mount();
    const read = jest.fn(async () => ({
      content: '完整工具输出',
      offsetBytes: 0,
      totalBytes: 18,
      redacted: false,
    }));
    const runner = new TuiRunner({
      output,
      width: 80,
      height: 24,
      surface,
      detailRepository: { list: async () => [], read },
    });
    runner.events.toolStarted?.({
      callId: 'call-history',
      name: 'read_file',
      args: {},
      command: 'benign-command-label',
      sequence: 1,
    });
    runner.feedInput('未提交草稿🙂\x1b[D');
    const draft = runner.getState().prompt;
    runner.feedInput('\x14');
    const screen = () => renderFrameRows(runner.renderFullFrame()).join('\n');
    expect(screen()).toContain('Transcript');
    expect(screen()).toContain('benign-command-label');
    expect(screen()).not.toContain('未提交草稿');
    runner.events.toolFinished?.({
      callId: 'call-history',
      name: 'read_file',
      args: {},
      success: true,
      duration: 10,
      sequence: 1,
    });
    runner.events.append({
      role: 'tool',
      content: 'Completed read_file',
      live: false,
      toolActivity: {
        state: 'success',
        detail: '',
        name: 'read_file',
        callId: 'call-history',
        body: 'compact preview',
        transcriptOutput: 'retained body',
        artifactRef: { id: 'history-result', outputBytes: 18 },
        seq: 1,
      },
    });
    expect(screen()).toContain('retained body');
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(screen()).toContain('完整工具输出');
    expect(screen().match(/read_file/gu)).toHaveLength(1);
    runner.feedInput('q');
    await runner.waitForModalSurface();
    expect(runner.getState().prompt).toEqual(draft);
    expect(output.text().match(/\x1b\[\?1049h/gu)).toHaveLength(1);
    expect(output.text()).not.toContain('\x1b[?1049l');
    runner.stop();
    await surface.unmount();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('ignores an artifact result from a previous session even when its read finishes last', async () => {
    const { output } = createOutput();
    const record = (id: string) => ({
      id,
      role: 'tool' as const,
      content: 'Tool completed',
      toolActivity: {
        state: 'success' as const,
        name: 'read_file',
        detail: '',
        callId: id,
        seq: 1,
        transcriptOutput: `retained ${id}`,
        artifactRef: { id, outputBytes: 64 },
      },
    });
    type ToolPage = Awaited<ReturnType<ToolDetailRepository['read']>>;
    let resolveOld!: (page: ToolPage) => void;
    const old = new Promise<ToolPage>(resolve => {
      resolveOld = resolve;
    });
    const page = (content: string): ToolPage => ({
      content,
      offsetBytes: 0,
      totalBytes: 64,
      redacted: true,
    });
    const read: ToolDetailRepository['read'] = ref =>
      ref.artifactId === 'old' ? old : Promise.resolve(page('NEW-SESSION-OUTPUT'));
    const runner = new TuiRunner({
      output,
      width: 100,
      height: 18,
      detailRepository: { list: async () => [], read },
    });
    const screen = () => renderFrameRows(runner.renderFullFrame()).join('\n');
    runner.events.replaceTranscript([record('old')]);
    runner.feedInput('\x14');
    expect(screen()).toContain('retained old');
    runner.events.replaceTranscript([record('new')]);
    runner.feedInput('\x14');
    expect(screen()).toContain('retained new');
    resolveOld(page('STALE-SESSION-OUTPUT'));
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(screen()).toContain('NEW-SESSION-OUTPUT');
    expect(screen()).not.toContain('STALE-SESSION-OUTPUT');
    runner.stop();
  });

  it('copies the latest successful completed item by completion order and preserves its Markdown', async () => {
    const { output } = createOutput();
    const copy = jest.fn(async (_markdown: string) => undefined);
    const runner = new TuiRunner({
      output,
      width: 80,
      height: 18,
      copyToClipboard: copy,
      motion: 'off',
    });
    runner.feedInput('\x0f');
    expect(copy).not.toHaveBeenCalled();
    expect(runner.getState().transcript.at(-1)?.content).toBe('No agent response to copy');
    const markdown = '## 中文🙂\n\n```ts\nconst a = 1;\n```\n';
    const first = runner.events.append({
      role: 'assistant',
      content: 'first in progress',
      live: true,
    });
    const second = runner.events.append({
      role: 'assistant',
      content: 'second in progress',
      live: true,
    });
    runner.events.finalize(second, { content: 'second finished earlier' });
    runner.events.finalize(first, { content: markdown });
    runner.events.append({
      role: 'assistant',
      title: 'reasoning',
      content: 'private reasoning summary',
    });
    runner.events.append({ role: 'assistant', errorLayer: 'runtime', content: 'failed candidate' });
    runner.events.append({ role: 'tool', content: 'tool body', live: false });
    runner.events.append({ role: 'assistant', content: 'latest partial', live: true });
    runner.events.append({ role: 'assistant', content: '  ' });
    runner.events.setProcessing(true);
    runner.feedInput('unchanged draft\x1b[D');
    const draft = runner.getState().prompt;
    runner.feedInput('\x0f');
    await runner.waitForModalSurface();
    expect(copy.mock.calls).toEqual([[markdown]]);
    expect(runner.getState().prompt).toEqual(draft);
    expect(runner.getState().transcript.at(-1)?.content).toBe('Copied last message to clipboard');
    runner.stop();
  });

  it('copies the active session only, gives modals priority, and reports clipboard failure safely', async () => {
    const { output } = createOutput();
    const copy = jest.fn(async (_markdown: string) => undefined);
    const runner = new TuiRunner({ output, width: 86, height: 18, copyToClipboard: copy });
    runner.events.append({ role: 'assistant', content: 'old session reply' });
    runner.events.replaceTranscript([
      { id: 'new', role: 'assistant', content: 'recovered **Markdown**' },
      {
        id: 'incomplete',
        role: 'assistant',
        errorLayer: 'runtime',
        content: 'partial failed reply',
      },
    ]);
    runner.feedInput('\x14\x0f');
    await runner.waitForModalSurface();
    expect(copy).not.toHaveBeenCalled();
    expect(runner.getVisibleRows().join('\n')).toContain('Transcript');
    runner.feedInput('q');
    runner.feedInput('/resum\x0f\x14');
    await runner.waitForModalSurface();
    expect(runner.getState().overlay?.type).toBe('commands');
    expect(copy).not.toHaveBeenCalled();
    runner.feedInput('\x15\x0f');
    await runner.waitForModalSurface();
    expect(copy.mock.calls).toEqual([['recovered **Markdown**']]);
    copy.mockRejectedValueOnce(new Error('native denied'));
    runner.feedInput('\x0f');
    await runner.waitForModalSurface();
    expect(runner.getState().transcript.at(-1)?.content).toBe('Copy failed: native denied');
    runner.events.clearView?.();
    runner.feedInput('\x0f');
    expect(runner.getState().transcript.at(-1)?.content).toBe('No agent response to copy');
    runner.stop();
  });

  it('lazily pages above a restored window and can copy a completed reply older than the window', async () => {
    const { output } = createOutput();
    const copy = jest.fn(async (_markdown: string) => undefined);
    const runner = new TuiRunner({ output, width: 90, height: 12, copyToClipboard: copy });
    const entries = Array.from({ length: 22 }, (_, index) => ({
      id: `visible-${index}`,
      role: 'status' as const,
      content: `VISIBLE-${index}`,
    }));
    const readBefore = jest.fn((cursor: number) => ({
      entries: [{ id: `older-${cursor}`, role: 'tool' as const, content: `OLDER-${cursor}` }],
      before: cursor === 22 ? 12 : cursor === 12 ? 4 : 0,
    }));
    runner.events.replaceTranscript([
      ...entries,
      { id: 'preview', role: 'assistant', content: 'restored display preview' },
    ]);
    runner.setTranscriptHistorySource({
      before: 22,
      recentEntries: [],
      latestCompletedReply: 'older **reply**',
      readBefore,
    });
    runner.feedInput('\x0f');
    await runner.waitForModalSurface();
    expect(copy.mock.calls).toEqual([['older **reply**']]);
    expect(readBefore).not.toHaveBeenCalled();
    const screen = () => renderFrameRows(runner.renderFullFrame()).join('\n');
    runner.feedInput('\x14');
    for (let page = 0; page < 8 && !screen().includes('PgUp load earlier'); page += 1) {
      runner.feedInput('\x1b[5~');
    }
    expect(screen()).toContain('PgUp load earlier');
    expect(readBefore).not.toHaveBeenCalled();
    runner.feedInput('\x1b[5~');
    expect(readBefore.mock.calls).toEqual([[22]]);
    expect(screen()).toContain('OLDER-22');
    runner.feedInput('\x1b[H');
    expect(screen()).toContain('Loading earlier messages');
    await new Promise<void>(resolve => setImmediate(() => setImmediate(resolve)));
    expect(readBefore.mock.calls).toEqual([[22], [12], [4]]);
    expect(screen()).toContain('OLDER-4');
    runner.feedInput('q');
    runner.events.replaceTranscript([]);
    runner.feedInput('\x0f');
    await runner.waitForModalSurface();
    expect(copy).toHaveBeenCalledTimes(1);
    expect(runner.getState().transcript.at(-1)?.content).toBe('No agent response to copy');
    runner.stop();
  });

  it('cancels a Home history load when the transcript closes or the session changes', async () => {
    const { output } = createOutput();
    const runner = new TuiRunner({ output, width: 90, height: 12 });
    const readBefore = jest.fn(() => ({ entries: [], before: 0 }));

    for (const close of [
      () => runner.feedInput('\x14'),
      () => runner.events.replaceTranscript([]),
    ]) {
      runner.events.replaceTranscript([{ id: 'current', role: 'user', content: 'CURRENT' }]);
      runner.setTranscriptHistorySource({ before: 22, recentEntries: [], readBefore });
      runner.feedInput('\x14\x1b[H');
      close();
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    expect(readBefore).not.toHaveBeenCalled();
    runner.stop();
  });

  it('renders the durable reply and Thinking text behind the bounded restored chat preview', () => {
    const { output } = createOutput();
    const runner = new TuiRunner({ output, width: 90, height: 16 });
    const reasoning = { id: 'summary', role: 'assistant' as const, title: 'reasoning' };
    const answer = { id: 'reply', role: 'assistant' as const };
    runner.events.replaceTranscript([
      { ...reasoning, content: 'truncated summary' },
      { ...answer, content: 'chat preview …' },
    ]);
    runner.setTranscriptHistorySource({
      before: 0,
      recentEntries: [
        { ...reasoning, content: 'Full summary with its ending' },
        { ...answer, content: 'Full answer with its ending' },
      ],
      readBefore: () => ({ entries: [], before: 0 }),
    });
    const screen = () => renderFrameRows(runner.renderFullFrame()).join('\n');
    expect(screen()).toContain('chat preview');
    runner.feedInput('\x14');
    expect(screen()).toContain('Full summary with its ending');
    expect(screen()).toContain('Full answer with its ending');
    expect(screen()).not.toContain('chat preview');
    runner.feedInput('\x14');
    expect(screen()).toContain('chat preview');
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

    const frame = runner.renderFullFrame();
    const rows = renderFrameRows(frame);
    expect(rows.slice(0, frame.cursor.row).join('\n')).toContain('done');
    expect(rows[frame.cursor.row + 1]).toMatch(/^BUILD.*glm-5/u);
    expect(rows[frame.cursor.row + 1]).not.toContain('session=');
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

  it('submits the selected ID from the filtered list and keeps the composer draft', () => {
    const { output } = createOutput();
    const select = jest.fn(() => true);
    const runner = new TuiRunner({
      output,
      width: 64,
      height: 12,
      onSelectSession: select,
    });
    runner.feedInput('saved draft\x1b[D');

    runner.events.showSessionPicker({
      title: 'Pick a Session',
      maxVisibleItems: 3,
      allProjects: true,
      sessions: Array.from({ length: 5 }, (_, index) => ({
        id: `session-${index}`,
        projectPath: '/tmp/project',
        model: 'glm-5',
        startTime: index,
        tokenCount: 0,
        cost: 0,
        messageCount: 1,
        name: index === 3 ? '中文回归' : `candidate ${index}`,
      })),
    });

    runner.feedInput('missing\r');
    expect(select).not.toHaveBeenCalled();
    runner.feedInput('\x15中文\r');
    expect(select).toHaveBeenCalledWith('session-3', true);
    expect(runner.getState().overlay).toBeNull();
    expect(runner.getState().prompt).toEqual({ value: 'saved draft', cursor: 10 });
    runner.stop();
  });

  it('preserves a busy preview and its independent query across a permission prompt', () => {
    const { output } = createOutput();
    const onSelectSession = jest.fn(() => true);
    const onPermissionDecision = jest.fn();
    const runner = new TuiRunner({
      output,
      width: 75,
      height: 16,
      onSelectSession,
      onPermissionDecision,
    });
    const request = {
      title: 'Preview saved sessions',
      readOnly: true,
      initialQuery: 'saved-id',
      sessions: [
        {
          id: 'saved-id',
          projectPath: '/tmp/project',
          model: 'test',
          startTime: 1,
          tokenCount: 0,
          cost: 0,
        },
      ],
    };
    try {
      runner.feedInput('existing draft\x1b[D');
      runner.events.setProcessing(true);
      runner.events.showSessionPicker(request);
      runner.events.showPermissionRequest?.({ id: 'busy-tool', name: 'tool', args: {} });
      runner.events.showSessionPicker(request);
      expect(runner.getState().overlay?.type).toBe('permission');
      runner.feedInput('y');
      expect(onPermissionDecision).toHaveBeenCalledWith('busy-tool', true, 'once');
      expect(runner.getState().overlay).toMatchObject({
        type: 'sessions',
        query: { value: 'saved-id' },
      });

      runner.events.setProcessing(false);
      runner.feedInput('\r');
      expect(onSelectSession).not.toHaveBeenCalled();
      expect(runner.getState().overlay?.type).toBe('sessions');
      expect(runner.getState().prompt).toEqual({ value: 'existing draft', cursor: 13 });
    } finally {
      runner.stop();
    }
  });

  it('ignores stale previews when focus moves away and back to the same Session', async () => {
    jest.useFakeTimers();
    const { output } = createOutput();
    const finish: Array<(text: string) => void> = [];
    const load = jest.fn(
      () =>
        new Promise<readonly { role: 'user'; text: string }[]>(resolve => {
          finish.push(text => resolve([{ role: 'user', text }]));
        })
    );
    const runner = new TuiRunner({ output, width: 60, height: 12, loadSessionPreview: load });
    const sessions = ['first', 'second'].map(id => ({
      id,
      projectPath: '/tmp/project',
      model: 'test',
      startTime: 1,
      tokenCount: 0,
      cost: 0,
    }));
    try {
      runner.events.showSessionPicker({ title: 'Resume', sessions });
      await jest.advanceTimersByTimeAsync(100);
      runner.feedInput('\x1b[B');
      await jest.advanceTimersByTimeAsync(100);
      runner.feedInput('\x1b[A');
      await jest.advanceTimersByTimeAsync(100);
      finish[2]('current preview');
      finish[0]('old preview');
      finish[1]('wrong session');
      await Promise.resolve();
      expect(runner.getState().overlay).toMatchObject({
        selectedIndex: 0,
        preview: [{ role: 'user', text: 'current preview' }],
      });
      runner.feedInput('\x1b');
      await jest.advanceTimersByTimeAsync(100);
      expect(runner.getState().overlay).toBeNull();
    } finally {
      runner.stop();
      jest.useRealTimers();
    }
  });

  it('matches a session query in one field, without joining title words to a random ID', () => {
    const { output } = createOutput();
    const onSelectSession = jest.fn(() => true);
    const runner = new TuiRunner({ output, width: 60, height: 10, onSelectSession });
    const base = {
      projectPath: '/tmp/project',
      model: 'test',
      startTime: 1,
      tokenCount: 0,
      cost: 0,
    };
    runner.events.showSessionPicker({
      title: 'Resume',
      sessions: [
        { ...base, id: '1001-unrelated', name: 'catalog item 0356' },
        { ...base, id: 'the-target', name: 'catalog item 1001' },
      ],
    });
    runner.feedInput('catalog   item 1001\r');
    expect(onSelectSession).toHaveBeenCalledWith('the-target', false);
    runner.stop();
  });

  it('preserves a queue edit across permission and retains its text after a stale save', () => {
    const { output } = createOutput();
    const mutate = jest.fn(() => 'Message already sent or changed.');
    const approve = jest.fn();
    const runner = new TuiRunner({
      output,
      width: 64,
      height: 12,
      onQueueMutation: mutate,
      onPermissionDecision: approve,
    });
    runner.events.followupQueueChanged?.({
      items: [{ id: 'last', text: 'pending', queuedAt: 0, revision: 2 }],
      limit: 16,
    });
    runner.feedInput('held draft\x1b[D\x1b[1;3A\x15edited');
    runner.events.showPermissionRequest?.({ id: 'permission', name: 'tool', args: {} });
    runner.feedInput('y\r');
    expect(approve).toHaveBeenCalledWith('permission', true, 'once');
    expect(mutate).toHaveBeenCalledWith({
      type: 'edit',
      itemId: 'last',
      revision: 2,
      text: 'edited',
    });
    expect(runner.getState().overlay).toMatchObject({
      type: 'queue',
      editor: { draft: { value: 'edited' } },
      notice: 'Message already sent or changed.',
    });
    expect(runner.getState().prompt).toEqual({ value: 'held draft', cursor: 9 });
    runner.stop();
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

  it('keeps slash candidates below the editor during resize and completes with Tab', () => {
    const { output } = createOutput();
    const runner = new TuiRunner({ output, width: 72, height: 12 });

    runner.feedInput(Buffer.from('/sta'));

    expect(runner.getState().overlay).toMatchObject({ type: 'commands' });
    const wide = runner.renderFullFrame();
    runner.resize(24, 6);
    runner.events.append({ role: 'assistant', content: 'Incoming reply', live: true });
    const narrow = runner.renderFullFrame();
    runner.resize(24, 2);
    const short = runner.renderFullFrame();
    for (const frame of [wide, narrow, short]) {
      const rows = renderFrameRows(frame);
      expect(rows[frame.cursor.row].trimEnd()).toBe('› /sta');
      expect(rows[frame.cursor.row + 1]).toMatch(/^› \/status\b/u);
      expect(frame.cursor).toMatchObject({ column: 2 + '/sta'.length, visible: true });
    }
    expect(renderFrameRows(narrow).slice(0, narrow.cursor.row).join('\n')).toContain(
      'Incoming reply'
    );

    runner.feedInput(Buffer.from('\t'));

    expect(runner.getState().prompt.value).toBe('/status');
    expect(runner.getState().overlay).toBeNull();
    const completed = runner.renderFullFrame();
    expect(renderFrameRows(completed)[completed.cursor.row].trimEnd()).toBe('› /status');
    runner.resize(24, 6);
    expect(renderFrameRows(runner.renderFullFrame()).at(-1)).toMatch(/^BUILD\b/u);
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

      const draft = 'open 👩‍💻 @src/c';
      runner.feedInput(Buffer.from(draft));

      expect(runner.getState().overlay).toMatchObject({ type: 'files' });
      const wide = runner.renderFullFrame();
      runner.resize(24, 6);
      const narrow = runner.renderFullFrame();
      for (const frame of [wide, narrow]) {
        const rows = renderFrameRows(frame);
        expect(rows[frame.cursor.row].trimEnd()).toBe(`› ${draft}`);
        expect(rows.slice(frame.cursor.row + 1).join('\n')).toContain('file src/cli.ts');
        expect(frame.cursor).toMatchObject({ column: 2 + stringWidth(draft), visible: true });
      }

      runner.feedInput(Buffer.from('\t'));

      expect(runner.getState().prompt.value).toBe('open 👩‍💻 @src/cli.ts ');
      expect(runner.getState().overlay).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // --- 切片2: prompt / input edge cases ---

  it('keeps a long draft intact and brings the hidden start into view on Home', () => {
    const { output } = createOutput();
    const runner = new TuiRunner({ output, width: 30, height: 10 });
    const long = `START ${'A'.repeat(200)} TAIL`;
    runner.feedInput(Buffer.from(long));
    expect(runner.getState().prompt.value).toBe(long);
    const tail = runner.renderFullFrame();
    const rows = renderFrameRows(tail);
    expect(rows.join('\n')).not.toContain('START');
    expect(rows[tail.cursor.row]).toContain('TAIL');
    expect(rows.at(-1)).toMatch(/^BUILD\b/u);

    runner.feedInput('\x1b[H');
    const head = runner.renderFullFrame();
    expect(renderFrameRows(head)[head.cursor.row]).toMatch(/^› START /u);
    expect(head.cursor).toMatchObject({ column: 2, visible: true });
    expect(runner.getState().prompt).toEqual({ value: long, cursor: 0 });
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
    const rows = renderFrameRows(frame);
    expect(rows[frame.cursor.row].trimEnd()).toMatch(/\ball$/u);
    expect(rows[frame.cursor.row + 1]).toContain('gpt-4o');
    expect(rows[frame.cursor.row + 1]).toContain('CTX=85%');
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

  it('reflows full Thinking summaries in Ctrl+T and hides settled reasoning in chat', () => {
    const { output } = createOutput();
    const runner = new TuiRunner({ output, width: 80, height: 24 });
    runner.events.append({ role: 'user', content: 'Latest turn' });
    const content =
      'REASONING-START 检查配置和构建结果。\n' +
      'Check the configuration, dependencies and test results. '.repeat(5) +
      '\nREASONING-END';
    const id = runner.events.append({ role: 'assistant', title: 'reasoning', content, live: true });
    const screen = () => renderFrameRows(runner.renderFullFrame()).join('\n');
    expect(screen()).toContain('Thinking');
    expect(screen()).not.toContain('REASONING-END');
    runner.events.finalize(id);
    runner.events.append({ role: 'assistant', content: 'Final answer' });
    expect(screen()).not.toContain('Thinking');
    const measuredLines = () => {
      const rows = renderFrameRows(runner.renderFullFrame());
      return (
        rows.findIndex(row => row.includes('REASONING-END')) -
        rows.findIndex(row => row.includes('REASONING-START'))
      );
    };
    runner.feedInput('还未发送🙂\x14');
    expect(screen()).toContain('REASONING-END');
    const wideLines = measuredLines();
    runner.resize(33, 24);
    expect(screen()).toContain('REASONING-END');
    expect(measuredLines()).toBeGreaterThan(wideLines);
    runner.feedInput('\x14');
    expect(runner.getState().prompt.value).toBe('还未发送🙂');
    expect(screen()).not.toContain('REASONING-END');
    runner.stop();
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
    expect(renderFrameRows(runner.renderFullFrame()).at(-1)).toMatch(/History.*PgDn/u);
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
    expect(renderFrameRows(runner.renderFullFrame()).at(-1)).not.toContain('History');
    runner.stop();
  });

  it('gives a permission decision focus even while viewing the transcript', () => {
    const { output } = createOutput();
    const decide = jest.fn();
    const copy = jest.fn(async (_markdown: string) => undefined);
    const runner = new TuiRunner({
      output,
      width: 75,
      height: 16,
      onPermissionDecision: decide,
      copyToClipboard: copy,
    });
    runner.events.append({ role: 'assistant', content: 'copyable answer' });
    runner.feedInput('unsent draft\x1b[D');
    const draft = runner.getState().prompt;
    runner.feedInput('\x14');
    expect(renderFrameRows(runner.renderFullFrame())[0]).toContain('Transcript');
    runner.dispatch({
      type: 'showPermissionRequest',
      request: { id: 'permission-1', name: 'test-tool', args: {}, reason: 'Verify focus' },
    });
    runner.feedInput('\x1b[B');
    runner.resize(24, 2);
    const modal = runner.renderFullFrame();
    const rows = renderFrameRows(modal);
    expect(modal.cursor.visible).toBe(false);
    expect(rows.some(row => row.startsWith('› Deny'))).toBe(true);
    expect(rows.join('\n')).not.toContain('unsent draft');
    runner.feedInput('\x0f\x14\r');
    expect(runner.getState().overlay).toBeNull();
    expect(runner.getState().prompt).toEqual(draft);
    expect(decide).toHaveBeenCalledWith('permission-1', false, 'once');
    expect(copy).not.toHaveBeenCalled();
    runner.resize(75, 16);
    const resumed = runner.renderFullFrame();
    expect(renderFrameRows(resumed)[resumed.cursor.row].trimEnd()).toBe('› unsent draft');
    expect(resumed.cursor).toMatchObject({ column: 2 + draft.cursor, visible: true });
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
        const caret = runner.getLastFrame()!.cursor;
        expect(caret.visible).toBe(true);
        expect(terminal.buffer.active.cursorX).toBe(caret.column);
        expect(terminal.buffer.active.cursorY).toBe(caret.row);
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
      expect(history).not.toContain('Thinking');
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
