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
import type { FollowupQueueOverlay, TuiTranscriptRecord, TuiUiState } from './state';
import type { SessionPickerOverlay } from './session-picker';
import { layoutTranscriptEntry, writeStyledRowToFrame } from './transcript-layout';
import { TranscriptPager, type ExplorationCounts } from './transcript-pager';
import { createTuiChromeViewModel } from './chrome-view-model';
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
  animationFrame?: number;
  activityElapsedSeconds?: number;
}

export interface TuiLayoutOptions extends TuiTranscriptLayoutOptions {
  width: number;
  height: number;
  maxTranscriptRows?: number;
  transcriptPager?: TranscriptPager;
  startupRows?: readonly StyledRow[];
}

const PROMPT_PREFIX = '› ';
const MAX_PROMPT_ROWS = 6;
const MAX_COMPOSER_PICKER_ROWS = 6;
const ACTIVITY_SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧'] as const;

type ComposerPicker = Extract<NonNullable<TuiUiState['overlay']>, { type: 'commands' | 'files' }>;

interface TuiLayoutBudget {
  promptRows: number;
  activityRows: number;
  queueRows: number;
  footerRows: number;
  transcriptRows: number;
}

/** Keep the editable row and activity visible, then allocate the popup or passive footer. */
function computeBudget(
  height: number,
  state: TuiUiState,
  visualPromptRows: number,
  picker: ComposerPicker | null
): TuiLayoutBudget {
  const activityRows = Number(state.processing && height > 1);
  const available = height - activityRows;
  const minHistory = picker
    ? Number(available > 2 && state.transcript.length > 0)
    : Number(available > 1 && (state.transcript.length > 0 || !!state.overlay));
  const bottomRows = available - minHistory;
  const footerRows = picker
    ? Math.min(
        bottomRows - 1,
        MAX_COMPOSER_PICKER_ROWS,
        Math.max(1, Math.floor(height / 2)),
        Math.max(1, picker.items.length + Number(picker.type === 'files'))
      )
    : Number(bottomRows > 1);
  const promptRows = Math.min(
    visualPromptRows,
    MAX_PROMPT_ROWS,
    Math.max(1, Math.floor(height / 2)),
    bottomRows - footerRows
  );
  const queueRows = picker
    ? 0
    : Math.max(
        0,
        Math.min(2, state.followupQueue.items.length, bottomRows - promptRows - footerRows)
      );
  return {
    promptRows,
    activityRows,
    queueRows,
    footerRows,
    transcriptRows: available - promptRows - footerRows - queueRows,
  };
}

function activeToolStarts(state: TuiUiState) {
  const finishedCallIds = new Set(
    state.runtimeToolEvents.filter(event => event.type === 'finished').map(event => event.callId)
  );
  return state.runtimeToolEvents.filter(
    event => event.type === 'started' && !finishedCallIds.has(event.callId)
  );
}

