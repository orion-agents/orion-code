import { renderFrameRows, type TuiFrame } from '../tui-core/frame';
import type { StyledRow, TuiTheme } from '../tui-core/style';
import { TuiInputParser, type TuiInputEvent, type TuiKey } from '../tui-core/input-parser';
import type { UiEventSink } from '../runtime/ui-events';
import type { ThreadTranscriptHistorySource } from '../runtime/thread-session-index';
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
  type FollowupQueueOverlay,
  type TuiOverlayState,
  type TuiPromptState,
  type TuiTranscriptRecord,
  type TuiUiState,
} from './state';
import { TranscriptToolOutput } from './transcript-tool-output';
import { TranscriptLayoutCache } from './transcript-cache';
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
import type { SessionMeta } from '../services/session-storage';
import type { SessionPickerPreviewMessage } from './session-picker-preview';
import type { SessionPickerOverlay } from './session-picker';

const EXIT_HISTORY_ROWS = 2_000;
const PREVIEW_DEBOUNCE_MS = 75;
const MAX_SESSION_QUERY_LENGTH = 512;

export type FollowupMutation =
  | { type: 'edit'; itemId: string; revision: number; text: string }
  | { type: 'move'; itemId: string; revision: number; index: number }
  | { type: 'remove'; itemId: string; revision: number };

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
  onQueueMutation?: (mutation: FollowupMutation) => string | undefined;
  onOpenSessionPicker?: () => void;
  onSelectSession?: (sessionId: string, allProjects: boolean) => boolean;
  loadSessionPreview?: (session: SessionMeta) => Promise<readonly SessionPickerPreviewMessage[]>;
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
  copyToClipboard?: (markdown: string) => Promise<void>;
  onOpenExternalEditor?: (filePath: string) => void | Promise<void>;
  statusLine?: readonly TuiStatusItem[];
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
  private previewTimer?: ReturnType<typeof setTimeout>;
  private previewGeneration = 0;
  private readonly scheduler: TuiRenderScheduler;
  private readonly surface: TerminalViewport | null;
  private readonly transcriptCache = new TranscriptLayoutCache();
  private readonly theme: ResolvedTuiTheme;
  private readonly themeId: string;
  private readonly historyLayoutCache = new TranscriptLayoutCache();
  private readonly now: () => number;
  private readonly toolOutput: TranscriptToolOutput | null;
  private readonly chatPager = new TranscriptPager();
  private readonly transcriptPager = new TranscriptPager();
  private historySource?: ThreadTranscriptHistorySource;
  private earlierCursor = 0;
  private pendingHistoryPage?: ReturnType<typeof setImmediate>;
  private restoredCompletionOrder = 0;
  private earlierRecords: TuiTranscriptRecord[] = [];
  private history: InputHistoryState = initialHistoryState;
  private historySearchQuery = '';
  private historySearchIndex = 0;
  private historySearchMatch = '';
  private dismissedCommandToken?: string;
  private animationFrame = 0;
  private activityStartedAt?: number;
  private activityTimer: ReturnType<typeof setInterval> | null = null;
  private surfaceFailed = false;
  private stopped = false;
  private showingTranscript = false;
  private clipboardQueue: Promise<void> = Promise.resolve();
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
    this.now = options.schedulerDeps?.now ?? (() => performance.now());
    this.toolOutput = options.detailRepository
      ? new TranscriptToolOutput(options.detailRepository, options.cwd ?? process.cwd())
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
    this.closeTranscriptPager();
    this.toolOutput?.reset();
    clearTimeout(this.escapeTimer);
    clearTimeout(this.previewTimer);
    this.stopActivity();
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
    const previous = this.state;
    this.state = tuiUiReducer(previous, action);
    if (previous.overlay !== this.state.overlay) this.updateSessionPreview(previous.overlay);
    if (this.state.overlay) this.closeTranscriptPager();
    if (this.state.transcriptGeneration !== previous.transcriptGeneration) {
      this.toolOutput?.reset();
      this.setTranscriptHistorySource(undefined);
      this.closeTranscriptPager();
      this.chatPager.reset();
      this.transcriptPager.reset();
    }
    if (action.type === 'setProcessing' && action.processing !== previous.processing) {
      if (action.processing) this.startActivity();
      else this.stopActivity();
    }
    if (action.type === 'setToolOutputViewMode' && action.mode !== previous.toolOutputViewMode) {
      this.transcriptCache.clear();
    }

    const priority = STREAM_ACTIONS.has(action.type) ? 'stream' : 'immediate';
    this.scheduler.request(priority);
  }

  private updateSessionPreview(previous: TuiOverlayState): void {
    const overlay = this.state.overlay;
    const session =
      overlay?.type === 'sessions' ? overlay.matches[overlay.selectedIndex] : undefined;
    const prior =
      previous?.type === 'sessions' ? previous.matches[previous.selectedIndex] : undefined;
    if (
      (overlay?.type !== 'sessions' && previous?.type !== 'sessions') ||
      (overlay?.type === 'sessions' &&
        previous?.type === 'sessions' &&
        overlay.request === previous.request &&
        session === prior)
    )
      return;

    clearTimeout(this.previewTimer);
    const generation = ++this.previewGeneration;
    const load = this.options.loadSessionPreview;
    if (!session || !load) return;
    this.previewTimer = setTimeout(() => {
      void (async () => {
        let messages: readonly SessionPickerPreviewMessage[] = [];
        try {
          messages = await load(session);
        } catch {
          // An unreadable preview must not prevent an explicit resume.
        }
        if (!this.stopped && generation === this.previewGeneration) {
          this.dispatch({ type: 'setSessionPreview', sessionId: session.id, messages });
        }
      })();
    }, PREVIEW_DEBOUNCE_MS);
    this.previewTimer.unref?.();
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

  setTranscriptHistorySource(source?: ThreadTranscriptHistorySource): void {
    this.historyLayoutCache.clear();
    this.historySource = source;
    this.earlierRecords = [];
    this.earlierCursor = source?.before ?? 0;
    this.restoredCompletionOrder = source ? this.state.latestCompletionOrder : 0;
  }

  renderFullFrame(): TuiFrame {
    this.counters.layoutCount += 1;
    const layoutOptions = {
      width: this.width,
      height: this.height,
      ...this.transcriptLayoutOptions(),
    };
    const visibleRecords = new Set<TuiTranscriptRecord>();
    const frame = this.showingTranscript
      ? renderTranscriptPagerFrame(this.state, {
          ...layoutOptions,
          transcriptPager: this.transcriptPager,
          olderRecords: this.earlierRecords,
          hasEarlierRecords: this.earlierCursor > 0,
          loadingEarlierRecords: this.pendingHistoryPage !== undefined,
          layoutTranscriptRecord: (entry, width) => this.layoutTranscriptRecord(entry, width, true),
          onVisibleRecord: entry => visibleRecords.add(entry),
        })
      : renderTuiUiFrame(this.state, { ...layoutOptions, transcriptPager: this.chatPager });
    if (this.showingTranscript) {
      this.toolOutput?.observe(visibleRecords, () => {
        this.historyLayoutCache.clear();
        if (this.showingTranscript && !this.stopped) this.scheduler.request('stream');
      });
    }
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
  private layoutTranscriptRecord(
    entry: TuiTranscriptRecord,
    width: number,
    history = false
  ): StyledRow[] {
    const cache = history ? this.historyLayoutCache : this.transcriptCache;
    const cached = cache.get(
      entry.id,
      entry.revision,
      this.state.transcriptGeneration,
      width,
      this.themeId
    );
    if (cached) return cached;

    // The chat stays byte-bounded on resume. The pager can render the retained entry on demand.
    const durableContent =
      history && entry.revision === 1
        ? this.historySource?.recentEntries.find(recent => recent.id === entry.id)?.content
        : undefined;
    const displayEntry =
      durableContent === undefined ? entry : { ...entry, content: durableContent };
    const rows = layoutTranscriptEntry(displayEntry, {
      width,
      theme: this.theme,
      toolOutputMode: this.state.toolOutputViewMode,
      history,
      artifactOutput: history ? this.toolOutput?.get(entry) : undefined,
    });
    cache.set(entry.id, entry.revision, rows, this.state.transcriptGeneration, width, this.themeId);
    return rows;
  }

  private transcriptLayoutOptions() {
    return {
      transcriptWidth: this.width,
      theme: this.theme,
      toolOutputMode: this.state.toolOutputViewMode,
      statusLine: this.options.statusLine,
      startupRows:
        this.state.transcript.length === 0 ? this.options.startupRows?.(this.width) : undefined,
      animationFrame: this.animationFrame,
      activityElapsedSeconds:
        this.activityStartedAt === undefined
          ? undefined
          : Math.max(0, Math.floor((this.now() - this.activityStartedAt) / 1000)),
      layoutTranscriptRecord: (entry: TuiTranscriptRecord, width: number) =>
        this.layoutTranscriptRecord(entry, width),
    };
  }

  private startActivity(): void {
    this.activityStartedAt = this.now();
    const animated = this.options.motion !== 'off';
    const interval = animated ? (this.options.motion === 'reduced' ? 500 : 250) : 1000;
    this.activityTimer = setInterval(() => {
      if (this.state.overlay?.type === 'permission' || this.showingTranscript) return;
      if (animated) this.animationFrame += 1;
      this.scheduler.request('stream');
    }, interval);
    this.activityTimer.unref?.();
  }

  private stopActivity(): void {
    if (this.activityTimer) clearInterval(this.activityTimer);
    this.activityTimer = null;
    this.activityStartedAt = undefined;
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
    if (this.showingTranscript) {
      this.applyTranscriptInput(event);
      return;
    }
    const overlay = this.state.overlay;
    if (overlay?.type === 'sessions' || overlay?.type === 'queue') {
      this.applyWorkbenchModalInput(event, overlay);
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

  private applyWorkbenchModalInput(
    event: TuiInputEvent,
    overlay: SessionPickerOverlay | FollowupQueueOverlay
  ): void {
    if (event.type === 'key' && event.key === 'ctrl+c') {
      this.options.onCtrlC?.();
      return;
    }
    if (event.type === 'key' && event.key === 'ctrl+l') {
      this.redraw();
      return;
    }
    if (overlay.type === 'sessions') {
      this.applySessionPickerInput(event, overlay);
      return;
    }
    this.applyFollowupQueueInput(event, overlay);
  }

  private applySessionPickerInput(event: TuiInputEvent, overlay: SessionPickerOverlay): void {
    const { query } = overlay;
    if (event.type === 'text' || event.type === 'paste') {
      const text = event.value
        .replace(/\s/gu, ' ')
        .slice(0, MAX_SESSION_QUERY_LENGTH - query.value.length);
      if (text)
        this.dispatch({
          type: 'setModalPrompt',
          prompt: insertAtCursor(query.value, query.cursor, text),
        });
      return;
    }
    const pageSize = overlay.request.maxVisibleItems ?? 10;
    const delta = pickerMovement(event, pageSize);
    if (delta) {
      this.dispatch({ type: 'moveOverlaySelection', delta });
      return;
    }
    if (event.type !== 'key') return;
    if (event.key === 'escape') {
      this.dispatch({ type: 'closeOverlay' });
      return;
    }
    if (event.key === 'enter') {
      if (overlay.request.readOnly) return;
      const selected = overlay.matches[overlay.selectedIndex];
      if (
        selected &&
        this.options.onSelectSession?.(selected.id, Boolean(overlay.request.allProjects))
      ) {
        this.dispatch({ type: 'closeOverlay' });
      }
      return;
    }
    if (event.key === 'newline') return;
    const next = editPromptText(query, event.key);
    if (next) this.dispatch({ type: 'setModalPrompt', prompt: next });
  }

  private applyFollowupQueueInput(event: TuiInputEvent, overlay: FollowupQueueOverlay): void {
    const { editor } = overlay;
    if (event.type === 'key' && event.key === 'escape') {
      this.dispatch({ type: editor ? 'endFollowupEdit' : 'closeOverlay' });
      return;
    }
    if (editor) {
      const { value, cursor } = editor.draft;
      if (event.type === 'text' || event.type === 'paste') {
        this.dispatch({
          type: 'setModalPrompt',
          prompt: insertAtCursor(value, cursor, event.value),
        });
      } else if (event.type === 'key' && event.key === 'enter') {
        if (
          this.mutateFollowupQueue({
            type: 'edit',
            itemId: editor.itemId,
            revision: editor.revision,
            text: value,
          })
        ) {
          this.dispatch({ type: 'endFollowupEdit' });
        }
      } else if (event.type === 'key') {
        const key = event.key;
        const moved =
          key === 'up' || key === 'down'
            ? moveTuiPromptVisualCursor(value, cursor, this.width, key === 'up' ? -1 : 1)
            : undefined;
        const next =
          moved === undefined ? editPromptText(editor.draft, key) : { value, cursor: moved };
        if (next) this.dispatch({ type: 'setModalPrompt', prompt: next });
      }
      return;
    }
    const delta = pickerMovement(event, 8);
    if (delta) {
      this.dispatch({ type: 'moveOverlaySelection', delta });
      return;
    }
    const items = this.state.followupQueue.items;
    const selected = items[overlay.selectedIndex];
    if (!selected) return;
    const target = { itemId: selected.id, revision: selected.revision };
    if (event.type === 'key' && event.key === 'enter') {
      this.dispatch({ type: 'beginFollowupEdit' });
    } else if (event.type === 'key' && event.key === 'delete') {
      this.mutateFollowupQueue({ type: 'remove', ...target });
    } else if (event.type === 'text' && (event.value === '[' || event.value === ']')) {
      const index = overlay.selectedIndex + (event.value === '[' ? -1 : 1);
      if (index >= 0 && index < items.length)
        this.mutateFollowupQueue({ type: 'move', ...target, index });
    }
  }

  private mutateFollowupQueue(mutation: FollowupMutation): boolean {
    let notice: string | undefined;
    try {
      notice = this.options.onQueueMutation
        ? this.options.onQueueMutation(mutation)
        : 'Queue editing is unavailable.';
    } catch {
      notice = 'Could not update the queue. Try again.';
    }
    if (notice) {
      this.dispatch({ type: 'setFollowupNotice', message: notice });
      return false;
    }
    this.dispatch({ type: 'setFollowupNotice', message: '' });
    return true;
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

    if (key === 'ctrl+p') {
      this.options.onOpenSessionPicker?.();
      return;
    }

    const configuredAction = this.configuredActionForKey(key);
    if (overlay && (configuredAction === 'transcript' || configuredAction === 'copy')) return;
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
          this.openTranscriptPager();
          return;
        case 'copy':
          this.copyLastResponse();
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
      case 'pageup':
      case 'pagedown':
        this.chatPager.page(key === 'pageup' ? -1 : 1);
        this.scheduler.request('immediate');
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
      case 'alt+up':
        if (!overlay && this.state.followupQueue.items.length > 0) {
          this.dispatch({
            type: 'showFollowupQueue',
            selectedIndex: this.state.followupQueue.items.length - 1,
          });
          this.dispatch({ type: 'beginFollowupEdit' });
        }
        return;
      case 'newline':
      case 'backspace':
      case 'delete':
      case 'left':
      case 'right':
      case 'home':
      case 'end':
      case 'ctrl+u':
      case 'ctrl+w': {
        const next = editPromptText({ value, cursor }, key);
        if (next) this.updatePrompt(next);
        if (key === 'ctrl+u') this.dispatch({ type: 'closeOverlay' });
        return;
      }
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
    const keymap = this.options.keymap;
    const matches = Object.entries(keymap ?? {}).find(([, bindings]) => bindings?.includes(key));
    if (matches) return matches[0] as keyof NonNullable<UIConfig['keymap']>;
    if (key === 'ctrl+t' && !keymap?.transcript) return 'transcript';
    if (key === 'ctrl+o' && !keymap?.copy) return 'copy';
    return null;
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
      this.dispatch({ type: 'showFollowupQueue' });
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

  /** Wait for an editor or clipboard action and the resulting paint. */
  async waitForModalSurface(): Promise<void> {
    await Promise.all([this.modalTransition, this.clipboardQueue]);
    this.scheduler.flush();
    await this.surface?.whenIdle();
  }

  private openTranscriptPager(): void {
    this.transcriptPager.reset();
    this.showingTranscript = true;
    this.scheduler.request('immediate');
  }

  private closeTranscriptPager(): void {
    this.showingTranscript = false;
    clearImmediate(this.pendingHistoryPage);
    this.pendingHistoryPage = undefined;
  }

  private loadEarlierTranscript(): void {
    if (this.pendingHistoryPage || !this.transcriptPager.nearStart) return;
    const page = this.readEarlierPage(this.earlierCursor);
    if (!page) return;
    this.transcriptPager.keepEarlierAnchor();
    this.earlierRecords = [...page.records, ...this.earlierRecords];
    this.earlierCursor = page.before;
  }

  private readEarlierPage(cursor: number) {
    if (!this.historySource || cursor <= 0) return;
    const page = this.historySource.readBefore(cursor);
    if (page.before >= cursor) return;
    const records = page.entries.map(entry => ({ ...entry, finalized: true, revision: 1 }));
    return { records, before: page.before };
  }

  private loadTranscriptBeginning(): void {
    this.transcriptPager.first();
    if (!this.earlierCursor || this.pendingHistoryPage) return;
    let before = this.earlierCursor;
    const pages: TuiTranscriptRecord[][] = [];
    const advance = () => {
      this.pendingHistoryPage = undefined;
      const page = this.readEarlierPage(before);
      if (page) {
        pages.push(page.records);
        before = page.before;
        if (before > 0) {
          // Let input, resize and rendering run between history batches.
          this.pendingHistoryPage = setImmediate(advance);
          return;
        }
      }
      this.earlierRecords = pages.reverse().flat().concat(this.earlierRecords);
      this.earlierCursor = before;
      this.transcriptPager.first();
      this.scheduler.request('immediate');
    };
    this.pendingHistoryPage = setImmediate(advance);
  }

  private applyTranscriptInput(event: TuiInputEvent): void {
    if (event.type === 'wheel') {
      if (event.direction === -1) this.loadEarlierTranscript();
      this.transcriptPager.scroll(3 * event.direction);
    } else if (event.type === 'text') {
      switch (event.value) {
        case 'q':
          this.closeTranscriptPager();
          break;
        case 'j':
        case 'k':
          if (event.value === 'k') this.loadEarlierTranscript();
          this.transcriptPager.scroll(event.value === 'j' ? 1 : -1);
          break;
        case ' ':
          this.transcriptPager.page(1, 0);
          break;
        default:
          return;
      }
    } else if (event.type === 'key') {
      if (this.configuredActionForKey(event.key) === 'transcript') {
        this.closeTranscriptPager();
      } else {
        switch (event.key) {
          case 'ctrl+c':
            this.closeTranscriptPager();
            break;
          case 'home':
            this.loadTranscriptBeginning();
            break;
          case 'end':
            this.transcriptPager.last();
            break;
          case 'pageup':
          case 'pagedown':
          case 'ctrl+b':
          case 'ctrl+f':
            if (event.key === 'pageup' || event.key === 'ctrl+b') this.loadEarlierTranscript();
            this.transcriptPager.page(event.key === 'pageup' || event.key === 'ctrl+b' ? -1 : 1, 0);
            break;
          case 'ctrl+u':
          case 'ctrl+d':
            if (event.key === 'ctrl+u') this.loadEarlierTranscript();
            this.transcriptPager.halfPage(event.key === 'ctrl+u' ? -1 : 1);
            break;
          case 'up':
          case 'down':
            if (event.key === 'up') this.loadEarlierTranscript();
            this.transcriptPager.scroll(event.key === 'up' ? -1 : 1);
            break;
          default:
            return;
        }
      }
    } else {
      return;
    }
    this.scheduler.request('immediate');
  }

  private copyLastResponse(): void {
    const markdown =
      latestCompletedReply(this.state.transcript, this.restoredCompletionOrder) ??
      this.historySource?.latestCompletedReply;
    if (markdown === undefined) {
      this.events.append({ role: 'error', content: 'No agent response to copy' });
      return;
    }
    const generation = this.state.transcriptGeneration;
    this.clipboardQueue = this.clipboardQueue.then(async () => {
      if (this.stopped || generation !== this.state.transcriptGeneration) return;
      let failure: string | undefined;
      try {
        if (!this.options.copyToClipboard) throw new Error('clipboard is unavailable');
        await this.options.copyToClipboard(markdown);
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error);
      }
      if (this.stopped || generation !== this.state.transcriptGeneration) return;
      this.events.append(
        failure === undefined
          ? { role: 'status', content: 'Copied last message to clipboard' }
          : { role: 'error', content: `Copy failed: ${failure}` }
      );
    });
  }
}

function latestCompletedReply(
  records: readonly TuiTranscriptRecord[],
  afterOrder: number
): string | undefined {
  let latest: TuiTranscriptRecord | undefined;
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index];
    if (
      !record.finalized ||
      (record.completedOrder ?? 0) <= afterOrder ||
      record.role !== 'assistant' ||
      record.title === 'reasoning' ||
      record.title?.toLowerCase() === 'tool' ||
      record.errorLayer ||
      record.budgetStop ||
      record.toolActivity ||
      record.command ||
      (latest && (record.completedOrder ?? 0) <= (latest.completedOrder ?? 0)) ||
      !record.content.trim()
    )
      continue;
    latest = record;
  }
  return latest?.content;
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

function editPromptText(prompt: TuiPromptState, key: TuiKey): TuiPromptState | undefined {
  const { value, cursor } = prompt;
  switch (key) {
    case 'newline':
      return insertAtCursor(value, cursor, '\n');
    case 'backspace':
      return deleteBeforeCursor(value, cursor);
    case 'delete':
      return deleteAfterCursor(value, cursor);
    case 'left':
      return { value, cursor: previousBoundary(value, cursor) };
    case 'right':
      return { value, cursor: nextBoundary(value, cursor) };
    case 'ctrl+u':
      return { value: '', cursor: 0 };
    case 'ctrl+w':
      return deleteWordBeforeCursor(value, cursor);
    case 'home':
    case 'end': {
      const { line } = lineColOfCursor(value, cursor);
      const column = key === 'home' ? 0 : value.split('\n')[line].length;
      return { value, cursor: cursorOfLineCol(value, line, column) };
    }
  }
}

function pickerMovement(event: TuiInputEvent, pageSize: number): number {
  if (event.type === 'wheel') return event.direction * 3;
  if (event.type !== 'key') return 0;
  switch (event.key) {
    case 'up':
      return -1;
    case 'down':
    case 'tab':
      return 1;
    case 'pageup':
      return -pageSize;
    case 'pagedown':
      return pageSize;
    default:
      return 0;
  }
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
