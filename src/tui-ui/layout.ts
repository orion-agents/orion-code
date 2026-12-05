import stringWidth from 'string-width';
import { createTuiFrame, setFrameCursor, writeFrameText, type TuiFrame } from '../tui-core/frame';
import {
  DEFAULT_THEME,
  sanitizeTerminalText,
  type StyledRow,
  type TuiTheme,
} from '../tui-core/style';
import { floorGraphemeBoundary, segmentGraphemes } from '../runtime/composer/grapheme';
import { getPromptVisualLines, type PromptVisualLine } from '../runtime/composer/layout';
import {
  createEditPreviewPickerState,
  createModelPickerState,
  createPermissionDecisionPickerState,
} from '../runtime/ui-view-model';
import { formatBytes } from '../services/format';
import type { TuiTranscriptRecord, TuiUiState } from './state';
import { layoutTranscriptEntry, writeStyledRowToFrame } from './transcript-layout';
import { TranscriptPager } from './transcript-pager';
import { createTuiChromeViewModel } from './chrome-view-model';
import { pixelHunterBadge } from './pixel-mascot';
import type { TuiStatusItem } from '../services/global-config';
import type { TuiStyle } from '../tui-core/style';
import type { TuiChromeSegment } from './chrome-view-model';

export type TranscriptRecordLayout = (entry: TuiTranscriptRecord, width: number) => StyledRow[];

export interface TuiTranscriptLayoutOptions {
  /** Optional width for transcript content within the viewport. */
  transcriptWidth?: number;
  theme?: TuiTheme;
  toolOutputMode?: 'adaptive' | 'collapsed' | 'full';
  /** Runner-provided cached layout. Pure render callers use the shared default. */
  layoutTranscriptRecord?: TranscriptRecordLayout;
  statusLine?: readonly TuiStatusItem[];
  mascot?: boolean;
  animationFrame?: number;
}

export interface TuiLayoutOptions extends TuiTranscriptLayoutOptions {
  width: number;
  height: number;
  maxTranscriptRows?: number;
  transcriptPager?: TranscriptPager;
  startupRows?: readonly StyledRow[];
}

const PROMPT_BORDER_ROWS = 2;
const PROMPT_TEXT_START = 4;
const BOX_MIN_WIDTH = 12;
const MAX_TIMELINE_ROWS = 6;
const MAX_COMPOSER_PICKER_ROWS = 6;
const STATUS_ROWS = 1;
const ACTIVITY_SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧'] as const;

export interface TuiLayoutBudget {
  promptLineCount: number;
  promptRows: number;
  promptBorderRows: number;
  timelineRows: number;
  activityRows: number;
  statusRows: number;
  transcriptRows: number;
}

/**
 * Compute a dynamic layout budget for the given terminal height and prompt.
 *
 * The prompt box grows with the number of visual rows; the timeline appears
 * only when there is activity to show
 * (tools running / subtasks). Remaining rows go to the transcript, which is the
 * scrollable history region. For a single-line prompt with no activity this
 * collapses to the original fixed layout (prompt = 3 rows at the bottom).
 */
function computeBudget(
  width: number,
  height: number,
  state: TuiUiState,
  visualPromptRows: number
): TuiLayoutBudget {
  const promptBorderRows = height >= 5 && width >= BOX_MIN_WIDTH ? PROMPT_BORDER_ROWS : 0;
  const statusRows = height > 1 ? STATUS_ROWS : 0;
  const activityRows = state.processing && height >= 4 ? 1 : 0;
  const conversationRows = height - promptBorderRows - statusRows - activityRows;
  const historyRow = state.transcript.length > 0 || state.overlay ? 1 : 0;
  const maxPromptLines = promptBorderRows ? Math.max(1, conversationRows - historyRow) : 1;
  const promptLineCount = Math.min(visualPromptRows, maxPromptLines);
  const promptRows = promptBorderRows + promptLineCount;
  const available = conversationRows - promptLineCount;
  const timelineRows = Math.min(
    MAX_TIMELINE_ROWS,
    countTimelineEntries(state),
    Math.max(0, available - 1)
  );
  return {
    promptLineCount,
    promptRows,
    promptBorderRows,
    timelineRows,
    activityRows,
    statusRows,
    transcriptRows: available - timelineRows,
  };
}