export function renderTuiUiFrame(state: TuiUiState, options: TuiLayoutOptions): TuiFrame {
  const frame = createTuiFrame(options.width, options.height);
  const theme = options.theme ?? DEFAULT_THEME;
  const overlay = state.overlay;
  if (overlay?.type === 'permission') {
    renderPermissionPicker(frame, overlay, theme);
    setFrameCursor(frame, 0, 0, false);
    return frame;
  }
  if (overlay?.type === 'sessions') {
    renderSessionPicker(frame, state, overlay, theme);
    return frame;
  }
  if (overlay?.type === 'queue') {
    renderFollowupQueue(frame, state, overlay, theme);
    return frame;
  }

  const picker = overlay?.type === 'commands' || overlay?.type === 'files' ? overlay : null;
  const prompt = layoutPrompt(state.prompt.value, state.prompt.cursor, frame.width);
  const budget = computeBudget(frame.height, state, prompt.lines.length, picker);
  const transcriptRows = Math.max(
    0,
    Math.min(options.maxTranscriptRows ?? budget.transcriptRows, budget.transcriptRows)
  );
  const footerTop = frame.height - budget.footerRows;
  const promptTop = footerTop - budget.promptRows;
  const pager = options.transcriptPager ?? new TranscriptPager();
  const fullPicker = overlay && !picker;

  if (fullPicker) {
    renderOverlay(frame, overlay, budget.transcriptRows);
  } else {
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
      const toolOutputMode = options.toolOutputMode ?? state.toolOutputViewMode;
      renderTranscript(frame, state, 0, transcriptRows, { ...options, toolOutputMode }, pager, {
        layoutExploration:
          toolOutputMode === 'full'
            ? undefined
            : (counts, width) => layoutExplorationGroup(counts, width, theme),
      });
    }
  }
  if (budget.queueRows) {
    renderFollowupPreview(frame, state, budget.transcriptRows, budget.queueRows, theme);
  }
  if (budget.activityRows) {
    renderActivity(frame, state, budget.transcriptRows + budget.queueRows, options);
  }
  renderPrompt(frame, state, prompt, promptTop, budget.promptRows, theme);
  if (budget.footerRows) {
    if (picker) renderComposerPicker(frame, picker, footerTop, budget.footerRows, theme);
    else renderStatus(frame, state, footerTop, options, !pager.isFollowing, budget.queueRows > 0);
  }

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

function layoutExplorationGroup(
  { reads, searches, listings }: ExplorationCounts,
  width: number,
  theme: TuiTheme
): StyledRow[] {
  const calls = reads + searches + listings;
  const label = `• Explored ${calls} calls`;
  const labelWidth = stringWidth(label);
  const labelStyle = theme.toolName ?? theme.assistantText;
  if (width < labelWidth) {
    const compact = `Explored ${calls}`;
    const text = ellipsizeCells(stringWidth(compact) <= width ? compact : `${calls} calls`, width);
    return [[{ text, style: labelStyle }]];
  }
  const details = [
    reads && `${reads} ${reads === 1 ? 'read' : 'reads'}`,
    searches && `${searches} ${searches === 1 ? 'search' : 'searches'}`,
    listings && `${listings} ${listings === 1 ? 'listing' : 'listings'}`,
  ].filter(Boolean);
  return [
    [
      { text: label, style: labelStyle },
      {
        text: ellipsizeCells(` · ${details.join(' · ')}`, width - labelWidth),
        style: theme.toolMeta ?? theme.muted,
      },
    ],
  ];
}

/** Render the activity timeline (subtasks + running tools) just above status. */
function renderStatus(
  frame: TuiFrame,
  state: TuiUiState,
  row: number,
  options: TuiTranscriptLayoutOptions,
  readingHistory: boolean,
  queuePreviewVisible: boolean
): void {
  if (row < 0) return;
  const chrome = createTuiChromeViewModel(state, options.statusLine);
  const mode = chrome.segments.find(segment => segment.id === 'mode');
  const secondary = chrome.segments
    .filter(segment => segment.id !== 'mode' && (!queuePreviewVisible || segment.id !== 'queue'))
    .sort((a, b) => b.priority - a.priority);
  const theme = options.theme ?? DEFAULT_THEME;
  const separator = ' · ';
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
}

