import stringWidth from 'string-width';
import {
  createTuiFrame,
  reflowedFrameRowCount,
  setFrameCursor,
  writeFrameText,
  type TuiFrame,
} from '../tui-core/frame';
import {
  DEFAULT_THEME,
  sanitizeTerminalText,
  type StyledRow,
  type TuiTheme,
} from '../tui-core/style';
import { segmentGraphemes } from '../runtime/composer/grapheme';
import {
  createEditPreviewPickerState,
  createModelPickerState,
  createPermissionDecisionPickerState,
} from '../runtime/ui-view-model';
import { formatBytes } from '../services/format';
import {
  liveTuiTranscriptRecords,
  staticTuiTranscriptRecords,
  type TuiTranscriptRecord,
  type TuiUiState,
} from './state';
import { layoutTranscriptEntry, writeStyledRowToFrame } from './transcript-layout';
import { createTuiChromeViewModel } from './chrome-view-model';
import { pixelHunterBadge } from './pixel-mascot';
import type { TuiStatusItem } from '../services/global-config';
import type { TuiStyle } from '../tui-core/style';
import type { TuiChromeSegment } from './chrome-view-model';

export type TranscriptRecordLayout = (entry: TuiTranscriptRecord, width: number) => StyledRow[];

export interface TuiTranscriptLayoutOptions {
  /** Transcript content width; production uses the surface safe width. */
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
}

/**
 * Options for the live-region-only layout (renderTuiLiveFrame).
 * This function produces a frame for the inline surface's live region only,
 * containing the active transcript, timeline, overlay, status, and prompt.
 * Finalized entries are rendered to native scrollback separately.
 */
export interface TuiLiveLayoutOptions extends TuiTranscriptLayoutOptions {
  width: number;
  /** Height of the live region (the inline surface bottom band). */
  height: number;
  /** Physical rows of the terminal that owns the frame. */
  terminalRows?: number;
}

const MIN_WIDTH = 24;
const MIN_HEIGHT = 8;
const PROMPT_BORDER_ROWS = 2;
const PROMPT_TEXT_START = 4;
const MAX_TIMELINE_ROWS = 6;
const MAX_COMPOSER_PICKER_ROWS = 6;
const STATUS_ROWS = 1;
const ACTIVITY_SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧'] as const;

export interface TuiLayoutBudget {
  promptLineCount: number;
  /** Rows consumed by the prompt box (2 borders + N content lines). */
  promptRows: number;
  /** Rows consumed by the timeline strip (0 when there is no activity). */
  timelineRows: number;
  activityRows: number;
  /** Rows available for the (live) transcript region at the top. */
  transcriptRows: number;
}

/**
 * Compute a dynamic layout budget for the given terminal height and prompt.
 *
 * The prompt box grows with the number of prompt lines (multi-line prompts get
 * a taller box); the timeline strip appears only when there is activity to show
 * (tools running / subtasks). Remaining rows go to the transcript, which is the
 * scrollable history region. For a single-line prompt with no activity this
 * collapses to the original fixed layout (prompt = 3 rows at the bottom).
 */
