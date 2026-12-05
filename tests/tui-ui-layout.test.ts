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

const promptTopRail = '┌─';
const promptBottomRail = '└─';

function reduce(actions: TuiUiAction[]) {
  return actions.reduce(tuiUiReducer, initialTuiUiState);
}

describe('tui-ui layout', () => {
  beforeEach(() => resetToolEventSequence());

  it('renders transcript tail, status, and prompt into one frame with owned cursor', () => {
    const state = reduce([
      { type: 'appendTranscript', entry: { id: 'u1', role: 'user', content: '你好' } },
      { type: 'appendTranscript', entry: { id: 'a1', role: 'assistant', content: '收到' } },
      { type: 'setStatus', message: 'model=glm-5' },
      { type: 'setPrompt', value: '开源小？事收到', cursor: '开源小？'.length },
    ]);

    const frame = renderTuiUiFrame(state, { width: 32, height: 10 });
    const rows = renderFrameRows(frame);

    expect(rows[0].trim()).toBe('');
    expect(rows[1]).toContain('› 你好');
    expect(rows[2].trim()).toBe('');
    expect(rows[3]).toContain('收到');
    expect(rows[6]).toContain('BUILD');
    expect(rows[6]).toContain('model=glm-5');
    expect(rows[7].trimEnd()).toBe(promptTopRail);
    expect(rows[8]).toContain('│ › 开源小？事收到');
    expect(rows[9].trimEnd()).toBe(promptBottomRail);
    expect(frame.cursor).toEqual({
      row: 8,
      column: 4 + 8,
      visible: true,
    });
  });

  it('keeps the mode name first without a MODE prefix even when statusLine omits it or the terminal is narrow', () => {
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

    expect(rows[4]).toMatch(/^BUILD → PLAN NEXT/u);
    expect(rows[4]).not.toContain('MODE');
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

    const status = renderFrameRows(renderTuiUiFrame(state, { width: 78, height: 8 }))[4];
    expect(status).toContain('BUILD');
    expect(status).toContain('model=ark-code-latest');
    expect(status).toContain('CTX=14%');
  });

  it('keeps live activity and context visible with a long model name at 42 columns', () => {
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
    const rows = renderFrameRows(renderTuiUiFrame(state, { width: 42, height: 8 }));
    expect(rows[3]).toContain('⠋ Working · Esc to interrupt');
    expect(rows[4]).toContain('BUILD │ Working │ CTX=6%');
    expect(rows[4]).toContain('model=');
    expect(rows[4]).toContain('…');
    expect(rows[5].trimEnd()).toBe(promptTopRail);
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
    const status = renderFrameRows(renderTuiUiFrame(state, { width: 41, height: 8 }))[4];
    expect(status).toContain('COMPACTING');
    expect(status).toContain('Working');
  });

  it('keeps wide graphemes on both sides of a middle cursor in a long draft', () => {
    const before = '前文 '.repeat(25) + 'LEFT';
    const after = '👩‍💻右边文字 ' + '后续 '.repeat(25);
    const value = before + after;
    const state = reduce([{ type: 'setPrompt', value, cursor: before.length }]);
    const frame = renderTuiUiFrame(state, { width: 42, height: 8 });
    const prompt = renderFrameRows(frame)[frame.cursor.row];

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
      const top = rows.findIndex(row => row.startsWith(promptTopRail));
      return rows.slice(top + 1, -1).map(row => row.slice(4).trimEnd());
    };
    const wide = view(40);
    const narrow = view(18);
    expect(composerLines(wide)).toEqual(draft.split('\n'));
    expect(composerLines(narrow)).toEqual(['0123456789AB', 'CDEF中文👩‍💻末', '尾', '第二行']);
    const tiny = view(10, 4);
    expect(tiny.cursor.row).toBe(3);
    for (const frame of [wide, narrow, tiny, view(40)]) {
      expect(frame.rows[frame.cursor.row][frame.cursor.column].char).toBe('👩‍💻');
      expect(state.prompt).toMatchObject({ value: draft, cursor });
      expect(renderFrameRows(frame).join('\n')).toContain('BUILD');
    }
    expect(renderFrameRows(narrow).join('\n')).toContain('History');
  });

  it('moves the cursor between visual and explicit rows at Unicode boundaries', () => {
    const draft = 'abcdefA👩‍💻B\n中';
    const draftWidth = 12;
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
    'renders %s mode badge, rail and marker over the prompt background',
    (mode, label, rgb) => {
      const state = reduce([
        { type: 'agentModeChanged', snapshot: { baseMode: mode, pendingBaseMode: null } },
        { type: 'setPrompt', value: 'draft', cursor: 5 },
      ]);
      const frame = renderTuiUiFrame(state, { width: 40, height: 8 });
      const rows = renderFrameRows(frame);
      const expected = { kind: 'rgb', ...rgb };

      expect(rows[4]).toContain(label);
      expect(frame.rows[4][0].style.foreground).toEqual(expected);
      expect(frame.rows[5][0].style.foreground).toEqual(expected);
      expect(frame.rows[6][0].style.foreground).toEqual(expected);
      expect(frame.rows[6][2].style.foreground).toEqual(expected);
      expect(frame.rows[6][4].style.background).toEqual(frame.rows[6][39].style.background);
      expect(frame.rows[6][39].style.background).toBeDefined();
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
    expect(rows[1]).toContain('›  1 12345678  demo session');
    expect(rows[1]).toContain('2.0 KB');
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

    expect(rows).toContain('Tool Permission: exec_command');
    expect(rows).toContain('npm publish --dry-run');
    expect(rows).toContain('requires confirmation');
    expect(rows).toContain('› Deny exec_command');
    expect(rows).not.toContain('Always allow');
    expect(state.transcript.map(entry => entry.content)).toEqual(['old transcript']);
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
    expect(commandRows[5]).toContain('› /status');
    expect(commandRows[6]).toContain('BUILD');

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
    expect(renderFrameRows(fileFrame).join('\n')).toContain('Files "src/c"');
    expect(renderFrameRows(fileFrame).join('\n')).toContain('file src/cli.ts');

    const shortcutFrame = renderTuiUiFrame(reduce([{ type: 'showShortcuts' }]), {
      width: 72,
      height: 10,
    });
    expect(renderFrameRows(shortcutFrame).join('\n')).toContain('/ commands');
    expect(renderFrameRows(shortcutFrame).join('\n')).toContain('Ctrl+C interrupt');
  });

  it('overwrites only the rows occupied by a composer picker and restores the live transcript', () => {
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
      items: [{ value: 'resume', label: '/resume', description: 'Resume a saved session' }],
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
    const menuRow = height - 5;
    const menuRows = renderFrameRows(menu);
    expect(menuRows[menuRow]).toMatch(/^› \/resume +Resume a saved session/u);
    expect(menuRows[menuRow]).not.toContain('历史');
    expect(menu.rows.filter((row, index) => index !== menuRow)).toEqual(
      base.rows.filter((row, index) => index !== menuRow)
    );
    expect(menu.cursor).toEqual(base.cursor);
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

  it('renders tool timeline transcript rows without disturbing status or prompt', () => {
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

    const rows = renderFrameRows(renderTuiUiFrame(state, { width: 72, height: 10 }));

    expect(rows.join('\n')).toContain('• #1 read_file src/index.ts (12 ms)');
    expect(rows.join('\n')).toContain('artifact tool-1');
    expect(rows[6]).toContain('model=gpt-4o');
    expect(rows[8]).toContain('│ ›');
  });

  it('shows only active tools in the live timeline and removes them after finish', () => {
    const started = reduce([
      {
        type: 'toolStarted',
        event: makeToolStartedEvent({
          callId: 'call_00_shared-prefix-a',
          name: 'exec_command',
          sequence: 7,
        }),
      },
    ]);
    const runningRows = renderFrameRows(renderTuiUiFrame(started, { width: 72, height: 10 }));
    expect(runningRows.some(row => row.trimEnd() === '⚙ #7 exec_command')).toBe(true);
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
    const readyRows = renderFrameRows(renderTuiUiFrame(finished, { width: 72, height: 10 }));
    expect(readyRows.join('\n')).not.toContain('⚙ #7');
    expect(finished.statusState.activeTools).toBe(0);
  });

  // --- 切片1: golden frame tests ---

  it('renders correctly at minimum supported dimensions (24x8)', () => {
    const state = reduce([
      { type: 'appendTranscript', entry: { id: 'u1', role: 'user', content: 'hello' } },
      { type: 'appendTranscript', entry: { id: 'a1', role: 'assistant', content: 'ok' } },
    ]);
    const frame = renderTuiUiFrame(state, { width: 24, height: 8 });
    const rows = renderFrameRows(frame);
    expect(rows).toHaveLength(8);
    // Prompt box must occupy the bottom 3 rows
    expect(rows[5].trimEnd()).toBe(promptTopRail);
    expect(rows[6]).toContain('│ ›');
    expect(rows[7].trimEnd()).toBe(promptBottomRail);
    // Status row is above prompt (height=8 → status row = 4)
    expect(rows[4]).toContain('BUILD');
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
      expect(rows.at(-4)?.trimEnd()).toBe(promptTopRail);
      expect(rows.at(-1)?.trimEnd()).toBe(promptBottomRail);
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
    const rows = renderFrameRows(renderTuiUiFrame(state, { width: 120, height: 8 }));
    const status = rows[4];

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

    const status = renderFrameRows(renderTuiUiFrame(state, { width: 120, height: 8 }))[4];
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

      const status = renderFrameRows(renderTuiUiFrame(state, { width, height: 8 }))[4];
      expect(status).toContain('GOAL · BUILD');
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
    const status = renderFrameRows(renderTuiUiFrame(state, { width: 180, height: 8 }))[4];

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
    const status = renderFrameRows(renderTuiUiFrame(state, { width: 220, height: 8 }))[4];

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

    const status = renderFrameRows(renderTuiUiFrame(state, { width: 80, height: 8 }))[4];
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

    expect(rows[4]).toContain('goal:paused');
    expect(rows[5].trimEnd()).toBe(promptTopRail);
    expect(rows[6]).toContain('│ › 继续验证');
    expect(rows[7].trimEnd()).toBe(promptBottomRail);
    expect(frame.cursor.visible).toBe(true);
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

    expect(renderFrameRows(activeFrame)[4]).toContain('GOAL · AUTO');
    expect(activeFrame.rows[4][0].style.foreground).toEqual({
      kind: 'rgb',
      r: 196,
      g: 144,
      b: 255,
    });

    const cleared = tuiUiReducer(active, {
      type: 'goalEvent',
      event: { type: 'goal_cleared', goalId: 'goal-mode-overlay', reason: 'done' },
    });
    expect(renderFrameRows(renderTuiUiFrame(cleared, { width: 80, height: 8 }))[4]).toContain(
      'AUTO'
    );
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

    const status = renderFrameRows(renderTuiUiFrame(state, { width, height: 8 }))[4];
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
    const status = renderFrameRows(renderTuiUiFrame(state, { width: 80, height: 8 }))[4];
    expect(status).toContain('BUILD');
    expect(status).toContain('goal:budget_limited /goal budget');
    expect(status).toContain('tokens:60/50');
  });

  it('keeps a long multi-line prompt inside a bounded, closed viewport', () => {
    const value = Array.from({ length: 20 }, (_, index) => `line-${index}`).join('\n');
    const state = reduce([{ type: 'setPrompt', value, cursor: value.length }]);
    const frame = renderTuiUiFrame(state, { width: 30, height: 8 });
    const rows = renderFrameRows(frame);

    expect(rows[0]).toContain('BUILD');
    expect(rows.filter(row => row.startsWith('┌'))).toHaveLength(1);
    expect(rows.filter(row => row.startsWith('└'))).toHaveLength(1);
    expect(rows[1].trimEnd()).toBe(promptTopRail);
    expect(rows[7].trimEnd()).toBe(promptBottomRail);
    for (const row of rows.slice(2, 7)) {
      expect(row.startsWith('│')).toBe(true);
      expect(row.trimEnd().endsWith('│')).toBe(false);
    }
    expect(rows.join('\n')).toContain('line-19');
    expect(frame.cursor.row).toBeGreaterThanOrEqual(2);
    expect(frame.cursor.row).toBeLessThan(7);
    expect(frame.cursor.column).toBeLessThan(29);
  });

  it('renders correctly at narrow width 30', () => {
    const state = reduce([
      { type: 'appendTranscript', entry: { id: 'u1', role: 'user', content: 'hello' } },
      { type: 'setStatus', message: 'model=gpt-4o  ctx=50%' },
    ]);
    const frame = renderTuiUiFrame(state, { width: 30, height: 10 });
    const rows = renderFrameRows(frame);
    // Prompt box must be at fixed offset from bottom
    expect(rows[7].trimEnd()).toBe(promptTopRail);
    expect(rows[8]).toContain('│ ›');
    expect(rows[9].trimEnd()).toBe(promptBottomRail);
    // Status row must be above prompt
    expect(rows[6]).toContain('BUILD');
    expect(rows[6]).toContain('model=gpt-4o');
  });

  it('does not overlap status, prompt, and overlay regions', () => {
    // If an overlay is active, it must be rendered in the transcript area,
    // not overwriting the prompt or status rows.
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
    // Overlay occupies transcript rows, not status/prompt rows
    expect(rows[6]).toContain('BUILD'); // status
    expect(rows[7]).toContain('┌'); // prompt top border
    expect(rows[8]).toContain('│ ›'); // prompt input
    expect(rows[9]).toContain('└'); // prompt bottom border
    // Overlay is in the transcript area
    expect(rows[0]).toContain('Sessions');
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
    expect(frame.cursor.row).toBe(height - 1);
    expect(frame.cursor.column).toBeLessThan(width);
    expect(frame.cursor.visible).toBe(true);
    expect(renderFrameRows(frame).every(row => stringWidth(row) === width)).toBe(true);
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
    const state = reduce([{ type: 'setPrompt', value: 'hello world', cursor: 5 }]);
    // Simulate two consecutive renders at different sizes
    const frame1 = renderTuiUiFrame(state, { width: 40, height: 12 });
    const frame2 = renderTuiUiFrame(state, { width: 80, height: 24 });
    // Cursor should be visible and on the prompt row in both frames
    expect(frame1.cursor.visible).toBe(true);
    expect(frame2.cursor.visible).toBe(true);
    // Prompt row is at height - 2 in both layouts
    expect(frame1.cursor.row).toBe(10); // 12 - 2
    expect(frame2.cursor.row).toBe(22); // 24 - 2
  });

  it.each([24, 62, 154])(
    'fills an empty composer to %i columns without printable padding',
    width => {
      const frame = renderTuiUiFrame(initialTuiUiState, { width, height: 8 });
      const promptRows = frame.rows.slice(-3);
      const background = promptRows[0][width - 1].style.background;

      expect(background).toBeDefined();
      expect(promptRows.map(row => row[width - 1].style.background)).toEqual([
        background,
        background,
        background,
      ]);
      expect(promptRows.map(row => trimFrameRow(row).length)).toEqual([2, 3, 2]);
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
    // Status row must not exceed frame width
    const statusRow = rows[6];
    expect(statusRow.length).toBeLessThanOrEqual(30);
    // Status row must still contain the key prefix
    expect(statusRow).toContain('model=');
    // Prompt box must be intact
    expect(rows[7].trimEnd()).toBe(promptTopRail);
    expect(rows[9].trimEnd()).toBe(promptBottomRail);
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
    // The composer occupies the last three rows.
    expect(rows[15].trimEnd()).toBe(promptTopRail);
    expect(rows[16]).toContain('│ › test');
    expect(rows[17].trimEnd()).toBe(promptBottomRail);
    // status at bandRows-4 = 14
    expect(rows[14]).toContain('BUILD');
    expect(rows[14]).toContain('model=glm-5');
    // live transcript visible in rows above status
    expect(rows[0]).toContain('• #1 grep pattern');
    expect(frame.cursor.visible).toBe(true);
    expect(frame.cursor.row).toBe(16);
  });

  it('keeps the bordered composer at ordinary small terminal sizes', () => {
    const state = reduce([{ type: 'setPrompt', value: 'min', cursor: 3 }]);

    const height = 8;
    const frame = renderTuiUiFrame(state, { width: 24, height });

    expect(frame.height).toBe(8);
    const rows = renderFrameRows(frame);
    // The composer occupies the last three rows.
    expect(rows[5]).toContain('┌');
    expect(rows[6]).toContain('│ › min');
    expect(rows[7]).toContain('└');
    // status at bandRows-4 = 4
    expect(rows[4]).toContain('BUILD');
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