function countTimelineEntries(state: TuiUiState): number {
  return activeSubtaskTimelineEntries(state).length + activeToolStarts(state).length;
}

function activeToolStarts(state: TuiUiState) {
  const finishedCallIds = new Set(
    state.runtimeToolEvents.filter(event => event.type === 'finished').map(event => event.callId)
  );
  return state.runtimeToolEvents.filter(
    event => event.type === 'started' && !finishedCallIds.has(event.callId)
  );
}

function activeSubtaskTimelineEntries(state: TuiUiState) {
  return state.subtaskTimeline.filter(
    entry => entry.state === 'queued' || entry.state === 'running'
  );
}

export function renderTuiUiFrame(state: TuiUiState, options: TuiLayoutOptions): TuiFrame {
  const frame = createTuiFrame(options.width, options.height);
  const prompt = layoutPrompt(state.prompt.value, state.prompt.cursor, frame.width);
  const budget = computeBudget(frame.width, frame.height, state, prompt.lines.length);
  const transcriptRows = Math.max(
    0,
    Math.min(options.maxTranscriptRows ?? budget.transcriptRows, budget.transcriptRows)
  );
  const promptTop = frame.height - budget.promptRows;
  const statusRow = promptTop - budget.statusRows;
  const activityRow = statusRow - budget.activityRows;
  const timelineTop = activityRow - budget.timelineRows;
  const pager = options.transcriptPager ?? new TranscriptPager();
  const fullPicker =
    state.overlay && state.overlay.type !== 'commands' && state.overlay.type !== 'files';

  if (!fullPicker) {
    if (!state.transcript.length && options.startupRows) {
      options.startupRows.slice(0, transcriptRows).forEach((row, index) => {
        let available = frame.width;
        const clipped: StyledRow = [];
        for (const span of row) {
          const text = truncateCells(span.text, available);
          if (text.length === 0) break;
          clipped.push({ ...span, text });
          available -= stringWidth(text);
        }
        writeStyledRowToFrame(frame, index, clipped);
      });
    } else {
      renderTranscript(frame, state, 0, transcriptRows, options, pager);
    }
  }
  if (!fullPicker && budget.timelineRows > 0)
    renderTimeline(frame, state, timelineTop, budget.timelineRows, options.theme);
  if (budget.statusRows) renderStatus(frame, state, statusRow, options, !pager.isFollowing);
  renderPrompt(frame, state, prompt, promptTop, budget, options.theme ?? DEFAULT_THEME);
  renderOverlay(frame, state.overlay, activityRow, timelineTop, options.theme ?? DEFAULT_THEME);
  if (budget.activityRows) renderActivity(frame, state, activityRow, options);

  return frame;
}

/** The full transcript view reads the same records as the chat viewport. */
export function renderTranscriptPagerFrame(
  state: TuiUiState,
  options: TuiLayoutOptions & {
    transcriptPager: TranscriptPager;
    onVisibleRecord?: (record: TuiTranscriptRecord) => void;
    olderRecords?: readonly TuiTranscriptRecord[];
    hasEarlierRecords?: boolean;
    loadingEarlierRecords?: boolean;
  }
): TuiFrame {
  const frame = createTuiFrame(options.width, options.height);
  const theme = options.theme ?? DEFAULT_THEME;
  const tail: TuiTranscriptRecord[] = activeToolStarts(state).map(event => ({
    id: `running-tool:${event.callId}`,
    role: 'tool',
    content: '',
    finalized: false,
    revision: 1,
    toolActivity: {
      state: 'running',
      name: event.name,
      detail: '',
      command: event.command,
      body: '',
      callId: event.callId,
      seq: event.sequence,
    },
  }));
  const pageOptions = {
    head: options.olderRecords,
    tail,
    hasEarlier: options.hasEarlierRecords,
    onVisibleRecord: options.onVisibleRecord,
  };
  const historyLayout = {
    ...options,
    layoutTranscriptRecord:
      options.layoutTranscriptRecord ??
      ((entry: TuiTranscriptRecord, width: number) =>
        layoutTranscriptEntry(entry, { width, theme, history: true })),
  };
  if (frame.height > 2) {
    writeFrameText(frame, 0, 0, ellipsizeCells('Transcript', frame.width), theme.brand);
    renderTranscript(
      frame,
      state,
      1,
      frame.height - 2,
      historyLayout,
      options.transcriptPager,
      pageOptions
    );
  } else {
    renderTranscript(
      frame,
      state,
      0,
      frame.height,
      historyLayout,
      options.transcriptPager,
      pageOptions
    );
  }
  if (frame.height > 2) {
    let navigation = 'PgUp/PgDn scroll';
    if (options.loadingEarlierRecords) navigation = 'Loading earlier messages…';
    else if (options.transcriptPager.nearStart) navigation = 'PgUp load earlier';
    writeFrameText(
      frame,
      frame.height - 1,
      0,
      ellipsizeCells(`${navigation} · Ctrl+T close`, frame.width),
      theme.statusText
    );
  }
  setFrameCursor(frame, 0, 0, false);
  return frame;
}

