import stringWidth from 'string-width';
import { renderFrameRows, trimFrameRow } from '../src/tui-core/frame';
import { TuiInputParser } from '../src/tui-core/input-parser';
import {
  moveTuiPromptVisualCursor,
  renderTranscriptPagerFrame,
  renderTuiUiFrame,
} from '../src/tui-ui/layout';
import { TranscriptPager } from '../src/tui-ui/transcript-pager';
import { initialTuiUiState, tuiUiReducer, type TuiUiAction } from '../src/tui-ui/state';
import { createStatusSnapshot } from '../src/runtime/ui-view-model';
import type { SessionMeta } from '../src/services/session-storage';
import {
  makeToolFinishedEvent,
  makeToolStartedEvent,
  resetToolEventSequence,
} from './test-helpers';

function reduce(actions: TuiUiAction[]) {
  return actions.reduce(tuiUiReducer, initialTuiUiState);
}

function footer(state: ReturnType<typeof reduce>, width: number) {
  return renderFrameRows(renderTuiUiFrame(state, { width, height: 8 })).at(-1)!;
}

describe('tui-ui layout', () => {
  beforeEach(() => resetToolEventSequence());

  it('renders the transcript, a single composer row, and the footer in order', () => {
    const state = reduce([
      { type: 'appendTranscript', entry: { id: 'u1', role: 'user', content: '你好' } },
      { type: 'appendTranscript', entry: { id: 'a1', role: 'assistant', content: '收到' } },
      { type: 'setStatus', message: 'model=glm-5' },
      { type: 'setPrompt', value: '开源小？事收到', cursor: '开源小？'.length },
    ]);

    const frame = renderTuiUiFrame(state, { width: 32, height: 10 });
    const rows = renderFrameRows(frame);

    const editorRow = frame.cursor.row;
    expect(rows.slice(0, editorRow).filter(row => row.trim())).toEqual([
      expect.stringContaining('› 你好'),
      expect.stringContaining('收到'),
    ]);
    expect(rows[editorRow].trimEnd()).toBe('› 开源小？事收到');
    expect(rows.slice(editorRow + 1)).toEqual([expect.stringContaining('BUILD')]);
    expect(rows.at(-1)).toContain('glm-5');
    expect(rows.at(-1)).not.toContain('model=');
    expect(frame.cursor).toEqual({
      row: frame.height - 2,
      column: 2 + stringWidth('开源小？'),
      visible: true,
    });
  });

  it('keeps BUILD first and the pending mode visible at 24 columns', () => {
    const state = reduce([
      { type: 'setStatus', message: 'model=very-long-model-name' },
      {
        type: 'agentModeChanged',
        snapshot: { baseMode: 'interactive', pendingBaseMode: 'plan' },
      },
    ]);
    const rows = renderFrameRows(
      renderTuiUiFrame(state, { width: 24, height: 8, statusLine: ['model'] })
    );

    expect(rows.at(-1)).toMatch(/^BUILD\b/u);
    expect(footer(state, 24)).toContain('PLAN next');
  });

  it('keeps the CTX percentage ahead of lower-priority activity on a bounded status line', () => {
    const state = reduce([
      {
        type: 'setStatusSnapshot',
        phase: 'running',
        snapshot: createStatusSnapshot({
          renderer: 'tui',
          model: 'ark-code-latest',
          context: {
            modelId: 'ark-code-latest',
            usedTokens: 143_360,
            contextWindow: 1_024_000,
            percent: 14,
            source: 'estimated',
            warningThresholdPercent: 80,
            autoCompactThresholdPercent: 95,
            autoCompactEnabled: true,
          },
        }),
      },
      { type: 'setStatus', message: 'Running a deliberately verbose background activity' },
    ]);

    const status = footer(state, 78);
    expect(status).toContain('BUILD');
    expect(status).toContain('ark-code-latest');
    expect(status).toContain('CTX=14%');
  });

  it.each([24, 42])('keeps one activity row, Esc and context at %i columns', width => {
    const state = reduce([
      { type: 'setProcessing', processing: true },
      {
        type: 'setStatusSnapshot',
        phase: 'running',
        snapshot: createStatusSnapshot({
          renderer: 'tui',
          model: 'orion-long-model-profile-evidence',
          context: {
            modelId: 'orion-long-model-profile-evidence',
            usedTokens: 6_000,
            contextWindow: 100_000,
            percent: 6,
            source: 'estimated',
            warningThresholdPercent: 80,
            autoCompactThresholdPercent: 95,
            autoCompactEnabled: true,
          },
        }),
      },
      { type: 'setStatus', message: 'A verbose activity update\nmust stay inside its row' },
    ]);
    const frame = renderTuiUiFrame(state, { width, height: 8 });
    const rows = renderFrameRows(frame);
    expect(rows[frame.cursor.row - 1]).toMatch(/Working.*\bEsc\b/u);
    expect(rows.filter(row => /\bWorking\b/u.test(row))).toHaveLength(1);
    expect(rows[frame.cursor.row + 1]).toContain('BUILD');
    expect(rows[frame.cursor.row + 1]).toContain('CTX=6%');
    expect(rows.every(row => stringWidth(row) === width)).toBe(true);
  });

  it('keeps compaction visible alongside the live request in a narrow frame', () => {
    const state = reduce([
      { type: 'setProcessing', processing: true },
      {
        type: 'setStatusSnapshot',
        phase: 'running',
        snapshot: createStatusSnapshot({
          renderer: 'tui',
          model: 'orion-long-model-profile-evidence',
          backgroundCompact: { state: 'preparing', elapsedMs: 500, summaryAttempts: 1 },
        }),
      },
    ]);
    const frame = renderTuiUiFrame(state, { width: 41, height: 8 });
    const rows = renderFrameRows(frame);
    expect(rows[frame.cursor.row - 1]).toContain('Working');
    expect(rows[frame.cursor.row + 1]).toContain('COMPACTING');
  });

  it('keeps wide graphemes on both sides of a middle cursor in a long draft', () => {
    const before = '前文 '.repeat(25) + 'LEFT';
    const after = '👩‍💻右边文字 ' + '后续 '.repeat(25);
    const value = before + after;
    const state = reduce([{ type: 'setPrompt', value, cursor: before.length }]);
    const frame = renderTuiUiFrame(state, { width: 42, height: 8 });
    const prompt = renderFrameRows(frame)
      .slice(0, -1)
      .map(row => row.slice(2).trimEnd())
      .join('');

    expect(prompt).toContain('LEFT👩‍💻右边');
    expect(frame.rows[frame.cursor.row][frame.cursor.column].char).toBe('👩‍💻');
    expect(state.prompt.value).toBe(value);
  });

  it('wraps pasted text without losing glyphs and reflows the same draft and caret on resize', () => {
    const parser = new TuiInputParser();
    const [paste] = parser.feed('\x1b[200~0123456789ABCDEF中文👩‍💻末尾\r\n第二行\x1b[201~');
    if (paste?.type !== 'paste') throw new Error('expected the bracketed paste event');
    const draft = '0123456789ABCDEF中文👩‍💻末尾\n第二行';
    expect(paste.value).toBe(draft);
    const cursor = draft.indexOf('👩‍💻');
    const state = reduce([
      { type: 'appendTranscript', entry: { id: 'prior', role: 'assistant', content: 'History' } },
      { type: 'setPrompt', value: paste.value, cursor },
    ]);
    const view = (width: number, height = 14) => renderTuiUiFrame(state, { width, height });
    const composerLines = (frame: ReturnType<typeof view>) => {
      const rows = renderFrameRows(frame);
      const top = rows.findIndex(row => row.startsWith('› 0123456789'));
      return rows.slice(top, -1).map(row => row.slice(2).trimEnd());
    };
    const wide = view(40);
    const narrow = view(18);
    expect(composerLines(wide)).toEqual(draft.split('\n'));
    const narrowLines = composerLines(narrow);
    expect(narrowLines.length).toBeGreaterThan(2);
    expect(narrowLines.slice(0, -1).join('') + '\n' + narrowLines.at(-1)).toBe(draft);
    const tiny = view(10, 4);
    for (const frame of [wide, narrow, tiny, view(40)]) {
      expect(frame.cursor.visible).toBe(true);
      expect(frame.rows[frame.cursor.row][frame.cursor.column].char).toBe('👩‍💻');
      expect(state.prompt).toMatchObject({ value: draft, cursor });
    }
    expect(renderFrameRows(narrow).at(-1)).toContain('BUILD');
    expect(renderFrameRows(narrow).join('\n')).toContain('History');
  });

  it('moves the cursor between visual and explicit rows at Unicode boundaries', () => {
    const draft = 'abcdefA👩‍💻B\n中';
    const draftWidth = 9;
    const emojiStart = draft.indexOf('👩‍💻');
    const afterEmoji = emojiStart + '👩‍💻'.length;
    expect(moveTuiPromptVisualCursor(draft, afterEmoji, draftWidth, -1)).toBe(3);
    expect(moveTuiPromptVisualCursor(draft, 5, draftWidth, 1)).toBe(draft.indexOf('\n'));
    expect(moveTuiPromptVisualCursor(draft, draft.length, draftWidth, -1)).toBe(emojiStart);
    expect(moveTuiPromptVisualCursor(draft, 0, draftWidth, -1)).toBeUndefined();
    expect(moveTuiPromptVisualCursor(draft, draft.length, draftWidth, 1)).toBeUndefined();

    const uneven = 'abcdx中yz12';
    // The caret after 'x' belongs to the second visual row, so an Up
    // motion from that row may land at the 'x' but never immediately after it.
    expect(moveTuiPromptVisualCursor(uneven, uneven.length, draftWidth, -1)).toBe(4);
  });

  it.each([
    ['interactive', 'BUILD', { r: 248, g: 250, b: 252 }],
    ['plan', 'PLAN', { r: 88, g: 190, b: 255 }],
    ['auto', 'AUTO', { r: 255, g: 189, b: 92 }],
  ] as const)(
    'renders %s mode in the footer and colors the composer marker',
    (mode, label, rgb) => {
      const state = reduce([
        { type: 'agentModeChanged', snapshot: { baseMode: mode, pendingBaseMode: null } },
        { type: 'setPrompt', value: 'draft', cursor: 5 },
      ]);
      const frame = renderTuiUiFrame(state, { width: 40, height: 8 });
      const rows = renderFrameRows(frame);
      const expected = { kind: 'rgb', ...rgb };

      const editorRow = frame.cursor.row;
      expect(rows[editorRow + 1]).toMatch(new RegExp(`^${label}\\b`, 'u'));
      expect(frame.rows[editorRow + 1][0].style.foreground).toEqual(expected);
      expect(frame.rows[editorRow][0]).toMatchObject({
        char: '›',
        style: { foreground: expected },
      });
      expect(frame.rows[editorRow][2].style.background).toEqual(
        frame.rows[editorRow][39].style.background
      );
      expect(frame.rows[editorRow][39].style.background).toBeDefined();
    }
  );

  it('preserves transcript semantic styles in frame cells', () => {
    const state = reduce([
      { type: 'appendTranscript', entry: { id: 'u1', role: 'user', content: 'question' } },
      { type: 'appendTranscript', entry: { id: 'a1', role: 'assistant', content: '# Heading' } },
    ]);
    const frame = renderTuiUiFrame(state, { width: 40, height: 10 });
    const rows = renderFrameRows(frame);

    expect(rows[0].trim()).toBe('');
    expect(rows[1]).toContain('› question');
    expect(frame.rows[1].slice(0, 40).every(cell => cell.style.background)).toBe(true);
    expect(rows[2].trim()).toBe('');
    expect(rows[3]).toContain('Heading');
    expect(rows[3]).not.toContain('# Heading');
    expect(frame.rows[3].some(cell => cell.char === 'H' && cell.style.bold)).toBe(true);
  });

  it('shows session picker overlay in the frame without mutating transcript state', () => {
    const session: SessionMeta = {
      id: '12345678-aaaa-bbbb-cccc-123456789000',
      projectPath: '/tmp/project',
      model: 'glm-5',
      startTime: 1,
      tokenCount: 0,
      cost: 0,
      messageCount: 2,
      historySizeBytes: 2048,
      name: 'demo session',
    };
    const state = reduce([
      { type: 'appendTranscript', entry: { id: 'u1', role: 'user', content: 'old transcript' } },
      { type: 'showSessionPicker', request: { title: 'Resume', sessions: [session] } },
    ]);

    const frame = renderTuiUiFrame(state, { width: 60, height: 9 });
    const rows = renderFrameRows(frame);

    expect(rows[0]).toContain('Sessions: Resume (1/1)');
    expect(rows[1]).toContain('Search sessions');
    expect(rows[2]).toContain('›  1 12345678  demo session');
    expect(rows[2]).toContain('2.0 KB');
    expect(state.transcript.map(entry => entry.content)).toEqual(['old transcript']);
  });

  it('scrolls the session picker around the selected row and renders size metadata', () => {
    const sessions: SessionMeta[] = Array.from({ length: 12 }, (_, index) => ({
      id: `session-${String(index + 1).padStart(2, '0')}-aaaaaaaa`,
      projectPath: `/tmp/project-${index + 1}`,
      model: 'glm-5',
      startTime: index,
      tokenCount: 0,
      cost: 0,
      messageCount: index + 1,
      historySizeBytes: (index + 1) * 1024,
      name: `session ${index + 1}`,
    }));
    const state = reduce([
      { type: 'showSessionPicker', request: { title: 'Resume', sessions, maxVisibleItems: 4 } },
      { type: 'moveOverlaySelection', delta: 8 },
    ]);

    const frame = renderTuiUiFrame(state, { width: 72, height: 10 });
    const rows = renderFrameRows(frame);

    expect(rows[0]).toContain('Sessions: Resume (9/12)');
    expect(rows.join('\n')).toContain('›  9 session-');
    expect(rows.join('\n')).toContain('9 msgs');
    expect(rows.join('\n')).toContain('9.0 KB');
    expect(rows.join('\n')).not.toContain('  1 session-');
  });

  it('renders tool permission overlay without writing transcript entries', () => {
    const state = reduce([
      { type: 'appendTranscript', entry: { id: 'u1', role: 'user', content: 'old transcript' } },
      {
        type: 'showPermissionRequest',
        request: {
          id: 'permission-1',
          name: 'exec_command',
          args: { command: 'npm publish --dry-run' },
          reason: 'requires confirmation',
        },
      },
      { type: 'moveOverlaySelection', delta: 1 },
    ]);

    const frame = renderTuiUiFrame(state, { width: 72, height: 10 });
    const rows = renderFrameRows(frame).join('\n');

    expect(frame.cursor.visible).toBe(false);
    expect(rows).toContain('Tool Permission: exec_command');
    expect(rows).toContain('npm publish --dry-run');
    expect(rows).toContain('requires confirmation');
    expect(rows).toContain('› Deny exec_command');
    expect(rows).not.toContain('Always allow');
    expect(state.transcript.map(entry => entry.content)).toEqual(['old transcript']);
  });

  it.each([1, 2, 3])('shows the selected permission action in a 24x%i frame', height => {
    const state = reduce([
      { type: 'setPrompt', value: 'unsent draft', cursor: 6 },
      { type: 'setProcessing', processing: true },
      {
        type: 'showPermissionRequest',
        request: { id: 'permission-1', name: 'read_file', args: {} },
      },
      { type: 'moveOverlaySelection', delta: 1 },
    ]);
    const frame = renderTuiUiFrame(state, { width: 24, height });
    const rows = renderFrameRows(frame);

    expect(frame.cursor.visible).toBe(false);
    expect(rows).toHaveLength(height);
    expect(rows.some(row => row.startsWith('› Deny'))).toBe(true);
    expect(rows.join('\n')).not.toContain('unsent draft');
    expect(state.prompt).toEqual({ value: 'unsent draft', cursor: 6 });
  });

  it('renders command, file, and shortcut overlays without writing transcript entries', () => {
    const commandFrame = renderTuiUiFrame(
      reduce([
        {
          type: 'showCommandPalette',
          query: 's',
          items: [{ value: 'status', label: '/status', description: 'System  Show system status' }],
        },
      ]),
      { width: 72, height: 10 }
    );
    const commandRows = renderFrameRows(commandFrame);
    expect(commandFrame.cursor.visible).toBe(true);
    expect(commandRows[commandFrame.cursor.row + 1]).toMatch(/^› \/status\b/u);
    expect(commandRows.join('\n')).not.toContain('BUILD');

    const fileFrame = renderTuiUiFrame(
      reduce([
        {
          type: 'showFilePicker',
          base: 'open ',
          query: 'src/c',
          items: [{ value: 'src/cli.ts', label: 'file src/cli.ts', description: 'file' }],
        },
      ]),
      { width: 72, height: 10 }
    );
    const fileRows = renderFrameRows(fileFrame);
    expect(fileFrame.cursor.visible).toBe(true);
    expect(fileRows.slice(fileFrame.cursor.row + 1)).toEqual([
      expect.stringContaining('Files "src/c"'),
      expect.stringContaining('file src/cli.ts'),
    ]);

    const shortcutFrame = renderTuiUiFrame(reduce([{ type: 'showShortcuts' }]), {
      width: 72,
      height: 10,
    });
    expect(renderFrameRows(shortcutFrame).join('\n')).toContain('/ commands');
    expect(renderFrameRows(shortcutFrame).join('\n')).toContain('Ctrl+C interrupt');
  });

  it('reserves rows for candidates below the composer and restores the same history when closed', () => {
    const state = reduce([
      {
        type: 'appendTranscript',
        entry: { id: 'a1', role: 'assistant', content: 'Earlier reply' },
      },
      { type: 'setPrompt', value: '/resum', cursor: '/resum'.length },
    ]);
    const opened = tuiUiReducer(state, {
      type: 'showCommandPalette',
      query: 'resum',
      items: [
        { value: 'resume', label: '/resume', description: 'Resume a saved session' },
        { value: 'resume-first', label: '/resume-first' },
        { value: 'resume-last', label: '/resume-last' },
      ],
    });
    const width = 48;
    const layoutTranscriptRecord = () =>
      Array.from({ length: 7 }, (_, index) => [
        { text: `Earlier row ${index} ${'历史'.repeat(8)}`, style: {} },
      ]);
    const height = 11;
    const options = { width, height, layoutTranscriptRecord };
    const base = renderTuiUiFrame(state, options);
    const menu = renderTuiUiFrame(opened, options);
    const menuRows = renderFrameRows(menu);
    expect(menu.cursor).toMatchObject({ column: base.cursor.column, visible: true });
    expect(menu.cursor.row).toBeLessThan(base.cursor.row);
    expect(menuRows[menu.cursor.row].trimEnd()).toBe('› /resum');
    expect(menuRows.slice(menu.cursor.row + 1)).toEqual([
      expect.stringMatching(/^› \/resume +Resume a saved session/u),
      expect.stringContaining('/resume-first'),
      expect.stringContaining('/resume-last'),
    ]);
    expect(menuRows[menu.cursor.row - 1]).toContain('Earlier row 6');
    expect(renderTuiUiFrame(tuiUiReducer(opened, { type: 'closeOverlay' }), options)).toEqual(base);
  });

  it('keeps only the visible transcript tail above the prompt', () => {
    const actions: TuiUiAction[] = [];
    for (let index = 0; index < 8; index += 1) {
      actions.push({
        type: 'appendTranscript',
        entry: { id: `m${index}`, role: 'assistant', content: `line-${index}` },
      });
    }

    const frame = renderTuiUiFrame(reduce(actions), { width: 24, height: 8, maxTranscriptRows: 3 });
    const rows = renderFrameRows(frame);

    expect(rows[0]).toContain('line-5');
    expect(rows[1]).toContain('line-6');
    expect(rows[2]).toContain('line-7');
    expect(rows.join('\n')).not.toContain('line-0');
  });

  it('renders completed tool transcript rows above the composer and footer', () => {
    const state = reduce([
      {
        type: 'appendTranscript',
        entry: {
          id: 'tool-1',
          role: 'tool',
          content: '#1 read_file src/index.ts (12 ms)\n  output 2.0 KB  artifact tool-1',
        },
      },
      { type: 'setStatus', message: 'model=gpt-4o' },
    ]);

    const frame = renderTuiUiFrame(state, { width: 72, height: 10 });
    const rows = renderFrameRows(frame);

    const history = rows.slice(0, frame.cursor.row).join('\n');
    expect(history).toContain('• #1 read_file src/index.ts (12 ms)');
    expect(history).toContain('artifact tool-1');
    expect(rows[frame.cursor.row]).toMatch(/^› /u);
    expect(rows[frame.cursor.row + 1]).toContain('gpt-4o');
  });

  it.each([24, 72])('shows a single tool progress row and preserves Esc at %i columns', width => {
    const started = reduce([
      { type: 'setProcessing', processing: true },
      {
        type: 'toolStarted',
        event: makeToolStartedEvent({
          callId: 'call_00_shared-prefix-a',
          name: 'exec_command',
          args: { command: 'npm test' },
          sequence: 7,
        }),
      },
    ]);
    const running = renderTuiUiFrame(started, { width, height: 10 });
    const runningRows = renderFrameRows(running);
    const progress = runningRows[running.cursor.row - 1];
    expect(progress).toMatch(/Running tools.*\bEsc\b/u);
    if (width === 72) expect(progress).toMatch(/\b(?:exec_command|npm test)\b/u);
    expect(runningRows.filter(row => /Working|Running tools|⚙|Tools \d/u.test(row))).toEqual([
      progress,
    ]);
    expect(runningRows.join('\n')).not.toContain('call_00_');

    const finished = tuiUiReducer(started, {
      type: 'toolFinished',
      event: makeToolFinishedEvent({
        callId: 'call_00_shared-prefix-a',
        name: 'exec_command',
        sequence: 7,
        success: true,
      }),
    });
    const afterTool = renderTuiUiFrame(finished, { width, height: 10 });
    expect(renderFrameRows(afterTool)[afterTool.cursor.row - 1]).toContain('Working');
    const ready = tuiUiReducer(finished, { type: 'setProcessing', processing: false });
    expect(renderFrameRows(renderTuiUiFrame(ready, { width, height: 10 })).join('\n')).not.toMatch(
      /Working|Running tools|⚙|Tools \d/u
    );
    expect(finished.statusState.activeTools).toBe(0);
  });

  it('keeps a one-row empty composer and footer at 24x8', () => {
    const state = reduce([
      { type: 'appendTranscript', entry: { id: 'u1', role: 'user', content: 'hello' } },
      { type: 'appendTranscript', entry: { id: 'a1', role: 'assistant', content: 'ok' } },
    ]);
    const frame = renderTuiUiFrame(state, { width: 24, height: 8 });
    const rows = renderFrameRows(frame);
    expect(rows).toHaveLength(8);
    expect(rows[frame.cursor.row].trimEnd()).toBe('›');
    expect(rows.slice(frame.cursor.row + 1)).toEqual([expect.stringContaining('BUILD')]);
    expect(frame.cursor).toMatchObject({ column: 2, visible: true });
  });

  it.each([24, 30, 40, 60, 80, 120, 154])(
    'keeps the frame, Unicode transcript, multiline prompt, and cursor valid at %i columns',
    width => {
      const prompt = '第一行 🚀\nsecond line 日本語';
      const state = reduce([
        {
          type: 'appendTranscript',
          entry: { id: 'u-unicode', role: 'user', content: '修复终端布局 🧭' },
        },
        {
          type: 'appendTranscript',
          entry: { id: 'a-unicode', role: 'assistant', content: '完成 CJK / emoji 校验 ✅' },
        },
        { type: 'setStatus', message: 'model=ark-code-latest session=99113588' },
        { type: 'setPrompt', value: prompt, cursor: prompt.length },
      ]);

      const frame = renderTuiUiFrame(state, { width, height: 12 });
      const rows = renderFrameRows(frame);
      expect(rows).toHaveLength(12);
      expect(rows.every(row => stringWidth(row) === width)).toBe(true);
      expect(rows[frame.cursor.row - 1].trimEnd()).toBe('› 第一行 🚀');
      expect(rows[frame.cursor.row].trimEnd()).toBe('  second line 日本語');
      expect(rows[frame.cursor.row + 1]).toContain('BUILD');
      expect(frame.cursor.visible).toBe(true);
      expect(frame.cursor.row).toBeGreaterThanOrEqual(0);
      expect(frame.cursor.row).toBeLessThan(frame.height);
      expect(frame.cursor.column).toBeGreaterThanOrEqual(0);
      expect(frame.cursor.column).toBeLessThan(frame.width);
      expect(state.prompt.value).toBe(prompt);
      expect(state.transcript.map(entry => entry.content)).toEqual([
        '修复终端布局 🧭',
        '完成 CJK / emoji 校验 ✅',
      ]);
    }
  );

  it('renders Goal objective, phase, token usage and next action in the owned status row', () => {
    const state = reduce([
      {
        type: 'goalEvent',
        event: {
          type: 'goal_restored',
          goal: {
            goalId: 'goal-layout',
            revision: 3,
            objective: 'Ship typed Goal runtime',
            status: 'active',
            tokenBudget: 1000,
            tokensUsed: 320,
            timeUsedMs: 100,
            continuationCount: 2,
            updatedAt: 100,
            criteria: { passed: 1, total: 3, failed: 0, stale: 0 },
            planRevision: 2,
            planPhase: 'verification',
            nextAction: 'Run Goal E2E',
          },
        },
      },
    ]);
    const status = footer(state, 120);

    expect(status).toContain('goal:active 1/3');
    expect(status).toContain('Ship typed Goal run');
    expect(status).toContain('verification');
    expect(status).toContain('tokens:320');
    expect(status).not.toContain('/1000');
    expect(status).toContain('next:Run Goal E2E');
  });

  it.each([
    [0, 'tokens:0'],
    [999, 'tokens:999'],
    [1_000, 'tokens:1.0K'],
    [581_625, 'tokens:581.6K'],
    [1_500_000, 'tokens:1.5M'],
  ])('formats Goal token usage %i without rendering an upper limit', (tokensUsed, expected) => {
    const state = reduce([
      {
        type: 'goalEvent',
        event: {
          type: 'goal_updated',
          reason: 'turn_finalized',
          goal: {
            goalId: 'goal-token-usage',
            revision: 1,
            objective: 'Track usage',
            status: 'active',
            tokenBudget: Number.MAX_SAFE_INTEGER,
            tokensUsed,
            timeUsedMs: 0,
            continuationCount: 1,
            updatedAt: 100,
          },
        },
      },
    ]);

    const status = footer(state, 120);
    expect(status).toContain(expected);
    expect(status).not.toContain(String(Number.MAX_SAFE_INTEGER));
    expect(status).not.toContain('/');
  });

  it.each([80, 100, 120])(
    'keeps Goal token usage visible before a long objective at width %i',
    width => {
      const state = reduce([
        {
          type: 'goalEvent',
          event: {
            type: 'goal_updated',
            reason: 'turn_finalized',
            goal: {
              goalId: 'goal-token-priority',
              revision: 1,
              objective:
                'Deliver a deliberately long objective that must yield status-row space first',
              status: 'active',
              tokensUsed: 581_625,
              timeUsedMs: 0,
              continuationCount: 1,
              updatedAt: 100,
            },
          },
        },
        {
          type: 'setStatusSnapshot',
          phase: 'running',
          snapshot: createStatusSnapshot({
            renderer: 'tui',
            model: 'ark-code-latest',
            context: {
              modelId: 'ark-code-latest',
              usedTokens: 143_360,
              contextWindow: 1_024_000,
              percent: 14,
              source: 'estimated',
              warningThresholdPercent: 80,
              autoCompactThresholdPercent: 95,
              autoCompactEnabled: true,
            },
          }),
        },
      ]);

      const status = footer(state, width);
      expect(status).toMatch(/^BUILD\b/u);
      expect(status).toContain('goal:active');
      expect(status).toContain('tokens:581.6K');
      expect(status).not.toContain(String(Number.MAX_SAFE_INTEGER));
    }
  );

  it('keeps the first failed audit requirement visible in the Goal status row', () => {
    const state = reduce([
      {
        type: 'goalEvent',
        event: {
          type: 'goal_updated',
          reason: 'turn_finalized',
          goal: {
            goalId: 'goal-audit-layout',
            revision: 4,
            objective: 'Verify release evidence',
            status: 'active',
            tokensUsed: 420,
            timeUsedMs: 100,
            continuationCount: 2,
            updatedAt: 100,
            criteria: { passed: 1, total: 2, failed: 1, stale: 0 },
            planPhase: 'verification',
            nextAction: 'Run npm test -- release',
            auditRemaining: ['criterion:release needs a passing release test'],
          },
        },
      },
    ]);
    const status = footer(state, 180);

    expect(status).toContain('audit:criterion:release');
    expect(status).toContain('next:Run npm test -- release');
  });

  it('does not repeat an audit requirement in the status message and Goal badge', () => {
    const requirement = 'criterion:release needs a passing release test';
    const state = reduce([
      {
        type: 'goalEvent',
        event: {
          type: 'goal_updated',
          reason: 'turn_finalized',
          goal: {
            goalId: 'goal-audit-dedupe',
            revision: 4,
            objective: 'Verify release evidence',
            status: 'active',
            tokensUsed: 420,
            timeUsedMs: 100,
            continuationCount: 2,
            updatedAt: 100,
            criteria: { passed: 1, total: 2, failed: 1, stale: 0 },
            planPhase: 'verification',
            nextAction: requirement,
            auditRemaining: [requirement],
          },
        },
      },
      {
        type: 'goalEvent',
        event: {
          type: 'goal_audit_failed',
          goalId: 'goal-audit-dedupe',
          audit: 'completion',
          summary: requirement,
        },
      },
    ]);
    const status = footer(state, 220);

    expect(status).toContain(`Goal audit failed (completion): ${requirement}`);
    expect(status).not.toContain('audit:criterion:release');
    expect(status.match(/criterion:release/g)).toHaveLength(1);
  });

  it('keeps a Goal evidence decision visible before the next permission prompt', () => {
    const state = reduce([
      {
        type: 'goalEvent',
        event: {
          type: 'goal_restored',
          goal: {
            goalId: 'goal-evidence-layout',
            revision: 1,
            objective: 'Repair a failing verification',
            status: 'active',
            tokensUsed: 20,
            timeUsedMs: 10,
            continuationCount: 1,
            updatedAt: 100,
            criteria: { passed: 0, total: 1, failed: 1, stale: 0 },
          },
        },
      },
      { type: 'setStatus', message: 'Goal evidence failed: lifecycle-test-check' },
    ]);

    const status = footer(state, 80);
    expect(status).toContain('Goal evidence failed');
  });

  it.each([80, 120, 154])('keeps Goal status and prompt ownership intact at %i columns', width => {
    const state = reduce([
      {
        type: 'goalEvent',
        event: {
          type: 'goal_restored',
          goal: {
            goalId: 'goal-width',
            revision: 1,
            objective: 'Verify renderer width parity',
            status: 'paused',
            tokensUsed: 20,
            timeUsedMs: 10,
            continuationCount: 1,
            updatedAt: 100,
            stopReason: 'Use /target resume to continue.',
            criteria: { passed: 0, total: 1, failed: 0, stale: 0 },
            planPhase: 'recovery',
          },
        },
      },
      { type: 'setPrompt', value: '继续验证', cursor: 4 },
    ]);
    const frame = renderTuiUiFrame(state, { width, height: 8 });
    const rows = renderFrameRows(frame);

    expect(rows[frame.cursor.row].trimEnd()).toBe('› 继续验证');
    expect(rows[frame.cursor.row + 1]).toContain('goal:paused');
    expect(frame.cursor).toMatchObject({ column: 2 + stringWidth('继续验证'), visible: true });
  });

  it('uses a purple Goal override while preserving and restoring the underlying base mode', () => {
    const active = reduce([
      { type: 'agentModeChanged', snapshot: { baseMode: 'auto', pendingBaseMode: null } },
      {
        type: 'goalEvent',
        event: {
          type: 'goal_restored',
          goal: {
            goalId: 'goal-mode-overlay',
            revision: 1,
            objective: 'Finish mode rendering',
            status: 'active',
            tokensUsed: 0,
            timeUsedMs: 0,
            continuationCount: 0,
            updatedAt: 100,
          },
        },
      },
    ]);
    const activeFrame = renderTuiUiFrame(active, { width: 80, height: 8 });

    const status = renderFrameRows(activeFrame).at(-1);
    expect(status).toMatch(/^AUTO\b/u);
    expect(status).toContain('goal:active');
    expect(activeFrame.rows.at(-1)?.[0].style.foreground).toEqual({
      kind: 'rgb',
      r: 196,
      g: 144,
      b: 255,
    });

    const cleared = tuiUiReducer(active, {
      type: 'goalEvent',
      event: { type: 'goal_cleared', goalId: 'goal-mode-overlay', reason: 'done' },
    });
    const clearedFrame = renderTuiUiFrame(cleared, { width: 80, height: 8 });
    expect(renderFrameRows(clearedFrame).at(-1)).toMatch(/^AUTO\b/u);
    expect(renderFrameRows(clearedFrame).at(-1)).not.toContain('goal:active');
    expect(clearedFrame.rows.at(-1)?.[0].style.foreground).toEqual({
      kind: 'rgb',
      r: 255,
      g: 189,
      b: 92,
    });
  });

  it.each([80, 120])('keeps the #150 Goal escape commands visible at %i columns', width => {
    const state = reduce([
      {
        type: 'goalEvent',
        event: {
          type: 'goal_updated',
          reason: 'turn_finalized',
          goal: {
            goalId: 'goal-autonomy-limit',
            revision: 5,
            objective: 'Unexpected autonomous lifecycle test',
            status: 'paused',
            tokensUsed: 581625,
            timeUsedMs: 60 * 60 * 1000,
            continuationCount: 5,
            automaticContinuationStreak: 5,
            updatedAt: 100,
            stopReason:
              'Goal paused. Review progress, then use /goal resume to continue or /goal clear to leave Goal mode.',
          },
        },
      },
    ]);

    const status = footer(state, width);
    expect(status).toContain('goal:paused');
    expect(status).toContain('/goal resume');
    expect(status).toContain('/goal clear');
  });

  it('shows a budget-limited Goal and its recovery action at 80 columns', () => {
    const state = reduce([
      {
        type: 'goalEvent',
        event: {
          type: 'goal_updated',
          reason: 'durable_turn_commit',
          goal: {
            goalId: 'goal-budget-status',
            objective: 'Finish with verified evidence',
            revision: 2,
            status: 'budget_limited',
            tokensUsed: 60,
            tokenBudget: 50,
            timeUsedMs: 3000,
            continuationCount: 1,
            updatedAt: 100,
          },
        },
      },
    ]);
    const status = footer(state, 80);
    expect(status).toContain('BUILD');
    expect(status).toContain('goal:budget_limited /goal budget');
    expect(status).toContain('tokens:60/50');
  });

  it.each([
    [14, 6],
    [8, 4],
    [4, 2],
  ])('keeps %i terminal rows bounded to %i visible composer rows', (height, editorHeight) => {
    const lines = Array.from({ length: 20 }, (_, index) => `line-${index}`);
    const value = lines.join('\n');
    const view = (cursor: number) =>
      renderTuiUiFrame(reduce([{ type: 'setPrompt', value, cursor }]), { width: 30, height });
    const tail = view(value.length);
    const tailRows = renderFrameRows(tail);
    const editor = (rows: string[]) =>
      rows.slice(-editorHeight - 1, -1).map(row => row.slice(2).trimEnd());

    expect(editor(tailRows)).toEqual(lines.slice(-editorHeight));
    expect(tailRows[tail.cursor.row]).toContain('line-19');
    expect(tailRows.at(-1)).toMatch(/^BUILD\b/u);
    expect(tail.cursor).toMatchObject({ column: 2 + 'line-19'.length, visible: true });

    const head = view(0);
    expect(editor(renderFrameRows(head))).toEqual(lines.slice(0, editorHeight));
    expect(head.rows[head.cursor.row][head.cursor.column].char).toBe('l');
  });

  it('renders correctly at narrow width 30', () => {
    const state = reduce([
      { type: 'appendTranscript', entry: { id: 'u1', role: 'user', content: 'hello' } },
      { type: 'setStatus', message: 'model=gpt-4o  ctx=50%' },
    ]);
    const frame = renderTuiUiFrame(state, { width: 30, height: 10 });
    const rows = renderFrameRows(frame);
    expect(rows[frame.cursor.row].trimEnd()).toBe('›');
    expect(rows[frame.cursor.row + 1]).toMatch(/^BUILD\b/u);
    expect(rows[frame.cursor.row + 1]).toContain('gpt-4o');
    expect(rows[frame.cursor.row + 1]).toContain('CTX=50%');
  });

  it('puts the caret in the modal search field while the session chooser is open', () => {
    const session: SessionMeta = {
      id: '12345678-aaaa-bbbb-cccc-123456789000',
      projectPath: '/tmp/project',
      model: 'glm-5',
      startTime: 1,
      tokenCount: 0,
      cost: 0,
      messageCount: 2,
      historySizeBytes: 2048,
      name: 'demo session',
    };
    const state = reduce([
      { type: 'appendTranscript', entry: { id: 'u1', role: 'user', content: 'resume' } },
      { type: 'showSessionPicker', request: { title: 'Resume', sessions: [session] } },
    ]);
    const frame = renderTuiUiFrame(state, { width: 72, height: 10 });
    const rows = renderFrameRows(frame);
    expect(rows.slice(0, frame.cursor.row).join('\n')).toContain('Sessions: Resume');
    expect(rows[frame.cursor.row]).toContain('› Search sessions');
    expect(rows[frame.cursor.row + 1]).toContain('demo session');
    expect(rows.at(-1)).toContain('Enter resume');
    expect(frame.cursor.visible).toBe(true);
  });

  it.each([
    [10, 4],
    [5, 3],
    [2, 2],
    [1, 1],
  ])('fits the real %i×%i terminal with an owned editing cursor', (width, height) => {
    const draft = 'draft line\n第二行 x';
    const state = reduce([
      { type: 'appendTranscript', entry: { id: 'u1', role: 'user', content: 'hello' } },
      { type: 'setPrompt', value: draft, cursor: draft.length },
      { type: 'setProcessing', processing: true },
    ]);
    const frame = renderTuiUiFrame(state, { width, height });
    expect(frame).toMatchObject({ width, height });
    expect(frame.cursor.row).toBeGreaterThanOrEqual(0);
    expect(frame.cursor.row).toBeLessThan(height);
    expect(frame.cursor.column).toBeLessThan(width);
    expect(frame.cursor.visible).toBe(true);
    expect(renderFrameRows(frame).every(row => stringWidth(row) === width)).toBe(true);
    expect(state.prompt.value).toBe(draft);
  });

  it('keeps double-width draft glyphs inside a one-column frame', () => {
    const draft = '第一行\n第二行';
    const state = reduce([{ type: 'setPrompt', value: draft, cursor: draft.length }]);
    const frame = renderTuiUiFrame(state, { width: 1, height: 6 });

    expect(renderFrameRows(frame).every(row => stringWidth(row) === 1)).toBe(true);
    expect(frame.cursor).toMatchObject({ column: 0, visible: true });
    expect(state.prompt.value).toBe(draft);
  });

  it('handles wrap for entries containing CJK characters', () => {
    // CJK characters are width 2 each; ensure wrapping does not split a character
    const state = reduce([
      { type: 'appendTranscript', entry: { id: 'a1', role: 'assistant', content: '你好世界' } },
    ]);
    const frame = renderTuiUiFrame(state, { width: 24, height: 8 });
    const rows = renderFrameRows(frame);
    // Each CJK char = 2 cells wide, 10 cells = "你好世界" → 20 cells
    // With width 24 and no prefix, it should fit on one line
    const visible = rows.filter(row => row.includes('你好世界'));
    expect(visible.length).toBeGreaterThanOrEqual(1);
  });

  it('preserves prompt cursor position after resize', () => {
    const state = reduce([{ type: 'setPrompt', value: 'hello world', cursor: 6 }]);
    for (const [width, height] of [
      [40, 12],
      [80, 24],
    ]) {
      const frame = renderTuiUiFrame(state, { width, height });
      const { row, column, visible } = frame.cursor;
      expect(visible).toBe(true);
      expect(frame.rows[row][column].char).toBe('w');
      expect(renderFrameRows(frame)[row + 1]).toMatch(/^BUILD\b/u);
    }
  });

  it.each([24, 62, 154])(
    'fills an empty composer to %i columns without printable padding',
    width => {
      const frame = renderTuiUiFrame(initialTuiUiState, { width, height: 8 });
      const row = frame.rows[frame.cursor.row];
      const background = row[width - 1].style.background;
      expect(background).toBeDefined();
      expect(row[0].style.background).toEqual(background);
      expect(row[0].char).toBe('›');
      expect(trimFrameRow(row).length).toBeLessThanOrEqual(2);
    }
  );

  // --- v0.2.19 completion: long status truncation ---

  it('truncates super-long status text to fit the frame width', () => {
    const state = reduce([
      { type: 'appendTranscript', entry: { id: 'u1', role: 'user', content: 'hello' } },
      {
        type: 'setStatus',
        message:
          'model=gpt-4o-very-long-model-name  ctx=85%  tokens=123456/200000  session=abc-def-ghi-jkl-mno-pqr',
      },
    ]);
    const frame = renderTuiUiFrame(state, { width: 30, height: 10 });
    const rows = renderFrameRows(frame);
    const statusRow = rows[frame.cursor.row + 1];
    expect(stringWidth(statusRow)).toBe(30);
    expect(statusRow).toContain('CTX=85%');
    expect(statusRow).toContain('gpt-4o');
    expect(statusRow).toContain('…');
    expect(rows[frame.cursor.row].trimEnd()).toBe('›');
  });

  it('renders the active transcript and prompt at viewport-relative positions', () => {
    const state = reduce([
      // Tool entries are LIVE (not auto-finalized) — they appear in the live region.
      { type: 'appendTranscript', entry: { id: 't1', role: 'tool', content: '#1 grep pattern' } },
      { type: 'setStatus', message: 'model=glm-5' },
      { type: 'setPrompt', value: 'test', cursor: 4 },
    ]);

    const height = 18;
    const frame = renderTuiUiFrame(state, { width: 40, height });
    const rows = renderFrameRows(frame);

    expect(frame.height).toBe(height);
    const { row } = frame.cursor;
    expect(rows.slice(0, row).join('\n')).toContain('• #1 grep pattern');
    expect(rows[row].trimEnd()).toBe('› test');
    expect(rows.slice(row + 1)).toEqual([expect.stringContaining('BUILD')]);
    expect(rows[row + 1]).toContain('glm-5');
    expect(frame.cursor).toMatchObject({ column: 6, visible: true });
  });

  it('keeps a bounded queue preview above the activity and composer while working', () => {
    const state = reduce([
      { type: 'setProcessing', processing: true },
      { type: 'setStatus', message: 'model=a-very-long-model-name-for-the-footer' },
      {
        type: 'followupQueueChanged',
        snapshot: {
          items: [{ id: 'q1', text: 'private follow-up', queuedAt: 0, revision: 1 }],
          limit: 16,
        },
      },
    ]);
    const frame = renderTuiUiFrame(state, { width: 24, height: 8 });
    const rows = renderFrameRows(frame);
    expect(rows[frame.cursor.row - 1]).toContain('Working');
    expect(rows[frame.cursor.row - 2]).toContain('Next turn 1/16 · pri');
    expect(rows[frame.cursor.row + 1]).not.toContain('QUEUE 1/16');
    const tiny = renderFrameRows(renderTuiUiFrame(state, { width: 24, height: 3 }));
    expect(tiny.at(-1)).toContain('QUEUE 1/16');
  });

  it('displays finalized history and a mutable tail from the same records', () => {
    const state = reduce([
      { type: 'appendTranscript', entry: { id: 'u1', role: 'user', content: 'first entry' } },
      { type: 'appendTranscript', entry: { id: 'u2', role: 'user', content: 'recent entry' } },
      {
        type: 'appendTranscript',
        entry: { id: 'a1', role: 'assistant', content: 'streaming entry', live: true },
      },
    ]);
    const opts = { width: 40, height: 18, transcriptPager: new TranscriptPager() };
    const chat = renderFrameRows(renderTuiUiFrame(state, opts)).join('\n');
    const history = renderTranscriptPagerFrame(state, opts);
    expect(chat).toContain('first entry');
    expect(chat).toContain('recent entry');
    expect(chat).toContain('streaming entry');
    expect(chat).toContain('BUILD');
    expect(history.cursor.visible).toBe(false);
    expect(renderFrameRows(history).join('\n')).toContain('streaming entry');
  });

  it('fits the startup banner in its own rows until the first transcript entry', () => {
    const startupRows = [
      [{ text: 'Standalone banner that is much longer than this terminal', style: {} }],
    ];
    const options = { width: 24, height: 8, startupRows };
    const initial = renderFrameRows(renderTuiUiFrame(initialTuiUiState, options));
    expect(initial[0]).toBe('Standalone banner that i');
    expect(initial[1].trim()).toBe('');

    const state = reduce([
      {
        type: 'appendTranscript',
        entry: { id: 'start', role: 'assistant', content: 'First answer' },
      },
    ]);
    expect(renderFrameRows(renderTuiUiFrame(state, options)).join('\n')).not.toContain('banner');
  });
});