function computeBudget(height: number, state: TuiUiState): TuiLayoutBudget {
  const activityRows = state.processing ? 1 : 0;
  const timelineCount = countTimelineEntries(state);
  const totalPromptLines = Math.max(1, state.prompt.value.split('\n').length);
  const maxPromptLines = Math.max(1, height - PROMPT_BORDER_ROWS - STATUS_ROWS - activityRows);
  const promptLineCount = Math.min(totalPromptLines, maxPromptLines);
  const promptRows = PROMPT_BORDER_ROWS + promptLineCount;
  const maxTimelineRows = Math.max(0, height - promptRows - STATUS_ROWS - activityRows);
  const timelineRows =
    timelineCount > 0 ? Math.min(MAX_TIMELINE_ROWS, timelineCount, maxTimelineRows) : 0;
  const transcriptRows = maxTimelineRows - timelineRows;
  return { promptLineCount, promptRows, timelineRows, activityRows, transcriptRows };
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

/** A running block must fit the supported width before the terminal sends SIGWINCH. */
function liveExecutionWidth(state: TuiUiState, width: number): number {
  return state.statusState.activeTools > 0 || state.statusState.activeSubtasks > 0
    ? Math.min(width, MIN_WIDTH - 1)
    : width;
}

/**
 * Measure the cursor-owned live block. Idle TUI state stays compact like an
 * ordinary shell prompt. Composer pickers draw into this same block, so opening
 * one does not allocate terminal rows or advance native scrollback.
 */
export function measureTuiLiveFrameHeight(
  state: TuiUiState,
  width: number,
  maxHeight: number,
  options: TuiTranscriptLayoutOptions = {}
): number {
  const safeWidth = Math.max(MIN_WIDTH, Math.floor(width));
  const transcriptWidth = resolveTranscriptWidth(
    liveExecutionWidth(state, safeWidth),
    options.transcriptWidth
  );
  const safeMaxHeight = Math.max(MIN_HEIGHT, Math.floor(maxHeight));
  if (state.overlay && state.overlay.type !== 'commands' && state.overlay.type !== 'files') {
    return safeMaxHeight;
  }

  const budget = computeBudget(safeMaxHeight, state);
  const fixedRows = safeMaxHeight - budget.transcriptRows;
  const transcriptRows = liveTuiTranscriptRecords(state).reduce(
    (count, entry) => count + layoutRecord(entry, transcriptWidth, options).length,
    0
  );

  return Math.min(safeMaxHeight, Math.max(MIN_HEIGHT, fixedRows + transcriptRows));
}

export function renderTuiUiFrame(state: TuiUiState, options: TuiLayoutOptions): TuiFrame {
  const width = Math.max(MIN_WIDTH, Math.floor(options.width));
  const height = Math.max(MIN_HEIGHT, Math.floor(options.height));
  const frame = createTuiFrame(width, height);

  const budget = computeBudget(height, state);
  // Honour an explicit cap on the transcript region (used by a test to pin a
  // small tail); otherwise the whole transcript region is used.
  const transcriptRows = Math.max(
    0,
    Math.min(options.maxTranscriptRows ?? budget.transcriptRows, budget.transcriptRows)
  );
  const promptTop = height - budget.promptRows;
  const statusRow = promptTop - 1;
  const activityRow = statusRow - budget.activityRows;
  const timelineTop = activityRow - budget.timelineRows;

  renderTranscript(frame, state, 0, transcriptRows, options);
  if (budget.timelineRows > 0)
    renderTimeline(frame, state, timelineTop, budget.timelineRows, options.theme);
  renderStatus(frame, state, statusRow, options);
  renderPrompt(frame, state, promptTop, budget.promptLineCount, options.theme);
  renderOverlay(frame, state.overlay, activityRow, timelineTop, options.theme ?? DEFAULT_THEME);
  if (budget.activityRows) renderActivity(frame, state, activityRow, options);

  return frame;
}

/**
 * Render the live-region frame for InlineTerminalSurface.
 *
 * This frame owns the active transcript, timeline, overlay, status, and prompt.
 *
 * The frame height should be sized to fill the terminal viewport's bottom band
 * (see InlineTerminalSurface.getLiveBandRows); the dynamic budget allocates the
 * band rows between transcript / timeline / status / prompt.
 */
export function renderTuiLiveFrame(state: TuiUiState, options: TuiLiveLayoutOptions): TuiFrame {
  const width = Math.max(MIN_WIDTH, Math.floor(options.width));
  const height = Math.max(MIN_HEIGHT, Math.floor(options.height));
  const frame = createTuiFrame(width, height);
  const executionWidth = liveExecutionWidth(state, width);

  const budget = computeBudget(height, state);
  const promptTop = height - budget.promptRows;
  const statusRow = promptTop - 1;
  const activityRow = statusRow - budget.activityRows;
  const timelineTop = activityRow - budget.timelineRows;

  renderLiveTranscript(frame, state, 0, budget.transcriptRows, options);
  if (budget.timelineRows > 0)
    renderTimeline(frame, state, timelineTop, budget.timelineRows, options.theme, executionWidth);
  renderStatus(frame, state, statusRow, options, executionWidth);
  renderPrompt(frame, state, promptTop, budget.promptLineCount, options.theme, MIN_WIDTH);
  renderOverlay(frame, state.overlay, activityRow, timelineTop, options.theme ?? DEFAULT_THEME);
  if (budget.activityRows) renderActivity(frame, state, activityRow, options, executionWidth);

  return options.terminalRows && !state.overlay
    ? limitLiveTranscriptReflow(frame, budget.transcriptRows, options.terminalRows)
    : frame;
}

/** Keep the mutable tail inside the viewport even if the terminal reflows before SIGWINCH. */
function limitLiveTranscriptReflow(
  frame: TuiFrame,
  transcriptRows: number,
  terminalRows: number
): TuiFrame {
  if (transcriptRows <= 1) return frame;
  const physicalRows = frame.rows.map(row => reflowedFrameRowCount(row, MIN_WIDTH));
  let total = physicalRows.reduce((sum, rows) => sum + rows, 0);
  let dropped = 0;
  while (total > terminalRows && dropped < transcriptRows - 1) {
    total -= physicalRows[dropped];
    dropped += 1;
  }
  if (dropped === 0) return frame;
  return {
    ...frame,
    rows: frame.rows.slice(dropped),
    height: frame.height - dropped,
    cursor: { ...frame.cursor, row: frame.cursor.row - dropped },
  };
}

/** Render (live) transcript entries into [startRow, startRow + maxRows). */
function renderLiveTranscript(
  frame: TuiFrame,
  state: TuiUiState,
  startRow: number,
  maxRows: number,
  options: TuiTranscriptLayoutOptions
): void {
  const width = resolveTranscriptWidth(
    liveExecutionWidth(state, frame.width),
    options.transcriptWidth
  );
  const rows = liveTuiTranscriptRecords(state).flatMap(entry =>
    layoutRecord(entry, width, options)
  );
  const visible = rows.slice(Math.max(0, rows.length - maxRows));

  visible.forEach((row, index) => {
    writeStyledRowToFrame(frame, startRow + index, row);
  });
}

function renderTranscript(
  frame: TuiFrame,
  state: TuiUiState,
  startRow: number,
  maxRows: number,
  options: TuiTranscriptLayoutOptions
): void {
  const width = resolveTranscriptWidth(frame.width, options.transcriptWidth);
  const records = [...staticTuiTranscriptRecords(state), ...liveTuiTranscriptRecords(state)];
  const rows = records.flatMap(entry => layoutRecord(entry, width, options));
  const visible = rows.slice(Math.max(0, rows.length - maxRows));

  visible.forEach((row, index) => {
    writeStyledRowToFrame(frame, startRow + index, row);
  });
}

/** Render the activity timeline (subtasks + running tools) just above status. */
function renderTimeline(
  frame: TuiFrame,
  state: TuiUiState,
  top: number,
  maxRows: number,
  theme?: TuiTheme,
  width = frame.width
): void {
  const compact = width < frame.width;
  const items: string[] = [];
  for (const t of activeSubtaskTimelineEntries(state)) {
    const mark = t.state === 'running' ? '▶' : '◦';
    const label = t.summary ?? t.objective ?? t.role;
    const sequence = state.subtaskTimeline.findIndex(entry => entry.taskId === t.taskId) + 1;
    const identity = `${mark} #${sequence} ${t.role}`;
    items.push(compact ? identity : `${identity} · ${truncateCells(label, 34)} · ${t.state}`);
  }
  for (const e of activeToolStarts(state)) {
    items.push(`⚙ #${e.sequence} ${compact ? e.name : `${e.command ?? e.name} running`}`);
  }
  const visible = items.slice(-maxRows);
  visible.forEach((line, index) => {
    writeFrameText(frame, top + index, 0, ellipsizeCells(line, width), theme?.activityRunning);
  });
}

function renderStatus(
  frame: TuiFrame,
  state: TuiUiState,
  row: number,
  options: TuiTranscriptLayoutOptions,
  width = frame.width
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
  let column = 0;

  const write = (text: string, style?: TuiStyle): void => {
    writeFrameText(frame, row, column, text, style);
    column += stringWidth(text);
  };

  if (mode) write(ellipsizeCells(mode.label, width), segmentStyle(mode, theme, state));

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
  options: TuiTranscriptLayoutOptions,
  width = frame.width
): void {
  const theme = options.theme ?? DEFAULT_THEME;
  if (state.overlay?.type === 'permission') {
    writeFrameText(frame, row, 0, '◇ Waiting for approval', theme.warning);
    return;
  }
  const spinner = ACTIVITY_SPINNER[(options.animationFrame ?? 0) % ACTIVITY_SPINNER.length];
  const phase =
    state.statusState.activeTools > 0
      ? 'Running tools'
      : state.statusState.activeSubtasks > 0
        ? 'Running agents'
        : 'Working';
  const hint = width < frame.width ? 'Esc' : 'Esc to interrupt';
  const label = `${spinner} ${phase} · ${hint}`;
  writeFrameText(frame, row, 0, truncateCells(label, width), theme.activityRunning);
}

function singleLine(value: string): string {
  return sanitizeTerminalText(value).replace(/\s+/gu, ' ').trim();
}

/**
 * Render a bounded prompt viewport. The underlying prompt value is never
 * truncated; only the lines around the cursor are painted when the terminal is
 * too short to show the full multi-line value.
 */
function renderPrompt(
  frame: TuiFrame,
  state: TuiUiState,
  top: number,
  visibleLineCount: number,
  theme?: TuiTheme,
  previewWidth = frame.width
): void {
  const value = state.prompt.value;
  const lines = value.split('\n');
  const { line: cursorLine, col: cursorCol } = lineColOfCursor(value, state.prompt.cursor);
  const viewportStart = Math.max(
    0,
    Math.min(cursorLine - Math.floor((visibleLineCount - 1) / 2), lines.length - visibleLineCount)
  );
  const viewportLines = lines.slice(viewportStart, viewportStart + visibleLineCount);
  const resolvedTheme = theme ?? DEFAULT_THEME;
  const background = resolvedTheme.userBackground?.background;
  const borderStyle = { ...promptModeStyle(state, resolvedTheme), background };
  const inputStyle = { ...resolvedTheme.userText, background };
  const fillStyle = { background };
  const bottom = top + 1 + viewportLines.length;
  for (let row = top; row <= bottom; row += 1) {
    for (const cell of frame.rows[row]) cell.style = fillStyle;
  }

  // The prompt rail is short. Its blank background, which the inline
  // surface erases into place, reaches the full width without reflowing.
  const bodyWidth = Math.max(0, frame.width - PROMPT_TEXT_START - 1);
  // The active line gets the whole viewport. Keep other live draft lines
  // short enough to survive a shrink without reflowing around the cursor.
  const previewBodyWidth = Math.max(0, previewWidth - PROMPT_TEXT_START - 1);
  let cursorColumn = PROMPT_TEXT_START;
  writeFrameText(frame, top, 0, '┌─', borderStyle);
  for (let i = 0; i < viewportLines.length; i++) {
    const absoluteLine = viewportStart + i;
    let text: string;
    if (absoluteLine === cursorLine) {
      const viewport = promptLineViewport(viewportLines[i], cursorCol, bodyWidth);
      text = viewport.text;
      cursorColumn += viewport.cursorCells;
    } else {
      text = ellipsizeCells(viewportLines[i], previewBodyWidth);
    }
    const contentRow = top + 1 + i;
    writeFrameText(frame, contentRow, 0, '│', borderStyle);
    if (absoluteLine === 0) writeFrameText(frame, contentRow, 2, '›', borderStyle);
    writeFrameText(frame, contentRow, PROMPT_TEXT_START, text, inputStyle);
  }
  writeFrameText(frame, bottom, 0, '└─', borderStyle);

  setFrameCursor(frame, top + 1 + cursorLine - viewportStart, cursorColumn, true);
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

function promptLineViewport(
  value: string,
  cursor: number,
  width: number
): { text: string; cursorCells: number } {
  if (width <= 0) return { text: '', cursorCells: 0 };

  const graphemes = segmentGraphemes(value);
  const rightIndex = graphemes.findIndex(part => part.index + part.segment.length > cursor);
  const boundary = rightIndex < 0 ? value.length : graphemes[rightIndex].index;
  const after = value.slice(boundary);
  const rightBudget = Math.min(stringWidth(after), Math.ceil(width / 3));
  const beforeBudget = width - rightBudget;
  let left = value.slice(0, boundary);
  let cursorCells = stringWidth(left);

  if (cursorCells > beforeBudget) {
    cursorCells = 1;
    let start = rightIndex < 0 ? graphemes.length : rightIndex;
    while (start > 0) {
      const cells = stringWidth(graphemes[start - 1].segment);
      if (cursorCells + cells > beforeBudget) break;
      cursorCells += cells;
      start--;
    }
    left = `…${value.slice(graphemes[start]?.index ?? boundary, boundary)}`;
  }
  return {
    text: `${left}${ellipsizeCells(after, width - cursorCells)}`,
    cursorCells,
  };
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
      '/ commands   @ files   ? help   Ctrl+O inspector',
      'Enter send/steer   Tab complete/queue   Shift+Tab cycle mode',
      'Esc cancel/stop    Ctrl+O then Tab  Thinking',
      'Ctrl+R history   Ctrl+E editor   Ctrl+L redraw   Ctrl+D exit',
      'Ctrl+C interrupt / twice exits   /goal clear leaves Goal mode',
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

/** Map an absolute character cursor to {line, col} within a multi-line value. */
function lineColOfCursor(value: string, cursor: number): { line: number; col: number } {
  const lines = value.split('\n');
  const safeCursor = Math.max(0, Math.min(cursor, value.length));
  let offset = 0;
  for (let i = 0; i < lines.length; i++) {
    const lineLen = lines[i].length;
    if (safeCursor <= offset + lineLen) {
      return { line: i, col: safeCursor - offset };
    }
    offset += lineLen + 1; // +1 for the newline separator
  }
  const last = lines.length - 1;
  return { line: last, col: lines[last].length };
}