function renderTranscript(
  frame: TuiFrame,
  state: TuiUiState,
  startRow: number,
  maxRows: number,
  options: TuiTranscriptLayoutOptions,
  pager: TranscriptPager,
  pageOptions?: Parameters<TranscriptPager['rows']>[4]
): void {
  const width = resolveTranscriptWidth(frame.width, options.transcriptWidth);
  const rows = pager.rows(
    state.transcript,
    width,
    maxRows,
    (entry, columns) => layoutRecord(entry, columns, options),
    pageOptions
  );
  rows.forEach((row, index) => writeStyledRowToFrame(frame, startRow + index, row));
}

/** Render the activity timeline (subtasks + running tools) just above status. */
function renderTimeline(
  frame: TuiFrame,
  state: TuiUiState,
  top: number,
  maxRows: number,
  theme?: TuiTheme
): void {
  const items: string[] = [];
  for (const t of activeSubtaskTimelineEntries(state)) {
    const mark = t.state === 'running' ? '▶' : '◦';
    const label = t.summary ?? t.objective ?? t.role;
    const sequence = state.subtaskTimeline.findIndex(entry => entry.taskId === t.taskId) + 1;
    const identity = `${mark} #${sequence} ${t.role}`;
    items.push(`${identity} · ${singleLine(label)} · ${t.state}`);
  }
  for (const e of activeToolStarts(state)) {
    items.push(`⚙ #${e.sequence} ${e.command ? `${singleLine(e.command)} running` : e.name}`);
  }
  const visible = items.slice(-maxRows);
  visible.forEach((line, index) => {
    writeFrameText(
      frame,
      top + index,
      0,
      ellipsizeCells(line, frame.width),
      theme?.activityRunning
    );
  });
}

function renderStatus(
  frame: TuiFrame,
  state: TuiUiState,
  row: number,
  options: TuiTranscriptLayoutOptions,
  readingHistory: boolean
): void {
  if (row < 0) return;
  const chrome = createTuiChromeViewModel(state, options.statusLine);
  const mode = chrome.segments.find(segment => segment.id === 'mode');
  const secondary = chrome.segments
    .filter(segment => segment.id !== 'mode')
    .sort((a, b) => b.priority - a.priority);
  const theme = options.theme ?? DEFAULT_THEME;
  const separator = ' │ ';
  const separatorWidth = stringWidth(separator);
  const width = frame.width;
  let column = 0;

  const write = (text: string, style?: TuiStyle): void => {
    writeFrameText(frame, row, column, text, style);
    column += stringWidth(text);
  };

  if (mode) write(ellipsizeCells(mode.label, width), segmentStyle(mode, theme, state));

  if (readingHistory) {
    const hint = width >= 30 ? 'History · PgDn' : 'History';
    if (column + separatorWidth + stringWidth(hint) <= width) {
      if (column > 0) write(separator, theme.statusText);
      write(hint, theme.statusText);
    }
  }

  // Claim space for compact labels before letting any single long label expand.
  // A model name or Goal objective must not crowd out the current phase or queue.
  let remaining = width - column;
  const visible = secondary.flatMap(segment => {
    const label = singleLine(segment.label);
    const compact = segment.compactLabel
      ? singleLine(segment.compactLabel)
      : segment.id === 'model'
        ? ellipsizeCells(label, 10)
        : label;
    const needed = separatorWidth + stringWidth(compact);
    if (!compact || needed > remaining) return [];
    remaining -= needed;
    return [{ segment, label, compact }];
  });

  for (const { segment, label, compact } of visible) {
    const baseWidth = stringWidth(compact);
    const budget = baseWidth + remaining;
    const text =
      stringWidth(label) <= budget
        ? label
        : segment.id === 'model'
          ? ellipsizeCells(label, budget)
          : compact;
    remaining -= stringWidth(text) - baseWidth;
    if (column > 0) write(separator, theme.statusText);
    write(text, segmentStyle(segment, theme, state));
  }

  if (!state.processing && options.mascot !== false && width >= 48) {
    const badge = `${separator}${pixelHunterBadge(chrome.pose, options.animationFrame)}`;
    if (column + stringWidth(badge) <= width) write(badge, theme.mascot);
  }
}

