import { renderFrameRows, type TuiFrame } from '../tui-core/frame';
import type { StyledRow, TuiTheme } from '../tui-core/style';
import { TuiInputParser, type TuiInputEvent, type TuiKey } from '../tui-core/input-parser';
import type { UiEventSink } from '../runtime/ui-events';
import type { ToolDetailRepository } from '../runtime/tool-detail-repository';
import { findCommand } from '../commands';
import { moveTuiPromptVisualCursor, renderTranscriptPagerFrame, renderTuiUiFrame } from './layout';
import { TranscriptPager } from './transcript-pager';
import {
  getCommandToken,
  getFileQuery,
  visibleCommandItems,
  visibleFileItems,
  type TuiPickerItem,
} from './pickers';
import type { TuiMotionPreference, TuiStatusItem, UIConfig } from '../services/global-config';
import { createPermissionDecisionPickerState } from '../runtime/ui-view-model';
import type { TerminalViewport } from './terminal-viewport';
import {
  createTuiRenderScheduler,
  type TuiRenderScheduler,
  type TuiRenderSchedulerDeps,
} from './render-scheduler';
import {
  createTuiUiEventSink,
  initialTuiUiState,
  tuiUiReducer,
  type TuiUiAction,
  type TuiTranscriptRecord,
  type TuiUiState,
} from './state';
import { TuiInputOwnershipController } from './input-ownership';
import { TranscriptInspectorController } from './transcript-inspector';
import {
  renderTranscriptInspectorFrame,
  toolInspectorMaxOffset,
} from './transcript-inspector-layout';
import { TranscriptLayoutCache } from './transcript-cache';
import { ThinkingHistory } from './thinking-history';
import { layoutTranscriptEntry } from './transcript-layout';
import { DEFAULT_TUI_THEME_ID, resolveTuiTheme, type ResolvedTuiTheme } from './theme';
import {
  initialHistoryState,
  historyCurrentValue,
  historyNext,
  historyPrevious,
  pushHistoryEntry,
  type InputHistoryState,
} from '../runtime/composer/history';
import { mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import type { AgentModeSnapshot } from '../framework/agent-mode';

const EXIT_HISTORY_ROWS = 2_000;

/** Actions that should use 'stream' priority (FPS-capped). */
const STREAM_ACTIONS: ReadonlySet<string> = new Set([
  'updateTranscript',
  'setStatusSnapshot',
  'setStatus',
  'toolStarted',
  'toolFinished',
  'subtaskEvent',
  'researchEvent',
  'agentModeChanged',
]);

export interface TuiRunnerOptions {
  output: Pick<NodeJS.WriteStream, 'write'>;
  width: number;
  height: number;
  cwd?: string;
  onSubmit?: (input: string) => void | boolean | Promise<void>;
  onQueueSubmit?: (input: string) => void | boolean | Promise<void>;
  onCtrlC?: () => void;
  onInterrupt?: () => void;
  onExit?: () => void | Promise<void>;
  onQueueClear?: () => void | Promise<void>;
  onQueueResume?: () => void;
  onPermissionDecision?: (
    requestId: string,
    approved: boolean,
    scope: 'once'
  ) => void | Promise<void>;
  /** Fixed Shift+Tab shortcut. Deliberately not remappable. */
  onCycleAgentMode?: () => void | Promise<void>;
  initialAgentMode?: AgentModeSnapshot;
  /** Inject scheduler deps for testing (fake timers). */
  schedulerDeps?: Partial<TuiRenderSchedulerDeps>;
  /** Single terminal viewport for chat, history and details. */
  surface?: TerminalViewport;
  /** Fatal surface failures must restore terminal ownership and stop the renderer. */
  onSurfaceError?: (error: unknown) => void;
  /** Immutable transcript theme for this runner instance. */
  theme?: TuiTheme;
  themeId?: string;
  detailRepository?: ToolDetailRepository;
  onOpenExternalEditor?: (filePath: string) => void | Promise<void>;
  statusLine?: readonly TuiStatusItem[];
  mascot?: boolean;
  startupRows?: (width: number) => StyledRow[];
  keymap?: UIConfig['keymap'];
  motion?: TuiMotionPreference;
}

export interface TuiRunnerCounters {
  layoutCount: number;
  paintCount: number;
}

export class TuiRunner {
  readonly events: UiEventSink;
  private readonly parser = new TuiInputParser();
  private escapeTimer?: ReturnType<typeof setTimeout>;
  private readonly inputOwnership = new TuiInputOwnershipController();
  private readonly scheduler: TuiRenderScheduler;
  private readonly surface: TerminalViewport | null;
  private readonly transcriptCache = new TranscriptLayoutCache();
  private readonly theme: ResolvedTuiTheme;
  private readonly themeId: string;
  private readonly inspectorController: TranscriptInspectorController | null;
  private readonly chatPager = new TranscriptPager();
  private readonly transcriptPager = new TranscriptPager();
  private history: InputHistoryState = initialHistoryState;
  private historySearchQuery = '';
  private historySearchIndex = 0;
  private historySearchMatch = '';
  private dismissedCommandToken?: string;
  private animationFrame = 0;
  private animationTimer: ReturnType<typeof setInterval> | null = null;
  private surfaceFailed = false;
  private stopped = false;
  private showingTranscript = false;
  private inspectorSearchActive = false;
  private showingThinking = false;
  private readonly thinkingHistory = new ThinkingHistory();
  private modalTransition: Promise<void> = Promise.resolve();
  private state: TuiUiState;
  private width: number;
  private height: number;
  private lastFrame: TuiFrame | null = null;
  readonly counters: TuiRunnerCounters = {
    layoutCount: 0,
    paintCount: 0,
  };

  constructor(private readonly options: TuiRunnerOptions) {
    this.state = {
      ...initialTuiUiState,
      agentMode: options.initialAgentMode ?? initialTuiUiState.agentMode,
    };
    this.width = options.width;
    this.height = options.height;
    this.surface = options.surface ?? null;
    this.theme = resolveTuiTheme(options.theme);
    this.themeId = options.themeId ?? DEFAULT_TUI_THEME_ID;
    this.inspectorController = options.detailRepository
      ? new TranscriptInspectorController(options.detailRepository, options.cwd ?? process.cwd())
      : null;
    this.scheduler = createTuiRenderScheduler(() => this.paint(), options.schedulerDeps);
    this.events = createTuiUiEventSink(action => this.dispatch(action));
    this.paint();
  }

  getState(): TuiUiState {
    return this.state;
  }

  getLastFrame(): TuiFrame | null {
    return this.lastFrame;
  }

  getVisibleRows(): string[] {
    return this.lastFrame ? renderFrameRows(this.lastFrame) : [];
  }

  /** Get the scheduler for external lifecycle management (flush, stop). */
  getScheduler(): TuiRenderScheduler {
    return this.scheduler;
  }

  stop(): void {
    this.stopped = true;
    this.inspectorController?.cancel();
    clearTimeout(this.escapeTimer);
    this.stopAnimation();
    this.scheduler.stop();
  }

  resize(width: number, height: number): void {
    this.width = width;
    this.height = height;
    this.surface?.invalidate();
    this.scheduler.request('stream');
  }

  dispatch(action: TuiUiAction): void {
    if (this.stopped) return;
    if (action.type === 'showPermissionRequest') {
      this.closeToolInspector();
      this.showingTranscript = false;
    }
    const previous = this.state;
    this.state = tuiUiReducer(previous, action);
    if (this.state.transcriptGeneration !== previous.transcriptGeneration) {
      this.inspectorController?.reset();
      this.closeToolInspector();
      this.showingTranscript = false;
      this.thinkingHistory.resetSelection();
      this.chatPager.reset();
      this.transcriptPager.reset();
    }
    if (action.type === 'setProcessing') {
      if (action.processing) this.startAnimation();
      else this.stopAnimation();
    }
    if (action.type === 'setToolOutputViewMode' && action.mode !== previous.toolOutputViewMode) {
      this.transcriptCache.clear();
    }

    const priority = STREAM_ACTIONS.has(action.type) ? 'stream' : 'immediate';
    this.scheduler.request(priority);
  }

  feedInput(chunk: Buffer | string): TuiInputEvent[] {
    clearTimeout(this.escapeTimer);
    const events = this.parser.feed(chunk, { detectUnbracketedMultilinePaste: true });
    for (const event of events) {
      this.applyInputEvent(event);
    }
    if (this.parser.hasPendingEscape()) {
      // A bare Esc shares its prefix with cursor keys and bracketed paste.
      this.escapeTimer = setTimeout(() => {
        const event = this.parser.flushStandaloneEscape();
        if (event) this.applyInputEvent(event);
      }, 50);
    }
    return events;
  }

  renderFullFrame(): TuiFrame {
    this.counters.layoutCount += 1;
    const layoutOptions = {
      width: this.width,
      height: this.height,
      ...this.transcriptLayoutOptions(),
    };
    const frame = this.state.inspector
      ? this.buildInspectorFrame()
      : this.showingTranscript
        ? renderTranscriptPagerFrame(this.state, {
            ...layoutOptions,
            transcriptPager: this.transcriptPager,
          })
        : renderTuiUiFrame(this.state, { ...layoutOptions, transcriptPager: this.chatPager });
    this.lastFrame = frame;
    this.counters.paintCount += 1;
    return frame;
  }

  private paint(): void {
    if (this.stopped || this.surfaceFailed) return;
    try {
      const frame = this.renderFullFrame();
      void this.surface?.render(frame).catch(error => this.handleSurfaceError(error));
    } catch (error) {
      this.handleSurfaceError(error);
    }
  }

  /** Project only completed records onto the shell once when the UI releases the terminal. */
  completedHistoryRows(width = this.width): StyledRow[] {
    const blocks: StyledRow[][] = [];
    let remaining = EXIT_HISTORY_ROWS;
    for (let index = this.state.transcript.length - 1; index >= 0 && remaining > 0; index -= 1) {
      const entry = this.state.transcript[index];
      if (!entry.finalized) continue;
      const layout = this.layoutTranscriptRecord(entry, width);
      const rows = layout.slice(-remaining);
      remaining -= rows.length;
      blocks.push(rows);
    }
    return blocks.reverse().flat();
  }

  /** Layout a transcript record once per revision/width/theme combination. */
  private layoutTranscriptRecord(entry: TuiTranscriptRecord, width: number): StyledRow[] {
    const cached = this.transcriptCache.get(
      entry.id,
      entry.revision,
      this.state.transcriptGeneration,
      width,
      this.themeId
    );
    if (cached) return cached;

    const rows = layoutTranscriptEntry(entry, {
      width,
      theme: this.theme,
      toolOutputMode: entry.title === 'inspector-export' ? 'full' : this.state.toolOutputViewMode,
      thinkingShortcut: this.thinkingShortcut,
    });
    this.transcriptCache.set(
      entry.id,
      entry.revision,
      rows,
      this.state.transcriptGeneration,
      width,
      this.themeId
    );
    return rows;
  }

  private get thinkingShortcut(): string {
    return (this.options.keymap?.transcript?.[0] ?? 'ctrl+o')
      .split('+')
      .map(part => part.charAt(0).toUpperCase() + part.slice(1))
      .join('+');
  }

  private get thinkingGeometry() {
    return { width: this.width, height: this.height, theme: this.theme };
  }

  private transcriptLayoutOptions() {
    return {
      transcriptWidth: this.width,
      theme: this.theme,
      toolOutputMode: this.state.toolOutputViewMode,
      statusLine: this.options.statusLine,
      mascot: this.options.mascot,
      startupRows:
        this.state.transcript.length === 0 ? this.options.startupRows?.(this.width) : undefined,
      animationFrame: this.animationFrame,
      layoutTranscriptRecord: (entry: TuiTranscriptRecord, width: number) =>
        this.layoutTranscriptRecord(entry, width),
    };
  }

  private startAnimation(): void {
    if (this.animationTimer || this.options.motion === 'off') {
      return;
    }
    this.animationTimer = setInterval(
      () => {
        if (
          this.state.overlay?.type === 'permission' ||
          this.state.inspector ||
          this.showingTranscript
        )
          return;
        this.animationFrame = (this.animationFrame + 1) % 8;
        this.scheduler.request('stream');
      },
      this.options.motion === 'reduced' ? 500 : 250
    );
    this.animationTimer.unref?.();
  }

  private stopAnimation(): void {
    if (this.animationTimer) clearInterval(this.animationTimer);
    this.animationTimer = null;
    this.animationFrame = 0;
  }

  private handleSurfaceError(error: unknown): void {
    if (this.surfaceFailed) return;
    this.surfaceFailed = true;
    const message = error instanceof Error ? error.message : String(error);
    this.state = tuiUiReducer(this.state, {
      type: 'setStatus',
      message: `TUI output error: ${message}`,
    });
    this.options.onSurfaceError?.(error);
  }

  private applyInputEvent(event: TuiInputEvent): void {
    if (this.stopped) return;
    if (this.state.inspector) {
      this.applyInspectorInput(event);
      return;
    }
    if (this.showingTranscript) {
      this.applyTranscriptInput(event);
      return;
    }
    if (this.state.overlay?.type === 'permission') {
      if (event.type === 'text') {
        const answer = event.value.trim().toLowerCase();
        if (answer === 'y' || answer === 'yes') {
          this.answerPermission(true);
          return;
        }
        if (answer === 'n' || answer === 'no') {
          this.answerPermission(false);
          return;
        }
        return;
      }
      // Ignore paste and non-escape keys during permission overlay
      if (event.type === 'paste') return;
    }

    switch (event.type) {
      case 'text':
      case 'paste':
        if (event.type === 'text' && event.value === '?' && this.state.prompt.value === '') {
          this.dispatch({ type: 'showShortcuts' });
          return;
        }
        this.updatePrompt(
          insertAtCursor(this.state.prompt.value, this.state.prompt.cursor, event.value)
        );
        return;
      case 'wheel':
        if (!this.state.overlay) {
          this.chatPager.scroll(3 * event.direction);
          this.scheduler.request('immediate');
        }
        return;
      case 'key':
        this.applyKey(event.key);
        return;
    }
  }

  private applyKey(key: TuiKey): void {
    const { value, cursor } = this.state.prompt;
    const overlay = this.state.overlay;

    if (key === 'shift+tab') {
      // Mode changes are runtime-owned. While work or a permission decision is
      // active, the runtime stages the change for the next logical request and
      // leaves the current turn/overlay untouched.
      void this.options.onCycleAgentMode?.();
      return;
    }

    if (overlay?.type === 'sessions') {
      switch (key) {
        case 'up':
          this.dispatch({ type: 'moveOverlaySelection', delta: -1 });
          return;
        case 'down':
        case 'tab':
          this.dispatch({ type: 'moveOverlaySelection', delta: 1 });
          return;
        case 'pageup':
          this.dispatch({
            type: 'moveOverlaySelection',
            delta: -Math.max(1, overlay.request.maxVisibleItems ?? 10),
          });
          return;
        case 'pagedown':
          this.dispatch({
            type: 'moveOverlaySelection',
            delta: Math.max(1, overlay.request.maxVisibleItems ?? 10),
          });
          return;
        case 'enter':
          this.submitPrompt({ allowEmpty: true });
          return;
      }
    }

    if (overlay?.type === 'model') {
      switch (key) {
        case 'up':
          this.dispatch({ type: 'moveOverlaySelection', delta: -1 });
          return;
        case 'down':
        case 'tab':
          this.dispatch({ type: 'moveOverlaySelection', delta: 1 });
          return;
        case 'pageup':
          this.dispatch({
            type: 'moveOverlaySelection',
            delta: -Math.max(1, overlay.request.maxVisibleItems ?? 10),
          });
          return;
        case 'pagedown':
          this.dispatch({
            type: 'moveOverlaySelection',
            delta: Math.max(1, overlay.request.maxVisibleItems ?? 10),
          });
          return;
        case 'enter':
          this.submitPrompt({ allowEmpty: true });
          return;
        case 'escape':
          this.dispatch({ type: 'closeOverlay' });
          return;
      }
    }

    if (overlay?.type === 'edit') {
      switch (key) {
        case 'up':
          this.dispatch({ type: 'moveOverlaySelection', delta: -1 });
          return;
        case 'down':
        case 'tab':
          this.dispatch({ type: 'moveOverlaySelection', delta: 1 });
          return;
        case 'pageup':
          this.dispatch({ type: 'moveOverlaySelection', delta: -10 });
          return;
        case 'pagedown':
          this.dispatch({ type: 'moveOverlaySelection', delta: 10 });
          return;
        case 'enter':
        case 'escape':
          this.dispatch({ type: 'closeOverlay' });
          return;
      }
    }

    if (overlay?.type === 'commands') {
      switch (key) {
        case 'up':
          this.dispatch({ type: 'moveOverlaySelection', delta: -1 });
          return;
        case 'down':
          this.dispatch({ type: 'moveOverlaySelection', delta: 1 });
          return;
        case 'pageup':
          this.dispatch({ type: 'moveOverlaySelection', delta: -10 });
          return;
        case 'pagedown':
          this.dispatch({ type: 'moveOverlaySelection', delta: 10 });
          return;
        case 'tab':
          this.completeCommand(overlay.items[overlay.selectedIndex], false);
          return;
        case 'enter':
          if (value.trim() !== '/' || overlay.selectedIndex !== 0) {
            const selected = overlay.items[overlay.selectedIndex];
            if (selected) this.completeCommand(selected, true);
            else this.submitPrompt();
          }
          return;
        case 'escape':
          this.dismissedCommandToken = getCommandToken(value);
          this.dispatch({ type: 'closeOverlay' });
          return;
      }
    }

    if (overlay?.type === 'files') {
      switch (key) {
        case 'up':
          this.dispatch({ type: 'moveOverlaySelection', delta: -1 });
          return;
        case 'down':
          this.dispatch({ type: 'moveOverlaySelection', delta: 1 });
          return;
        case 'pageup':
          this.dispatch({ type: 'moveOverlaySelection', delta: -10 });
          return;
        case 'pagedown':
          this.dispatch({ type: 'moveOverlaySelection', delta: 10 });
          return;
        case 'tab':
        case 'enter':
          this.completeFile(overlay.items[overlay.selectedIndex]);
          return;
        case 'escape':
          this.dispatch({ type: 'closeOverlay' });
          return;
      }
    }

    if (overlay?.type === 'shortcuts') {
      switch (key) {
        case 'enter':
        case 'escape':
          this.dispatch({ type: 'closeOverlay' });
          return;
      }
    }

    if (overlay?.type === 'permission') {
      switch (key) {
        case 'up':
          this.dispatch({ type: 'moveOverlaySelection', delta: -1 });
          return;
        case 'down':
        case 'tab':
          this.dispatch({ type: 'moveOverlaySelection', delta: 1 });
          return;
        case 'enter': {
          const item = createPermissionDecisionPickerState(overlay.request).visibleItems[
            overlay.selectedIndex
          ];
          this.answerPermission(item?.approved ?? false);
          return;
        }
        case 'escape':
        case 'ctrl+c':
          this.answerPermission(false);
          return;
      }
      return;
    }

    const configuredAction = this.configuredActionForKey(key);
    if (configuredAction) {
      switch (configuredAction) {
        case 'submit':
          this.submitPrompt();
          return;
        case 'queue':
          if (this.state.processing) {
            this.queuePrompt();
            return;
          }
          break;
        case 'interrupt':
          this.options.onInterrupt?.();
          return;
        case 'history-search':
          this.reverseHistorySearch();
          return;
        case 'external-editor':
          this.openComposerInExternalEditor();
          return;
        case 'transcript':
          this.openToolInspector();
          return;
        case 'redraw':
          this.redraw();
          return;
        case 'exit':
          if (!value) void this.options.onExit?.();
          return;
      }
    }

    switch (key) {
      case 'ctrl+t':
        this.openTranscriptPager();
        return;
      case 'pageup':
      case 'pagedown':
        this.chatPager.page(key === 'pageup' ? -1 : 1);
        this.scheduler.request('immediate');
        return;
      case 'ctrl+o':
        this.openToolInspector();
        return;
      case 'ctrl+l':
        this.redraw();
        return;
      case 'ctrl+r':
        this.reverseHistorySearch();
        return;
      case 'ctrl+e':
        this.openComposerInExternalEditor();
        return;
      case 'ctrl+d':
        if (!value) void this.options.onExit?.();
        return;
      case 'enter':
        this.submitPrompt();
        return;
      case 'newline':
        this.updatePrompt(insertAtCursor(value, cursor, '\n'));
        return;
      case 'backspace':
        this.updatePrompt(deleteBeforeCursor(value, cursor));
        return;
      case 'delete':
        this.updatePrompt(deleteAfterCursor(value, cursor));
        return;
      case 'left':
        this.updatePrompt({ value, cursor: previousBoundary(value, cursor) });
        return;
      case 'right':
        this.updatePrompt({ value, cursor: nextBoundary(value, cursor) });
        return;
      case 'home':
        this.moveCursorLineHome();
        return;
      case 'end':
        this.moveCursorLineEnd();
        return;
      case 'ctrl+u':
        this.updatePrompt({ value: '', cursor: 0 });
        this.dispatch({ type: 'closeOverlay' });
        return;
      case 'ctrl+w':
        this.updatePrompt(deleteWordBeforeCursor(value, cursor));
        return;
      case 'ctrl+c':
        this.options.onCtrlC?.();
        return;
      case 'escape':
        this.dispatch({ type: 'closeOverlay' });
        if (this.state.processing) this.options.onInterrupt?.();
        return;
      case 'tab':
        if (getCommandToken(value)) {
          this.syncPromptOverlay(value, cursor, true);
          return;
        }
        if (this.state.processing && value.trim()) {
          this.queuePrompt();
          return;
        }
        this.syncPromptOverlay(value, cursor);
        return;
      case 'up':
        this.moveCursorVertically(-1);
        return;
      case 'down':
        this.moveCursorVertically(1);
        return;
    }
  }

  private configuredActionForKey(key: TuiKey): keyof NonNullable<UIConfig['keymap']> | null {
    const matches = Object.entries(this.options.keymap ?? {}).filter(([, bindings]) =>
      bindings?.includes(key)
    );
    return (matches[0]?.[0] as keyof NonNullable<UIConfig['keymap']> | undefined) ?? null;
  }

  private queuePrompt(): void {
    const input = this.state.prompt.value.trim();
    if (!input || getCommandToken(input)) return;
    try {
      const queued = this.options.onQueueSubmit?.(input);
      if (queued === false) return;
      this.history = pushHistoryEntry(this.history, input);
      this.updatePrompt({ value: '', cursor: 0 });
      this.dispatch({ type: 'closeOverlay' });
      if (queued instanceof Promise) void queued.catch(() => this.reportSubmitFailure());
    } catch {
      this.reportSubmitFailure();
    }
  }

  private reverseHistorySearch(): void {
    const currentValue = this.state.prompt.value;
    const query =
      this.historySearchIndex > 0 && currentValue === this.historySearchMatch
        ? this.historySearchQuery
        : currentValue.trim().toLowerCase();
    if (query !== this.historySearchQuery) {
      this.historySearchQuery = query;
      this.historySearchIndex = 0;
    }
    const matches = [...this.history.entries]
      .reverse()
      .filter(entry => !query || entry.toLowerCase().includes(query));
    if (matches.length === 0) {
      this.historySearchMatch = '';
      this.dispatch({ type: 'setStatus', message: 'No matching input history.' });
      return;
    }
    const match = matches[this.historySearchIndex % matches.length];
    this.historySearchIndex += 1;
    this.historySearchMatch = match;
    this.updatePrompt({ value: match, cursor: match.length });
    this.dispatch({
      type: 'setStatus',
      message: `History ${((this.historySearchIndex - 1) % matches.length) + 1}/${matches.length}`,
    });
  }

  private openComposerInExternalEditor(): void {
    if (!this.options.onOpenExternalEditor) {
      this.dispatch({ type: 'setStatus', message: 'External editor is unavailable.' });
      return;
    }
    const original = this.state.prompt.value;
    this.modalTransition = this.modalTransition
      .then(async () => {
        const directory = await mkdtemp(join(tmpdir(), 'orion-code-prompt-'));
        const filePath = join(directory, 'prompt.md');
        try {
          await writeFile(filePath, original, { encoding: 'utf8', mode: 0o600 });
          if (this.stopped) return;
          await this.options.onOpenExternalEditor!(filePath);
          const next = await readFile(filePath, 'utf8');
          this.updatePrompt({ value: next, cursor: next.length });
        } finally {
          await rm(directory, { recursive: true, force: true });
        }
      })
      .catch(error => {
        this.dispatch({
          type: 'setStatus',
          message: `External editor failed: ${error instanceof Error ? error.message : String(error)}`,
        });
      });
  }

  /** Navigate to previous history entry. */
  private historyBack(): void {
    if (this.state.overlay) return; // overlay handles up/down itself
    const { value } = this.state.prompt;
    const next = historyPrevious(this.history, value);
    this.history = next;
    const displayValue = historyCurrentValue(next, value);
    this.dispatch({ type: 'setPrompt', value: displayValue, cursor: displayValue.length });
  }

  /** Navigate to next history entry (or back to draft). */
  private historyForward(): void {
    if (this.state.overlay) return;
    const { value } = this.state.prompt;
    const next = historyNext(this.history);
    this.history = next;
    const displayValue = historyCurrentValue(next, value);
    this.dispatch({ type: 'setPrompt', value: displayValue, cursor: displayValue.length });
  }

  private moveCursorVertically(direction: -1 | 1): void {
    if (this.state.overlay) return;
    const { value, cursor } = this.state.prompt;
    const next = moveTuiPromptVisualCursor(value, cursor, this.width, direction);
    if (next !== undefined) this.updatePrompt({ value, cursor: next });
    else if (direction < 0) this.historyBack();
    else this.historyForward();
  }

  /** Home: move to the start of the current logical line (not whole buffer). */
  private moveCursorLineHome(): void {
    const { value, cursor } = this.state.prompt;
    const { line } = lineColOfCursor(value, cursor);
    this.updatePrompt({ value, cursor: cursorOfLineCol(value, line, 0) });
  }

  /** End: move to the end of the current logical line (not whole buffer). */
  private moveCursorLineEnd(): void {
    const { value, cursor } = this.state.prompt;
    const { line } = lineColOfCursor(value, cursor);
    const lines = value.split('\n');
    this.updatePrompt({
      value,
      cursor: cursorOfLineCol(value, line, lines[line].length),
    });
  }

  private submitPrompt(options: { allowEmpty?: boolean } = {}): void {
    const { value: input, cursor } = this.state.prompt;
    if (!input.trim() && !options.allowEmpty) return;
    if (input.trim() === '/') {
      this.syncPromptOverlay(input, cursor, true);
      return;
    }
    this.updatePrompt({ value: '', cursor: 0 });
    try {
      const submission = this.handleLocalCommand(input) || this.options.onSubmit?.(input);
      if (submission === false) {
        this.dismissedCommandToken = getCommandToken(input);
        this.updatePrompt({ value: input, cursor });
        return;
      }
      this.history = pushHistoryEntry(this.history, input);
      if (submission instanceof Promise) {
        void submission.catch(() => this.reportSubmitFailure());
      }
    } catch {
      this.reportSubmitFailure();
    }
  }

  private reportSubmitFailure(): void {
    this.events.append({ role: 'error', content: 'Input submission failed.' });
  }

  private handleLocalCommand(input: string): boolean {
    const command = input.trim();
    if (command === '/queue') {
      const items = this.state.followupQueue.items;
      this.dispatch({
        type: 'setStatus',
        message: items.length
          ? `Queue ${items.length}/${this.state.followupQueue.limit}: ${items
              .map((item, index) => `${index + 1}. ${item.text.replace(/\s+/gu, ' ').slice(0, 28)}`)
              .join(' · ')}`
          : 'Follow-up queue is empty.',
      });
      return true;
    }
    if (command === '/queue resume') {
      this.options.onQueueResume?.();
      return true;
    }
    if (command === '/queue clear') {
      void this.options.onQueueClear?.();
      return true;
    }
    const match = command.match(/^\/tool-output(?:\s+(adaptive|collapsed|full))?$/u);
    if (match) {
      const mode = match[1] as TuiUiState['toolOutputViewMode'] | undefined;
      if (mode) this.dispatch({ type: 'setToolOutputViewMode', mode });
      this.dispatch({
        type: 'setStatus',
        message: `tool output: ${mode ?? this.state.toolOutputViewMode}`,
      });
      return true;
    }
    if (/^\/tool-output(?:\s|$)/u.test(command)) {
      this.dispatch({
        type: 'setStatus',
        message: 'Usage: /tool-output adaptive|collapsed|full',
      });
      return true;
    }
    return false;
  }

  redraw(): void {
    this.surface?.invalidate();
    this.scheduler.request('immediate');
  }

  private updatePrompt(next: { value: string; cursor: number }): void {
    this.dispatch({ type: 'setPrompt', value: next.value, cursor: next.cursor });
    this.syncPromptOverlay(next.value, next.cursor);
  }

  private syncPromptOverlay(value: string, cursor: number, reopen = false): void {
    const token = getCommandToken(value);
    if (reopen || token !== this.dismissedCommandToken) this.dismissedCommandToken = undefined;
    const overlay = this.state.overlay;
    if (overlay?.type === 'shortcuts') {
      if (value.trim()) this.dispatch({ type: 'closeOverlay' });
    } else if (overlay && overlay.type !== 'commands' && overlay.type !== 'files') {
      return;
    }

    if (token && cursor > 0 && cursor <= token.length && token !== this.dismissedCommandToken) {
      const query = token.slice(1);
      this.dispatch({
        type: 'showCommandPalette',
        query,
        items: visibleCommandItems(query),
      });
      return;
    }

    const fileQuery = cursor === value.length ? getFileQuery(value) : null;
    if (fileQuery) {
      this.dispatch({
        type: 'showFilePicker',
        base: fileQuery.base,
        query: fileQuery.query,
        items: visibleFileItems(this.options.cwd ?? process.cwd(), value),
      });
      return;
    }

    if (this.state.overlay?.type === 'commands' || this.state.overlay?.type === 'files') {
      this.dispatch({ type: 'closeOverlay' });
    }
  }

  private completeCommand(item: TuiPickerItem | undefined, submitImmediately: boolean): void {
    const { value } = this.state.prompt;
    const token = getCommandToken(value);
    if (!item || !token) return;
    const command = findCommand(item.value);
    const tail = value.slice(token.length);
    const separator = !submitImmediately && !tail && command?.argumentHint ? ' ' : '';
    this.dismissedCommandToken = item.label;
    this.dispatch({ type: 'closeOverlay' });
    this.dispatch({
      type: 'setPrompt',
      value: item.label + separator + tail,
      cursor: item.label.length + separator.length,
    });
    if (submitImmediately) this.submitPrompt();
  }

  private completeFile(item: TuiPickerItem | undefined): void {
    if (!item) return;
    const fileQuery = getFileQuery(this.state.prompt.value);
    if (!fileQuery) return;
    const value = `${fileQuery.base}@${item.value}${item.value.endsWith('/') ? '' : ' '}`;
    this.dispatch({ type: 'closeOverlay' });
    this.dispatch({ type: 'setPrompt', value, cursor: value.length });
  }

  private answerPermission(approved: boolean): void {
    const overlay = this.state.overlay;
    if (overlay?.type !== 'permission') return;
    this.dispatch({ type: 'closeOverlay' });
    void this.options.onPermissionDecision?.(overlay.request.id, approved, 'once');
  }

  /** Wait for an explicit editor or export action and the resulting paint. */
  async waitForModalSurface(): Promise<void> {
    await this.modalTransition;
    this.scheduler.flush();
    await this.surface?.whenIdle();
  }

  private openTranscriptPager(): void {
    this.transcriptPager.reset();
    this.showingTranscript = true;
    this.scheduler.request('immediate');
  }

  private applyTranscriptInput(event: TuiInputEvent): void {
    if (event.type === 'wheel') {
      this.transcriptPager.scroll(3 * event.direction);
    } else if (event.type === 'key') {
      switch (event.key) {
        case 'ctrl+t':
        case 'ctrl+c':
        case 'escape':
          this.showingTranscript = false;
          break;
        case 'ctrl+o':
          this.showingTranscript = false;
          this.openToolInspector();
          break;
        case 'home':
          this.transcriptPager.first();
          break;
        case 'end':
          this.transcriptPager.last();
          break;
        case 'pageup':
        case 'pagedown':
          this.transcriptPager.page(event.key === 'pageup' ? -1 : 1);
          break;
        case 'up':
        case 'down':
          this.transcriptPager.scroll(event.key === 'up' ? -1 : 1);
          break;
        case 'ctrl+l':
          this.redraw();
          return;
        default:
          return;
      }
    } else {
      return;
    }
    this.scheduler.request('immediate');
  }

  private openToolInspector(): void {
    if (this.state.inspector) return;
    this.inputOwnership.capture('inspector', {
      value: this.state.prompt.value,
      cursor: this.state.prompt.cursor,
      parserState: this.parser.getState(),
    });
    this.state = tuiUiReducer(this.state, { type: 'openToolInspector' });
    this.inspectorSearchActive = false;
    this.showingThinking = false;
    this.thinkingHistory.resetSelection();
    this.paintInspector();
  }

  private closeToolInspector(): void {
    if (!this.state.inspector) return;
    this.inspectorController?.cancel();
    this.state = tuiUiReducer(this.state, { type: 'closeToolInspector' });
    const snapshot = this.inputOwnership.restore();
    if (snapshot) {
      this.parser.setState(snapshot.parserState);
      this.state = tuiUiReducer(this.state, {
        type: 'setPrompt',
        value: snapshot.value,
        cursor: snapshot.cursor,
      });
    }
    this.inspectorSearchActive = false;
    this.scheduler.request('immediate');
  }

  private applyInspectorInput(event: TuiInputEvent): void {
    if (event.type === 'paste') return;
    if (event.type === 'key' && event.key === 'ctrl+l') {
      this.redraw();
      return;
    }
    if (event.type === 'key' && event.key === 'ctrl+t') {
      this.closeToolInspector();
      this.openTranscriptPager();
      return;
    }
    if (
      (event.type === 'key' && ['ctrl+o', 'escape', 'ctrl+c'].includes(event.key)) ||
      (event.type === 'text' &&
        !this.inspectorSearchActive &&
        (event.value === 'q' || event.value === 'Q'))
    ) {
      this.closeToolInspector();
      return;
    }
    if (
      event.type === 'key' &&
      (event.key === 'tab' || event.key === 'shift+tab') &&
      !this.inspectorSearchActive
    ) {
      this.showingThinking = !this.showingThinking;
      this.paintInspector();
      return;
    }
    if (this.showingThinking) {
      if (this.thinkingHistory.handle(event, this.state.transcript, this.thinkingGeometry)) {
        this.paintInspector();
      }
      return;
    }
    if (event.type === 'wheel') {
      void this.scrollInspectorDetail(3 * event.direction);
      return;
    }
    if (event.type === 'text') {
      if (!this.inspectorSearchActive) {
        if (event.value === 'j') {
          this.moveInspectorSelection(1);
          return;
        }
        if (event.value === 'k') {
          this.moveInspectorSelection(-1);
          return;
        }
        if (event.value === ' ') {
          void this.toggleInspectorDetail();
          return;
        }
        if (event.value === 'g') {
          this.moveInspectorSelectionTo('first');
          return;
        }
        if (event.value === 'G') {
          this.moveInspectorSelectionTo('last');
          return;
        }
        if (event.value === 'n' && this.state.inspector?.searchQuery) {
          this.moveInspectorSelection(1, true);
          return;
        }
        if (event.value === 'N' && this.state.inspector?.searchQuery) {
          this.moveInspectorSelection(-1, true);
          return;
        }
        if (event.value === 'v') {
          this.openSelectedInspectorDetailInEditor();
          return;
        }
      }
      if (!this.inspectorSearchActive && event.value === '/') {
        this.inspectorSearchActive = true;
        this.state = tuiUiReducer(this.state, { type: 'setToolInspectorSearch', query: '' });
        this.paintInspector();
        return;
      }
      if (!this.inspectorSearchActive && event.value === '[') {
        this.exportInspectorResults();
        return;
      }
      if (this.inspectorSearchActive) {
        const query = `${this.state.inspector?.searchQuery ?? ''}${event.value}`;
        this.state = tuiUiReducer(this.state, { type: 'setToolInspectorSearch', query });
        this.paintInspector();
      }
      return;
    }

    switch (event.key) {
      case 'up':
        this.moveInspectorSelection(-1);
        return;
      case 'down':
        this.moveInspectorSelection(1);
        return;
      case 'pageup':
      case 'ctrl+u':
        void this.scrollInspectorDetail(-10);
        return;
      case 'pagedown':
      case 'ctrl+d':
        void this.scrollInspectorDetail(10);
        return;
      case 'home':
        this.moveInspectorSelectionTo('first');
        return;
      case 'end':
        this.moveInspectorSelectionTo('last');
        return;
      case 'backspace': {
        if (!this.inspectorSearchActive) return;
        const query = this.state.inspector?.searchQuery ?? '';
        this.state = tuiUiReducer(this.state, {
          type: 'setToolInspectorSearch',
          query: query.slice(0, -1),
        });
        this.paintInspector();
        return;
      }
      case 'enter':
        if (this.inspectorSearchActive) {
          this.inspectorSearchActive = false;
          this.paintInspector();
          return;
        }
        void this.toggleInspectorDetail();
        return;
      case 'ctrl+e':
        this.state = tuiUiReducer(this.state, { type: 'toggleAllToolInspectorEntries' });
        this.paintInspector();
        return;
    }
  }

  private async toggleInspectorDetail(): Promise<void> {
    const inspector = this.state.inspector;
    const controller = this.inspectorController;
    if (!inspector || !controller) return;
    const { selected, detail } = controller.view(this.state.recentToolDetails, inspector);
    if (!selected) return;
    const wasExpanded = inspector.expandedCallIds.includes(selected.callId);
    this.state = tuiUiReducer(this.state, {
      type: 'toggleToolInspectorEntry',
      callId: selected.callId,
    });
    this.paintInspector();
    if (wasExpanded) {
      controller.cancel();
    } else if (!detail || (detail.error && !detail.content)) {
      await controller.load(selected);
      this.paintInspector();
    }
  }

  private async scrollInspectorDetail(delta: number): Promise<void> {
    const inspector = this.state.inspector;
    const controller = this.inspectorController;
    if (!inspector || !controller) return;
    const view = controller.view(this.state.recentToolDetails, inspector);
    const { selected, detail } = view;
    if (!selected || !view.expandedCallIds.includes(selected.callId)) return;
    const maxOffset = toolInspectorMaxOffset(view, this.width, this.height);
    const current = Math.min(maxOffset, inspector.detailOffset);
    const target = Math.max(0, current + delta);
    this.state = tuiUiReducer(this.state, {
      type: 'scrollToolInspector',
      delta: Math.min(maxOffset, target) - inspector.detailOffset,
    });
    this.paintInspector();
    if (delta > 0 && !detail?.loading && target >= maxOffset) {
      if (!detail) await controller.load(selected);
      else if (detail.nextOffsetBytes !== undefined) await controller.load(selected, true);
      this.paintInspector();
    }
  }

  private moveInspectorSelection(delta: number, wrap = false): void {
    const inspector = this.state.inspector;
    if (!inspector || !this.inspectorController) return;
    const view = this.inspectorController.view(this.state.recentToolDetails, inspector);
    if (view.entries.length === 0) return;
    const target = wrap
      ? (view.selectedIndex + delta + view.entries.length) % view.entries.length
      : Math.max(0, Math.min(view.entries.length - 1, view.selectedIndex + delta));
    this.inspectorController.cancel();
    this.state = tuiUiReducer(this.state, { type: 'setToolInspectorSelection', index: target });
    this.paintInspector();
  }

  private moveInspectorSelectionTo(edge: 'first' | 'last'): void {
    const inspector = this.state.inspector;
    if (!inspector || !this.inspectorController) return;
    const view = this.inspectorController.view(this.state.recentToolDetails, inspector);
    if (view.entries.length === 0) return;
    this.inspectorController.cancel();
    this.state = tuiUiReducer(this.state, {
      type: 'setToolInspectorSelection',
      index: edge === 'first' ? 0 : view.entries.length - 1,
    });
    this.paintInspector();
  }

  private exportInspectorResults(): void {
    const inspector = this.state.inspector;
    const controller = this.inspectorController;
    if (!inspector || !controller) return;
    const entries = controller.view(this.state.recentToolDetails, inspector).entries;
    const generation = this.state.transcriptGeneration;
    this.closeToolInspector();
    this.modalTransition = this.modalTransition
      .then(async () => {
        if (this.stopped || generation !== this.state.transcriptGeneration) return;
        for (const entry of entries) {
          let heading = `#${entry.sequence} ${entry.toolName}\n`;
          for await (const page of controller.readPages(entry)) {
            if (this.stopped || generation !== this.state.transcriptGeneration) return;
            this.events.append({
              role: 'tool',
              title: 'inspector-export',
              content: heading + page.content,
              live: false,
            });
            heading = '';
          }
        }
        this.dispatch({
          type: 'setStatus',
          message: `Exported ${entries.length} tool result${entries.length === 1 ? '' : 's'} to transcript.`,
        });
      })
      .catch(error => {
        this.dispatch({
          type: 'setStatus',
          message: `Inspector export failed: ${error instanceof Error ? error.message : String(error)}`,
        });
      });
  }

  private openSelectedInspectorDetailInEditor(): void {
    const inspector = this.state.inspector;
    if (!inspector || !this.inspectorController) return;
    const selected = this.inspectorController.view(
      this.state.recentToolDetails,
      inspector
    ).selected;
    if (!selected) return;
    if (!this.options.onOpenExternalEditor) {
      this.state = tuiUiReducer(this.state, {
        type: 'setStatus',
        message: 'External editor is unavailable in this TUI environment.',
      });
      this.paintInspector();
      return;
    }
    this.closeToolInspector();
    this.modalTransition = this.modalTransition
      .then(async () => {
        const directory = await mkdtemp(join(tmpdir(), 'orion-code-tool-'));
        const filePath = join(
          directory,
          `${selected.sequence}-${safeFileName(selected.toolName)}.txt`
        );
        try {
          await this.inspectorController!.writeDetailToFile(selected, filePath);
          if (this.stopped) return;
          await this.options.onOpenExternalEditor!(filePath);
          this.state = tuiUiReducer(this.state, {
            type: 'setStatus',
            message: `Viewed #${selected.sequence} ${selected.toolName} in external editor.`,
          });
        } finally {
          await rm(directory, { recursive: true, force: true });
        }
        this.redraw();
      })
      .catch(error => {
        this.state = tuiUiReducer(this.state, {
          type: 'setStatus',
          message: `External editor failed: ${error instanceof Error ? error.message : String(error)}`,
        });
        this.redraw();
      });
  }

  private paintInspector(): void {
    if (this.state.inspector) this.scheduler.request('immediate');
  }

  private buildInspectorFrame(): TuiFrame {
    if (this.showingThinking) {
      return this.thinkingHistory.render(this.state.transcript, this.thinkingGeometry);
    }
    const inspector = this.state.inspector;
    const view =
      inspector && this.inspectorController
        ? this.inspectorController.view(this.state.recentToolDetails, inspector)
        : {
            entries: [],
            selectedIndex: 0,
            expandedCallIds: [],
            searchQuery: '',
            detailOffset: 0,
          };
    return renderTranscriptInspectorFrame(view, {
      width: this.width,
      height: this.height,
      theme: this.theme,
    });
  }
}

function insertAtCursor(
  value: string,
  cursor: number,
  text: string
): { value: string; cursor: number } {
  const safeCursor = clampCursor(value, cursor);
  return {
    value: value.slice(0, safeCursor) + text + value.slice(safeCursor),
    cursor: safeCursor + text.length,
  };
}

function safeFileName(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]+/gu, '-').replace(/^-+|-+$/gu, '') || 'tool';
}