function renderActivity(
  frame: TuiFrame,
  state: TuiUiState,
  row: number,
  options: TuiTranscriptLayoutOptions
): void {
  const theme = options.theme ?? DEFAULT_THEME;
  const spinner = ACTIVITY_SPINNER[(options.animationFrame ?? 0) % ACTIVITY_SPINNER.length];
  const tools = activeToolStarts(state);
  const currentTool = tools.at(-1);
  const currentAgent = state.subtaskTimeline.find(entry => entry.state === 'running');
  const phase =
    tools.length > 0
      ? `Running tools${tools.length > 1 ? ` ${tools.length}` : ''}`
      : currentAgent
        ? 'Running agents'
        : 'Working';
  const heading = `${spinner} ${phase}`;
  const elapsed = options.activityElapsedSeconds;
  const full = `${heading} · ${elapsed === undefined ? '' : `${formatElapsed(elapsed)} · `}Esc to interrupt`;
  const shortcut = ' · Esc';
  if (stringWidth(full) > frame.width) {
    const compact =
      frame.width > stringWidth(shortcut)
        ? `${ellipsizeCells(heading, frame.width - stringWidth(shortcut))}${shortcut}`
        : truncateCells(heading, frame.width);
    writeFrameText(frame, row, 0, compact, theme.activityRunning);
    return;
  }

  writeFrameText(frame, row, 0, full, theme.activityRunning);
  const label = currentTool
    ? [currentTool.name, currentTool.command].filter(Boolean).join(' · ')
    : (currentAgent?.summary ?? currentAgent?.objective ?? currentAgent?.role);
  const column = stringWidth(full);
  const detailWidth = frame.width - column - 3;
  if (label && detailWidth >= 8) {
    writeFrameText(
      frame,
      row,
      column,
      ` · ${ellipsizeCells(singleLine(label), detailWidth)}`,
      theme.statusText
    );
  }
}