function renderActivity(
  frame: TuiFrame,
  state: TuiUiState,
  row: number,
  options: TuiTranscriptLayoutOptions
): void {
  const theme = options.theme ?? DEFAULT_THEME;
  if (state.overlay?.type === 'permission') {
    writeFrameText(
      frame,
      row,
      0,
      truncateCells('◇ Waiting for approval', frame.width),
      theme.warning
    );
    return;
  }
  const spinner = ACTIVITY_SPINNER[(options.animationFrame ?? 0) % ACTIVITY_SPINNER.length];
  const phase =
    state.statusState.activeTools > 0
      ? 'Running tools'
      : state.statusState.activeSubtasks > 0
        ? 'Running agents'
        : 'Working';
  const label = `${spinner} ${phase} · Esc to interrupt`;
  writeFrameText(frame, row, 0, truncateCells(label, frame.width), theme.activityRunning);
}

function singleLine(value: string): string {
  return sanitizeTerminalText(value).replace(/\s+/gu, ' ').trim();
}

interface VisualPrompt {
  lines: PromptVisualLine[];
  cursorRow: number;
  cursorColumn: number;
  textStart: number;
}

function layoutPrompt(value: string, cursor: number, width: number): VisualPrompt {
  const compactGutter = width >= 4 ? 2 : 0;
  const textStart = width >= BOX_MIN_WIDTH ? PROMPT_TEXT_START : compactGutter;
  // The shared composer accounts for the ordinary prompt gutter. A compact
  // prompt can reclaim its unused columns. Tabs occupy one cell of preview
  // space while preserving all offsets into the original draft.
  const lines = getPromptVisualLines(
    value.replace(/\t/gu, ' '),
    width + PROMPT_TEXT_START - textStart
  );
  const offset = floorGraphemeBoundary(value, cursor);
  let cursorRow = lines.length - 1;
  while (cursorRow > 0 && lines[cursorRow].start > offset) cursorRow -= 1;
  const line = lines[cursorRow];
  const cursorColumn = stringWidth(line.content.slice(0, offset - line.start));
  return { lines, cursorRow, cursorColumn, textStart };
}

/** Move within the displayed draft before Up/Down hands off to input history. */
export function moveTuiPromptVisualCursor(
  value: string,
  cursor: number,
  width: number,
  direction: -1 | 1
): number | undefined {
  const { lines, cursorRow, cursorColumn } = layoutPrompt(value, cursor, width);
  const targetRow = cursorRow + direction;
  const target = lines[targetRow];
  if (!target) return undefined;

  const hasSoftBoundary = lines[targetRow + 1]?.start === target.end;
  let column = 0;
  let offset = target.start;
  for (const part of segmentGraphemes(target.content)) {
    const end = part.index + part.segment.length;
    const nextColumn = column + stringWidth(part.segment);
    // One offset at a soft wrap belongs to the next row. Walking up onto
    // that offset would leave the cursor in the current row.
    if (nextColumn > cursorColumn || (hasSoftBoundary && end === target.content.length)) break;
    column = nextColumn;
    offset = target.start + end;
  }
  return floorGraphemeBoundary(value, offset);
}