function deleteBeforeCursor(value: string, cursor: number): { value: string; cursor: number } {
  const safeCursor = clampCursor(value, cursor);
  if (safeCursor === 0) return { value, cursor: 0 };
  const previous = previousBoundary(value, safeCursor);
  return {
    value: value.slice(0, previous) + value.slice(safeCursor),
    cursor: previous,
  };
}

function deleteAfterCursor(value: string, cursor: number): { value: string; cursor: number } {
  const safeCursor = clampCursor(value, cursor);
  if (safeCursor >= value.length) return { value, cursor: safeCursor };
  const next = nextBoundary(value, safeCursor);
  return {
    value: value.slice(0, safeCursor) + value.slice(next),
    cursor: safeCursor,
  };
}

function deleteWordBeforeCursor(value: string, cursor: number): { value: string; cursor: number } {
  const safeCursor = clampCursor(value, cursor);
  const before = value.slice(0, safeCursor).replace(/\s*\S+\s*$/u, '');
  return {
    value: before + value.slice(safeCursor),
    cursor: before.length,
  };
}

function previousBoundary(value: string, cursor: number): number {
  const safeCursor = clampCursor(value, cursor);
  let previous = 0;
  for (const boundary of graphemeBoundaries(value)) {
    if (boundary >= safeCursor) break;
    previous = boundary;
  }
  return previous;
}