function formatElapsed(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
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
  const textStart = width >= 5 ? stringWidth(PROMPT_PREFIX) : 0;
  // Leave a cell for the caret at the end of a full line when the viewport allows it.
  const reservedColumns = textStart + Number(textStart > 0);
  const lines = getPromptVisualLines(value.replace(/\t/gu, ' '), width, reservedColumns);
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
  visibleCount: number,
  theme: TuiTheme
): void {
  const { lines, cursorRow, cursorColumn, textStart } = prompt;
  const first = Math.max(
    0,
    Math.min(cursorRow - Math.floor((visibleCount - 1) / 2), lines.length - visibleCount)
  );
  const background = theme.userBackground?.background;
  const markerStyle = { ...promptModeStyle(state, theme), background };
  const inputStyle = { ...theme.userText, background };
  const fillStyle = { background };

  lines.slice(first, first + visibleCount).forEach((line, index) => {
    const row = top + index;
    for (const cell of frame.rows[row]) cell.style = fillStyle;
    if (index === 0 && textStart > 0) writeFrameText(frame, row, 0, PROMPT_PREFIX, markerStyle);
    writeFrameText(
      frame,
      row,
      textStart,
      truncateCells(line.content, frame.width - textStart),
      inputStyle
    );
  });

  setFrameCursor(frame, top + cursorRow - first, textStart + cursorColumn, true);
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

function renderOverlay(frame: TuiFrame, overlay: TuiUiState['overlay'], maxRows: number): void {
  if (!overlay || maxRows <= 0) return;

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

  if (overlay.type === 'shortcuts') {
    const rows = [
      'Orion Pixel · Shortcuts',
      '/ commands   @ files   ? help   Ctrl+O copy reply',
      'Enter send/steer   Tab complete/queue   Shift+Tab cycle mode',
      'Ctrl+T transcript   PgUp/PgDn scroll',
      'Esc stop   Ctrl+R history   Ctrl+E editor   Ctrl+L redraw',
      'Ctrl+P find sessions   /queue manage   Alt+↑ edit last queued',
      'Ctrl+C interrupt / twice exits   Ctrl+D exit',
    ].map(row => truncateCells(row, frame.width));

    rows.slice(0, maxRows).forEach((line, index) => {
      writeFrameText(frame, index, 0, line);
    });
  }
}

function renderSessionPicker(
  frame: TuiFrame,
  state: TuiUiState,
  { query, matches, preview, request, selectedIndex }: SessionPickerOverlay,
  theme: TuiTheme
): void {
  const headingRows = Number(frame.height >= 3);
  const hintRows = Number(frame.height >= 5);
  const bodyStart = headingRows + 1;
  const bodyRows = frame.height - bodyStart - hintRows;
  const active = matches[selectedIndex];
  if (headingRows) {
    const position = active ? selectedIndex + 1 : 0;
    const activity = request.readOnly && state.processing ? ' · active turn running' : '';
    writeModalLine(
      frame,
      0,
      `Sessions: ${request.title} (${position}/${matches.length})${activity}`,
      theme.brand
    );
  }
  if (hintRows) {
    writeModalLine(
      frame,
      frame.height - 1,
      request.readOnly
        ? 'Read-only · ↑↓ browse · Esc back'
        : '↑↓ select · Enter resume · Esc close',
      theme.statusText
    );
  }

  const visualQuery = layoutPrompt(query.value, query.cursor, frame.width);
  renderPrompt(frame, state, visualQuery, headingRows, 1, theme);
  if (!query.value && frame.width > visualQuery.textStart) {
    writeFrameText(
      frame,
      headingRows,
      visualQuery.textStart,
      ellipsizeCells('Search sessions', frame.width - visualQuery.textStart),
      { ...theme.statusText, background: theme.userBackground?.background }
    );
  }
  if (!active) {
    if (bodyRows) writeModalLine(frame, bodyStart, 'No matching sessions.', theme.statusText);
    return;
  }

  const previewRows = bodyRows >= 3 ? Math.min(4, Math.floor(bodyRows / 2)) : 0;
  const count = Math.min(matches.length, request.maxVisibleItems ?? 10, bodyRows - previewRows);
  const start = pickerStartIndex(selectedIndex, count, matches.length);
  matches.slice(start, start + count).forEach((session, offset) => {
    const index = start + offset;
    const selected = index === selectedIndex;
    const marker = selected ? '›' : ' ';
    const label = session.name || session.taskSummary || session.id.slice(0, 8);
    const project = request.showProject ? `  ${session.projectPath}` : '';
    const metadata = `${session.messageCount ?? 0} msgs  ${formatBytes(session.historySizeBytes ?? 0)}  ${session.model}${project}`;
    const text =
      frame.width < 36
        ? `${marker} ${label}`
        : `${marker} ${String(index + 1).padStart(2, ' ')} ${session.id.slice(0, 8)}  ${label}  ${metadata}`;
    writeModalLine(frame, bodyStart + offset, text, selected ? theme.brand : theme.statusText);
  });
  if (!previewRows) return;
  const previewStart = bodyStart + count;
  const heading = preview?.length
    ? 'Preview'
    : preview === undefined
      ? 'Preview · loading…'
      : 'Preview · no recent messages or history unavailable';
  writeModalLine(frame, previewStart, heading, theme.brand);
  if (preview?.length) {
    preview.slice(Math.max(0, preview.length - previewRows + 1)).forEach((message, index) => {
      const role = message.role === 'user' ? 'You' : 'Orion';
      writeModalLine(
        frame,
        previewStart + index + 1,
        `${role} · ${message.text}`,
        theme.statusText
      );
    });
  } else if (active.taskSummary && active.taskSummary !== active.name && previewRows >= 2) {
    writeModalLine(frame, previewStart + 1, active.taskSummary, theme.statusText);
  }
}

function renderFollowupPreview(
  frame: TuiFrame,
  state: TuiUiState,
  top: number,
  rows: number,
  theme: TuiTheme
): void {
  const { items, limit } = state.followupQueue;
  items.slice(0, rows).forEach((item, index) => {
    const label = index === 0 ? `Next turn ${items.length}/${limit} · ` : '  2. ';
    writeModalLine(frame, top + index, label + item.text, theme.queueBadge ?? theme.statusText);
  });
}

function renderFollowupQueue(
  frame: TuiFrame,
  state: TuiUiState,
  { editor, selectedIndex, notice }: FollowupQueueOverlay,
  theme: TuiTheme
): void {
  const { items, limit } = state.followupQueue;
  if (editor) {
    const headingRows = Number(frame.height >= 2);
    const hintRows = Number(frame.height >= 3);
    const { value, cursor } = editor.draft;
    const prompt = layoutPrompt(value, cursor, frame.width);
    const inputRows = Math.min(
      prompt.lines.length,
      MAX_PROMPT_ROWS,
      frame.height - headingRows - hintRows
    );
    if (headingRows) writeModalLine(frame, 0, 'Edit queued message', theme.brand);
    renderPrompt(frame, state, prompt, headingRows, inputRows, theme);
    if (hintRows) {
      const current = items.find(item => item.id === editor.itemId);
      const status =
        notice ??
        (current?.revision !== editor.revision ? 'Message already sent or changed.' : undefined);
      const hint = status ?? 'Enter save · Ctrl+J newline · Esc back';
      writeModalLine(
        frame,
        headingRows + inputRows,
        hint,
        status ? theme.warning : theme.statusText
      );
    }
    return;
  }

  const headingRows = Number(frame.height >= 2);
  const hintRows = Number(frame.height >= 4);
  const count = Math.min(8, items.length, frame.height - headingRows - hintRows);
  const start = pickerStartIndex(selectedIndex, count, items.length);
  if (headingRows)
    writeModalLine(frame, 0, `Queue · Next turn (${items.length}/${limit})`, theme.brand);
  items.slice(start, start + count).forEach((item, offset) => {
    const index = start + offset;
    const selected = index === selectedIndex;
    const marker = selected ? '›' : ' ';
    writeModalLine(
      frame,
      headingRows + offset,
      `${marker} ${index + 1}. ${item.text}`,
      selected ? theme.brand : theme.statusText
    );
  });
  if (!items.length && headingRows < frame.height) {
    writeModalLine(frame, headingRows, 'No messages queued.', theme.statusText);
  }
  if (hintRows) {
    const hint = notice || 'Enter edit · [ ] move · Del remove · Esc close';
    writeModalLine(frame, frame.height - 1, hint, notice ? theme.warning : theme.statusText);
  }
  setFrameCursor(frame, 0, 0, false);
}

function writeModalLine(frame: TuiFrame, row: number, text: string, style?: TuiStyle): void {
  const line = sanitizeTerminalText(text)
    .replace(/[\r\n\t]+/gu, ' ')
    .trimEnd();
  writeFrameText(frame, row, 0, ellipsizeCells(line, frame.width), style);
}

function renderPermissionPicker(
  frame: TuiFrame,
  overlay: Extract<NonNullable<TuiUiState['overlay']>, { type: 'permission' }>,
  theme: TuiTheme
): void {
  const picker = createPermissionDecisionPickerState(overlay.request);
  const headingRows = Number(frame.height > 1);
  const hintRows = Number(frame.height >= picker.visibleItems.length + 2);
  const visibleCount = Math.min(picker.visibleItems.length, frame.height - headingRows - hintRows);
  const start = pickerStartIndex(overlay.selectedIndex, visibleCount, picker.visibleItems.length);
  if (headingRows) {
    const heading = `Tool Permission: ${singleLine(overlay.request.name)}`;
    writeFrameText(frame, 0, 0, ellipsizeCells(heading, frame.width), theme.modePermission);
  }
  picker.visibleItems.slice(start, start + visibleCount).forEach((item, index) => {
    const selected = start + index === overlay.selectedIndex;
    const marker = selected ? '›' : ' ';
    const label = `${marker} ${item.label}${item.description ? ` — ${item.description}` : ''}`;
    const row = headingRows + index;
    const style = selected ? theme.pickerSelected : undefined;
    if (selected) writeFrameText(frame, row, 0, ' '.repeat(frame.width), style);
    writeFrameText(frame, row, 0, ellipsizeCells(label, frame.width), style);
  });
  if (hintRows) {
    writeFrameText(
      frame,
      headingRows + visibleCount,
      0,
      ellipsizeCells('Enter select · y allow once · Esc deny', frame.width),
      theme.statusText
    );
  }
}

function renderComposerPicker(
  frame: TuiFrame,
  overlay: ComposerPicker,
  top: number,
  availableRows: number,
  theme: TuiTheme
): void {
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
    const row = top + index;
    const style = selected ? theme.pickerSelected : undefined;
    if (selected) writeFrameText(frame, row, 0, ' '.repeat(frame.width), style);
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