/** Draw a caret-bearing window of the visual rows without changing the draft. */
function renderPrompt(
  frame: TuiFrame,
  state: TuiUiState,
  prompt: VisualPrompt,
  top: number,
  budget: TuiLayoutBudget,
  theme: TuiTheme
): void {
  const { lines, cursorRow, cursorColumn, textStart } = prompt;
  const visibleCount = budget.promptLineCount;
  const framed = budget.promptBorderRows !== 0;
  const textTop = top + (framed ? 1 : 0);
  const first = Math.max(
    0,
    Math.min(cursorRow - Math.floor((visibleCount - 1) / 2), lines.length - visibleCount)
  );
  const background = theme.userBackground?.background;
  const borderStyle = { ...promptModeStyle(state, theme), background };
  const inputStyle = { ...theme.userText, background };
  const fillStyle = { background };
  for (let row = top; row < top + budget.promptRows; row += 1) {
    for (const cell of frame.rows[row]) cell.style = fillStyle;
  }

  if (framed) writeFrameText(frame, top, 0, '┌─', borderStyle);
  const availableWidth = frame.width - textStart - 1;
  lines.slice(first, first + visibleCount).forEach((line, index) => {
    const row = textTop + index;
    if (framed) writeFrameText(frame, row, 0, '│', borderStyle);
    if (textStart > 0 && (first + index === 0 || !framed)) {
      writeFrameText(frame, row, textStart - 2, '›', borderStyle);
    }
    const text =
      stringWidth(line.content) <= availableWidth
        ? line.content
        : truncateCells(line.content, availableWidth);
    writeFrameText(frame, row, textStart, text, inputStyle);
  });
  if (framed) writeFrameText(frame, top + budget.promptRows - 1, 0, '└─', borderStyle);

  setFrameCursor(frame, textTop + cursorRow - first, textStart + cursorColumn, true);
}

function promptModeStyle(state: TuiUiState, theme?: TuiTheme): TuiStyle | undefined {
  if (state.goal) return theme?.modeGoal;
  if (state.agentMode.baseMode === 'plan') return theme?.modePlan;
  if (state.agentMode.baseMode === 'auto') return theme?.modeAuto;
  return theme?.modeBuild;
}

function segmentStyle(
  segment: TuiChromeSegment,
  theme: TuiTheme | undefined,
  state: TuiUiState
): TuiStyle | undefined {
  switch (segment.tone) {
    case 'mode-goal':
      return theme?.modeGoal;
    case 'mode-plan':
      return theme?.modePlan;
    case 'mode-auto':
      return theme?.modeAuto;
    case 'mode-build':
      return theme?.modeBuild;
    case 'warning':
      return theme?.warning;
    case 'muted':
      return theme?.statusText;
    default:
      if (segment.id === 'queue') return theme?.queueBadge;
      if (segment.id === 'activity' && state.statusState.phase === 'error') return theme?.error;
      return theme?.statusText;
  }
}