function nextBoundary(value: string, cursor: number): number {
  const safeCursor = clampCursor(value, cursor);
  for (const boundary of graphemeBoundaries(value)) {
    if (boundary > safeCursor) return boundary;
  }
  return value.length;
}

function graphemeBoundaries(value: string): number[] {
  const Segmenter = Intl.Segmenter;
  if (!Segmenter) {
    const boundaries: number[] = [0];
    let index = 0;
    for (const char of Array.from(value)) {
      index += char.length;
      boundaries.push(index);
    }
    return boundaries;
  }

  const segmenter = new Segmenter(undefined, { granularity: 'grapheme' });
  const boundaries = [0];
  for (const part of segmenter.segment(value)) {
    boundaries.push(part.index + part.segment.length);
  }
  return Array.from(new Set(boundaries)).sort((left, right) => left - right);
}

function clampCursor(value: string, cursor: number): number {
  if (!Number.isFinite(cursor)) return value.length;
  return Math.min(Math.max(0, Math.floor(cursor)), value.length);
}

/** Map an absolute character cursor to {line, col} within a multi-line value. */
function lineColOfCursor(value: string, cursor: number): { line: number; col: number } {
  const lines = value.split('\n');
  const safeCursor = clampCursor(value, cursor);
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

/** Map a {line, col} back to an absolute character cursor within a multi-line value. */
function cursorOfLineCol(value: string, line: number, col: number): number {
  const lines = value.split('\n');
  const safeLine = Math.max(0, Math.min(line, lines.length - 1));
  let offset = 0;
  for (let i = 0; i < safeLine; i++) {
    offset += lines[i].length + 1;
  }
  return offset + Math.max(0, Math.min(col, lines[safeLine].length));
}