function renderOverlay(
  frame: TuiFrame,
  overlay: TuiUiState['overlay'],
  maxRows: number,
  transcriptRows: number,
  theme: TuiTheme
): void {
  if (!overlay || maxRows <= 0) return;
  if (overlay.type === 'commands' || overlay.type === 'files') {
    renderComposerPicker(frame, overlay, transcriptRows, theme);
    return;
  }

  if (overlay.type === 'sessions') {
    const request = overlay.request;
    const visibleCount = Math.max(
      0,
      Math.min(maxRows - 1, request.maxVisibleItems ?? maxRows - 1, request.sessions.length)
    );
    const start = sessionPickerStartIndex(
      overlay.selectedIndex,
      visibleCount,
      request.sessions.length
    );
    const visibleSessions = request.sessions.slice(start, start + visibleCount);
    const rows = [
      `Sessions: ${request.title} (${overlay.selectedIndex + 1}/${request.sessions.length})`,
      ...visibleSessions.map((session, offset) => {
        const index = start + offset;
        const marker = index === overlay.selectedIndex ? '›' : ' ';
        const label = session.name || session.taskSummary || session.id.slice(0, 8);
        const size = formatBytes(session.historySizeBytes ?? 0);
        const messages = `${session.messageCount ?? 0} msgs`;
        const project = request.showProject ? `  ${session.projectPath}` : '';
        return `${marker} ${String(index + 1).padStart(2, ' ')} ${session.id.slice(0, 8)}  ${label}  ${messages}  ${size}  ${session.model}${project}`;
      }),
    ].map(row => truncateCells(row, frame.width));

    rows.slice(0, maxRows).forEach((line, index) => {
      writeFrameText(frame, index, 0, line);
    });
    // Clear any remaining transcript rows below overlay content
    for (let i = rows.length; i < maxRows; i++) {
      writeFrameText(frame, i, 0, '');
    }
    return;
  }

  if (overlay.type === 'model') {
    const request = overlay.request;
    const pickerState = createModelPickerState({ ...request, visibleStart: 0 });
    const visibleCount = Math.max(
      0,
      Math.min(maxRows - 1, request.maxVisibleItems ?? maxRows - 1, request.models.length)
    );
    const start = sessionPickerStartIndex(
      overlay.selectedIndex,
      visibleCount,
      request.models.length
    );
    const visibleModels = request.models.slice(start, start + visibleCount);
    const rows = [
      `Models: ${request.title ?? 'Switch Model'} (${overlay.selectedIndex + 1}/${request.models.length})`,
      ...visibleModels.map((model, offset) => {
        const index = start + offset;
        const marker = index === overlay.selectedIndex ? '›' : ' ';
        const isCurrent = pickerState.visibleItems.some(
          item => item.name === model.name && item.isCurrent
        );
        const currentTag = isCurrent ? ' *' : '';
        const alias = model.alias ? ` (${model.alias})` : '';
        const context = model.contextWindow ? `  ${formatModelTokens(model.contextWindow)}` : '';
        const provider = model.provider ? `  ${model.provider}` : '';
        return `${marker} ${String(index + 1).padStart(2, ' ')} ${model.name}${alias}${currentTag}${context}${provider}`;
      }),
    ].map(row => truncateCells(row, frame.width));

    rows.slice(0, maxRows).forEach((line, index) => {
      writeFrameText(frame, index, 0, line);
    });
    // Clear any remaining transcript rows below overlay content
    for (let i = rows.length; i < maxRows; i++) {
      writeFrameText(frame, i, 0, '');
    }
    return;
  }

  if (overlay.type === 'edit') {
    const req = overlay.request;
    const visibleCount = Math.max(0, Math.min(maxRows - 1, 10, req.candidates.length));
    const start = pickerStartIndex(overlay.selectedIndex, visibleCount, req.candidates.length);
    const picker = createEditPreviewPickerState({
      request: req,
      visibleStart: start,
      maxVisibleItems: visibleCount,
      maxMatchLength: 60,
      maxReplacementLength: 40,
    });
    const rows = [
      picker.title,
      ...picker.visibleItems.map((item, offset) => {
        const index = start + offset;
        const marker = index === overlay.selectedIndex ? '›' : ' ';
        return `${marker} line ${String(item.line).padStart(3, ' ')}  "${item.matchPreview}"  → "${item.replacementPreview}"`;
      }),
    ].map(row => truncateCells(row, frame.width));

    rows.slice(0, maxRows).forEach((line, index) => {
      writeFrameText(frame, index, 0, line);
    });
    // Clear any remaining transcript rows below overlay content
    for (let i = rows.length; i < maxRows; i++) {
      writeFrameText(frame, i, 0, '');
    }
    return;
  }

  if (overlay.type === 'permission') {
    const picker = createPermissionDecisionPickerState(overlay.request);
    const rows = [
      `Tool Permission: ${overlay.request.name}`,
      ...picker.visibleItems.map((item, index) => {
        const marker = index === overlay.selectedIndex ? '›' : ' ';
        return `${marker} ${item.label}${item.description ? ` — ${item.description}` : ''}`;
      }),
      'Enter select   y allow once   n/Esc deny',
    ].map(row => truncateCells(row, frame.width));

    rows.slice(0, maxRows).forEach((line, index) => {
      writeFrameText(frame, index, 0, line);
    });
    // Clear any remaining transcript rows below overlay content
    for (let i = rows.length; i < maxRows; i++) {
      writeFrameText(frame, i, 0, '');
    }
    return;
  }

  if (overlay.type === 'shortcuts') {
    const rows = [
      'Orion Pixel · Shortcuts',
      '/ commands   @ files   ? help   Ctrl+O copy reply',
      'Enter send/steer   Tab complete/queue   Shift+Tab cycle mode',
      'Ctrl+T transcript   PgUp/PgDn scroll',
      'Esc stop   Ctrl+R history   Ctrl+E editor   Ctrl+L redraw',
      'Ctrl+C interrupt / twice exits   Ctrl+D exit',
    ].map(row => truncateCells(row, frame.width));

    rows.slice(0, maxRows).forEach((line, index) => {
      writeFrameText(frame, index, 0, line);
    });
  }
}

function renderComposerPicker(
  frame: TuiFrame,
  overlay: Extract<NonNullable<TuiUiState['overlay']>, { type: 'commands' | 'files' }>,
  endRow: number,
  theme: TuiTheme
): void {
  const availableRows = Math.min(endRow, MAX_COMPOSER_PICKER_ROWS);
  if (availableRows <= 0) return;
  const rows: Array<{ text: string; selected?: boolean }> = [];
  if (overlay.type === 'files' && availableRows > 1) {
    const query = singleLine(overlay.query);
    rows.push({ text: query ? `Files "${query}"` : 'Files' });
  }
  const count = Math.min(availableRows - rows.length, overlay.items.length);
  const start = pickerStartIndex(overlay.selectedIndex, count, overlay.items.length);
  const items = overlay.items.slice(start, start + count);
  const labelWidth = Math.min(18, frame.width - 4);
  for (const [index, item] of items.entries()) {
    const selected = start + index === overlay.selectedIndex;
    const marker = selected ? '›' : ' ';
    const label = singleLine(item.label);
    const description = item.description ? singleLine(item.description) : '';
    const text =
      overlay.type === 'commands' &&
      frame.width >= 40 &&
      description &&
      stringWidth(label) <= labelWidth
        ? `${marker} ${label}${' '.repeat(labelWidth - stringWidth(label) + 2)}${description}`
        : `${marker} ${label}`;
    rows.push({ text, selected });
  }
  if (!items.length) {
    rows.push({
      text: overlay.type === 'commands' ? '  No matching commands' : '  No matching files',
    });
  }
  rows.forEach(({ text, selected }, index) => {
    const row = endRow - rows.length + index;
    const style = selected ? theme.pickerSelected : undefined;
    // Overwrite the entire row, including continuation cells from wide characters.
    writeFrameText(frame, row, 0, ' '.repeat(frame.width), style);
    writeFrameText(frame, row, 0, ellipsizeCells(text, frame.width), style);
  });
}

function sessionPickerStartIndex(
  selectedIndex: number,
  visibleCount: number,
  total: number
): number {
  return pickerStartIndex(selectedIndex, visibleCount, total);
}

function formatModelTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${tokens / 1_000_000}M ctx`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K ctx`;
  return `${tokens} ctx`;
}

function pickerStartIndex(selectedIndex: number, visibleCount: number, total: number): number {
  if (visibleCount <= 0 || total <= visibleCount) return 0;
  const halfWindow = Math.floor(visibleCount / 2);
  const desired = selectedIndex - halfWindow;
  return Math.min(total - visibleCount, Math.max(0, desired));
}

function layoutRecord(
  entry: TuiTranscriptRecord,
  width: number,
  options: TuiTranscriptLayoutOptions
): StyledRow[] {
  return (
    options.layoutTranscriptRecord?.(entry, width) ??
    layoutTranscriptEntry(entry, {
      width,
      theme: options.theme,
      toolOutputMode: options.toolOutputMode,
    })
  );
}

function resolveTranscriptWidth(frameWidth: number, requested?: number): number {
  const normalized = requested === undefined ? frameWidth : Math.floor(requested);
  return Math.max(1, Math.min(frameWidth, normalized));
}

function truncateCells(value: string, width: number): string {
  if (width <= 0) return '';
  let output = '';
  let used = 0;
  for (const { segment: char } of segmentGraphemes(value)) {
    const charWidth = Math.max(0, stringWidth(char));
    if (used + charWidth > width) break;
    output += char;
    used += charWidth;
  }
  return output;
}

function ellipsizeCells(value: string, width: number): string {
  if (width <= 0) return '';
  return stringWidth(value) <= width ? value : `${truncateCells(value, width - 1)}…`;
}
