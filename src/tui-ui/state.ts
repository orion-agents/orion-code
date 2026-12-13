import type {
  EditPreviewRequest,
  FollowupQueueItem,
  FollowupQueueSnapshot,
  ModelPickerRequest,
  RuntimeSubtaskEvent,
  RuntimeSessionRestoredEvent,
  RuntimeToolFinishedEvent,
  RuntimeToolStartedEvent,
  SessionPickerRequest,
  ToolPermissionRequest,
  TranscriptAppendEntry,
  TranscriptEntry,
  UiEventSink,
} from '../runtime/ui-events';
import type { GoalRuntimeEvent, RuntimeGoalSnapshot } from '../runtime/goals/types';
import { formatGoalRuntimeEvent } from '../runtime/goals/presentation';
import type { ResearchLifecycleEvent } from '../runtime/subagents/research-renderer';
import {
  appendResearchEventHistory,
  createPermissionDecisionPickerState,
  createPromptState,
  createSessionRestoredView,
  createStatusSnapshot,
  formatResearchLifecycleEvent,
  projectResearchLifecycleEvent,
  subtaskEventToTimelineEntry,
  type PromptState,
  type ResearchStatusProjection,
  type StatusSnapshot,
  type SubtaskTimelineEntry,
} from '../runtime/ui-view-model';
import type { TuiPickerItem } from './pickers';
import type { AgentModeSnapshot } from '../framework/agent-mode';
import {
  openSessionPicker,
  searchSessionPicker,
  type SessionPickerOverlay,
} from './session-picker';
import type { SessionPickerPreviewMessage } from './session-picker-preview';

/** Maximum subtask timeline entries (bounded for long-session safety). */
const MAX_SUBTASK_TIMELINE = 100;
const MAX_RUNTIME_TOOL_EVENTS = 1024;

export type TuiPromptState = Pick<PromptState, 'value' | 'cursor'>;

export interface TuiTranscriptRecord extends TranscriptEntry {
  finalized: boolean;
  revision: number;
  completedOrder?: number;
}

interface TranscriptOverlay {
  base: TuiTranscriptRecord[];
  patches: ReadonlyMap<number, TuiTranscriptRecord>;
}

/**
 * Streaming updates normally touch the last live transcript record. A regular
 * `Array#map` clones every retained, already-finalized entry for each token.
 * Keep an immutable, array-compatible overlay instead: unchanged records stay
 * in the shared base and only the handful of live indexes are copied.
 *
 * The proxy target is still an Array, so existing read-only consumers (`slice`,
 * `map`, iteration, Jest assertions) keep the public contract. Structural
 * operations materialize a flat array at their existing lifecycle boundaries.
 */
const transcriptOverlays = new WeakMap<TuiTranscriptRecord[], TranscriptOverlay>();

function arrayIndex(property: string | symbol): number | null {
  if (typeof property !== 'string' || !/^(?:0|[1-9]\d*)$/u.test(property)) return null;
  const index = Number(property);
  return Number.isSafeInteger(index) ? index : null;
}

function overlayTranscriptRecord(
  transcript: TuiTranscriptRecord[],
  index: number,
  record: TuiTranscriptRecord
): TuiTranscriptRecord[] {
  const existing = transcriptOverlays.get(transcript);
  const base = existing?.base ?? transcript;
  const patches = new Map(existing?.patches ?? []);
  patches.set(index, record);

  const target = new Array<TuiTranscriptRecord>(base.length);
  const proxy = new Proxy(target, {
    get(array, property, receiver) {
      const candidateIndex = arrayIndex(property);
      if (candidateIndex !== null && candidateIndex < base.length) {
        return patches.get(candidateIndex) ?? base[candidateIndex];
      }
      return Reflect.get(array, property, receiver);
    },
    has(array, property) {
      const candidateIndex = arrayIndex(property);
      return candidateIndex !== null && candidateIndex < base.length
        ? true
        : Reflect.has(array, property);
    },
    ownKeys() {
      return [...base.keys()].map(String).concat('length');
    },
    getOwnPropertyDescriptor(array, property) {
      const candidateIndex = arrayIndex(property);
      if (candidateIndex !== null && candidateIndex < base.length) {
        return {
          configurable: true,
          enumerable: true,
          writable: false,
          value: patches.get(candidateIndex) ?? base[candidateIndex],
        };
      }
      return Reflect.getOwnPropertyDescriptor(array, property);
    },
  });
  transcriptOverlays.set(proxy, { base, patches });
  return proxy;
}

function materializeTranscript(transcript: TuiTranscriptRecord[]): TuiTranscriptRecord[] {
  const overlay = transcriptOverlays.get(transcript);
  const records = (overlay?.base ?? transcript).slice();
  for (const [index, record] of overlay?.patches ?? []) records[index] = record;
  return records;
}

function findTranscriptRecordIndex(state: TuiUiState, id: string): number {
  // Look in the active tail first so streaming updates do not scan history.
  for (let index = state.transcript.length - 1; index >= state.completedTranscriptCount; index--) {
    if (state.transcript[index]?.id === id) return index;
  }
  for (let index = state.completedTranscriptCount - 1; index >= 0; index--) {
    if (state.transcript[index]?.id === id) return index;
  }
  return -1;
}

/** Structured status state (replaces renderer-local string concatenation). */
export interface TuiStatusState {
  phase: 'ready' | 'running' | 'error' | 'interrupted';
  snapshot: StatusSnapshot | null;
  message?: string;
  activeTools: number;
  activeSubtasks: number;
}

export type TuiRuntimeToolEvent =
  | ({ type: 'started' } & RuntimeToolStartedEvent)
  | ({ type: 'finished' } & RuntimeToolFinishedEvent);

export interface FollowupQueueOverlay {
  type: 'queue';
  selectedIndex: number;
  editor?: { itemId: string; revision: number; draft: TuiPromptState };
  notice?: string;
}

export type TuiOverlayState =
  | SessionPickerOverlay
  | FollowupQueueOverlay
  | { type: 'model'; request: ModelPickerRequest; selectedIndex: number }
  | { type: 'edit'; request: EditPreviewRequest; selectedIndex: number }
  | {
      type: 'permission';
      request: ToolPermissionRequest;
      selectedIndex: number;
      resumeOverlay?: FollowupQueueOverlay | SessionPickerOverlay;
    }
  | { type: 'commands'; query: string; items: TuiPickerItem[]; selectedIndex: number }
  | { type: 'files'; base: string; query: string; items: TuiPickerItem[]; selectedIndex: number }
  | { type: 'shortcuts' }
  | null;

export interface TuiUiState {
  transcript: TuiTranscriptRecord[];
  runtimeToolEvents: TuiRuntimeToolEvent[];
  /** R8: typed subagent timeline, keyed by taskId (last write wins). */
  subtaskTimeline: SubtaskTimelineEntry[];
  /** Ordered, bounded lifecycle audit consumed from the shared runtime protocol. */
  researchEvents: ResearchLifecycleEvent[];
  /** Renderer-neutral projection of the latest research packet. */
  research: ResearchStatusProjection | null;
  /** The finalized prefix; records after this index can still change or finish out of order. */
  completedTranscriptCount: number;
  latestCompletionOrder: number;
  transcriptGeneration: number;
  prompt: TuiPromptState;
  statusMessage: string;
  /** Structured status (v0.2.21 slice 5). */
  statusState: TuiStatusState;
  processing: boolean;
  overlay: TuiOverlayState;
  /** Current base mode plus a mode staged for the next logical request. */
  agentMode: AgentModeSnapshot;
  /** v0.2.23: Tool output view mode for adaptive collapse. */
  toolOutputViewMode: 'adaptive' | 'collapsed' | 'full';
  /** Shared runtime Goal projection. Null when the session has no goal. */
  goal: RuntimeGoalSnapshot | null;
  effort: import('../runtime/ui-events').RuntimeEffortEvent | null;
  followupQueue: FollowupQueueSnapshot;
}

export type TuiUiAction =
  | { type: 'appendTranscript'; entry: TranscriptAppendEntry & { id: string } }
  | { type: 'updateTranscript'; id: string; patch: Partial<Omit<TranscriptEntry, 'id'>> }
  | { type: 'finalizeTranscript'; id: string; patch?: Partial<Omit<TranscriptEntry, 'id'>> }
  | { type: 'removeTranscript'; id: string }
  | { type: 'replaceTranscript'; entries: TranscriptEntry[] }
  | { type: 'startSession'; sessionId: string; model?: string }
  | { type: 'clearTranscript' }
  | { type: 'setPrompt'; value: string; cursor?: number }
  | { type: 'setStatus'; message: string }
  | {
      type: 'setStatusSnapshot';
      snapshot: StatusSnapshot;
      phase?: TuiStatusState['phase'];
      message?: string;
    }
  | { type: 'setProcessing'; processing: boolean }
  | { type: 'showSessionPicker'; request: SessionPickerRequest }
  | {
      type: 'setSessionPreview';
      sessionId: string;
      messages: readonly SessionPickerPreviewMessage[];
    }
  | { type: 'setModalPrompt'; prompt: TuiPromptState }
  | { type: 'showFollowupQueue'; selectedIndex?: number }
  | { type: 'beginFollowupEdit' }
  | { type: 'endFollowupEdit' }
  | { type: 'setFollowupNotice'; message: string }
  | { type: 'showModelPicker'; request: ModelPickerRequest }
  | { type: 'showEditPreview'; request: EditPreviewRequest }
  | { type: 'showPermissionRequest'; request: ToolPermissionRequest }
  | { type: 'toolStarted'; event: RuntimeToolStartedEvent }
  | { type: 'toolFinished'; event: RuntimeToolFinishedEvent }
  | { type: 'subtaskEvent'; event: RuntimeSubtaskEvent }
  | { type: 'researchEvent'; event: ResearchLifecycleEvent }
  | { type: 'goalEvent'; event: GoalRuntimeEvent }
  | { type: 'effortEvent'; event: import('../runtime/ui-events').RuntimeEffortEvent }
  | { type: 'followupQueueChanged'; snapshot: FollowupQueueSnapshot }
  | { type: 'showCommandPalette'; query: string; items: TuiPickerItem[] }
  | { type: 'showFilePicker'; base: string; query: string; items: TuiPickerItem[] }
  | { type: 'showShortcuts' }
  | { type: 'moveOverlaySelection'; delta: number }
  | { type: 'closeOverlay' }
  | { type: 'agentModeChanged'; snapshot: AgentModeSnapshot }
  | { type: 'setToolOutputViewMode'; mode: 'adaptive' | 'collapsed' | 'full' };

export const initialTuiUiState: TuiUiState = {
  transcript: [],
  runtimeToolEvents: [],
  subtaskTimeline: [],
  researchEvents: [],
  research: null,
  effort: null,
  followupQueue: { items: [], limit: 16 },
  completedTranscriptCount: 0,
  latestCompletionOrder: 0,
  transcriptGeneration: 0,
  prompt: { value: '', cursor: 0 },
  statusMessage: '',
  statusState: {
    phase: 'ready',
    snapshot: null,
    activeTools: 0,
    activeSubtasks: 0,
  },
  processing: false,
  overlay: null,
  agentMode: { baseMode: 'interactive', pendingBaseMode: null },
  // v0.2.23
  toolOutputViewMode: 'adaptive',
  goal: null,
};

export function tuiUiReducer(state: TuiUiState, action: TuiUiAction): TuiUiState {
  switch (action.type) {
    case 'appendTranscript': {
      const { live: _live, ...entry } = action.entry;
      void _live;
      const transcript = materializeTranscript(state.transcript);
      const finalized = !isLiveTranscriptAppend(action.entry);
      const latestCompletionOrder = state.latestCompletionOrder + Number(finalized);
      transcript.push({
        ...entry,
        finalized,
        revision: 1,
        ...(finalized ? { completedOrder: latestCompletionOrder } : {}),
      });
      return advanceCompletedTranscriptPrefix({ ...state, transcript, latestCompletionOrder });
    }

    case 'updateTranscript': {
      const index = findTranscriptRecordIndex(state, action.id);
      if (index < 0) return state;
      const entry = state.transcript[index];
      return {
        ...state,
        transcript: overlayTranscriptRecord(state.transcript, index, {
          ...entry,
          ...action.patch,
          revision: entry.revision + 1,
        }),
      };
    }

    case 'finalizeTranscript': {
      const index = findTranscriptRecordIndex(state, action.id);
      if (index < 0) return state;
      const entry = state.transcript[index];
      const completedOrder = entry.completedOrder ?? state.latestCompletionOrder + 1;
      return advanceCompletedTranscriptPrefix({
        ...state,
        latestCompletionOrder: Math.max(completedOrder, state.latestCompletionOrder),
        transcript: overlayTranscriptRecord(state.transcript, index, {
          ...entry,
          ...action.patch,
          finalized: true,
          completedOrder,
          revision: entry.revision + 1,
        }),
      });
    }

    case 'removeTranscript':
      return recomputeCompletedTranscriptPrefix({
        ...state,
        transcript: materializeTranscript(state.transcript).filter(entry => entry.id !== action.id),
      });

    case 'replaceTranscript': {
      // Restore the target session's finalized history and tool activity together.
      return updateStatusCounts({
        ...state,
        transcript: action.entries.map((entry, index) => ({
          ...entry,
          finalized: true,
          revision: 1,
          completedOrder: index + 1,
        })),
        completedTranscriptCount: action.entries.length,
        latestCompletionOrder: action.entries.length,
        transcriptGeneration: state.transcriptGeneration + 1,
        runtimeToolEvents: [],
      });
    }

    case 'startSession':
      return {
        ...state,
        overlay: null,
        goal: null,
        research: null,
        researchEvents: [],
        subtaskTimeline: [],
        statusMessage: '',
        statusState: {
          ...initialTuiUiState.statusState,
          snapshot: createStatusSnapshot({
            renderer: 'tui',
            model: action.model,
            sessionId: action.sessionId,
          }),
        },
      };

    case 'clearTranscript':
      return {
        ...state,
        transcript: [],
        completedTranscriptCount: 0,
        latestCompletionOrder: 0,
        transcriptGeneration: state.transcriptGeneration + 1,
      };

    case 'setPrompt': {
      const prompt = createPromptState({
        value: action.value,
        cursor: action.cursor ?? action.value.length,
      });
      return {
        ...state,
        prompt: {
          value: prompt.value,
          cursor: prompt.cursor,
        },
      };
    }

    case 'setStatus':
      return {
        ...state,
        statusMessage: action.message,
        statusState: { ...state.statusState, message: action.message },
      };

    case 'goalEvent': {
      const event = action.event;
      const statusMessage = formatGoalRuntimeEvent(event);
      if (event.type === 'goal_cleared') return { ...state, goal: null, statusMessage };
      if (
        event.type === 'goal_updated' ||
        event.type === 'goal_restored' ||
        event.type === 'goal_completed'
      ) {
        return {
          ...state,
          goal: event.goal,
          statusMessage,
        };
      }
      if (event.type === 'goal_plan_updated' && state.goal?.goalId === event.goalId) {
        return {
          ...state,
          goal: {
            ...state.goal,
            planRevision: event.planRevision,
            planPhase: event.phase,
            nextAction: event.nextAction,
          },
          statusMessage,
        };
      }
      return { ...state, statusMessage };
    }

    case 'setStatusSnapshot': {
      const activeTools = countActiveTools(state.runtimeToolEvents);
      const activeSubtasks = countActiveSubtasks(state.subtaskTimeline);
      return {
        ...state,
        statusState: {
          phase: action.phase ?? state.statusState.phase,
          snapshot: action.snapshot,
          message: action.message ?? state.statusState.message,
          activeTools,
          activeSubtasks,
        },
      };
    }

    case 'setProcessing':
      return {
        ...state,
        processing: action.processing,
        statusState: {
          ...state.statusState,
          phase: action.processing ? 'running' : 'ready',
        },
      };

    case 'showSessionPicker':
      return state.overlay?.type === 'permission'
        ? state
        : { ...state, overlay: openSessionPicker(action.request) };

    case 'setSessionPreview': {
      const overlay = state.overlay;
      if (
        overlay?.type !== 'sessions' ||
        overlay.matches[overlay.selectedIndex]?.id !== action.sessionId
      ) {
        return state;
      }
      return { ...state, overlay: { ...overlay, preview: action.messages } };
    }

    case 'setModalPrompt': {
      const overlay = state.overlay;
      if (overlay?.type === 'sessions') {
        return { ...state, overlay: searchSessionPicker(overlay, action.prompt) };
      }
      if (overlay?.type === 'queue' && overlay.editor) {
        return {
          ...state,
          overlay: { ...overlay, editor: { ...overlay.editor, draft: action.prompt } },
        };
      }
      return state;
    }

    case 'showFollowupQueue':
      return {
        ...state,
        overlay: { type: 'queue', selectedIndex: action.selectedIndex ?? 0 },
      };

    case 'beginFollowupEdit': {
      const overlay = state.overlay;
      if (overlay?.type !== 'queue') return state;
      const item = state.followupQueue.items[overlay.selectedIndex];
      if (!item) return state;
      return {
        ...state,
        overlay: {
          ...overlay,
          notice: undefined,
          editor: {
            itemId: item.id,
            revision: item.revision,
            draft: { value: item.text, cursor: item.text.length },
          },
        },
      };
    }

    case 'endFollowupEdit':
      return state.overlay?.type === 'queue'
        ? { ...state, overlay: { ...state.overlay, editor: undefined, notice: undefined } }
        : state;

    case 'setFollowupNotice':
      return state.overlay?.type === 'queue'
        ? { ...state, overlay: { ...state.overlay, notice: action.message } }
        : state;

    case 'showModelPicker':
      return {
        ...state,
        overlay: { type: 'model', request: action.request, selectedIndex: 0 },
      };

    case 'showEditPreview':
      return {
        ...state,
        overlay: { type: 'edit', request: action.request, selectedIndex: 0 },
      };

    case 'showPermissionRequest':
      return {
        ...state,
        overlay: {
          type: 'permission',
          request: action.request,
          selectedIndex: 0,
          resumeOverlay:
            state.overlay?.type === 'permission'
              ? state.overlay.resumeOverlay
              : state.overlay?.type === 'queue' ||
                  (state.overlay?.type === 'sessions' && state.overlay.request.readOnly)
                ? state.overlay
                : undefined,
        },
      };

    case 'agentModeChanged':
      return { ...state, agentMode: action.snapshot };

    case 'toolStarted': {
      const next = appendRuntimeToolEvent(state, { type: 'started', ...action.event });
      return updateStatusCounts(next);
    }

    case 'toolFinished':
      return updateStatusCounts(
        appendRuntimeToolEvent(state, { type: 'finished', ...action.event })
      );

    case 'subtaskEvent': {
      // R8: update the typed timeline, keyed by taskId (last write wins so
      // state advances queued -> running -> terminal without duplicates).
      const entry = subtaskEventToTimelineEntry(action.event);
      const existing = state.subtaskTimeline.filter(e => e.taskId !== entry.taskId);
      let timeline = [...existing, entry];
      // Cap to prevent unbounded growth in long sessions.
      if (timeline.length > MAX_SUBTASK_TIMELINE) {
        timeline = timeline.slice(timeline.length - MAX_SUBTASK_TIMELINE);
      }
      const next = { ...state, subtaskTimeline: timeline };
      return updateStatusCounts(next);
    }

    case 'researchEvent': {
      const statusMessage = formatResearchLifecycleEvent(action.event, 'tui');
      return {
        ...state,
        researchEvents: appendResearchEventHistory(state.researchEvents, action.event),
        research: projectResearchLifecycleEvent(state.research, action.event),
        statusMessage,
        statusState: { ...state.statusState, message: statusMessage },
      };
    }

    case 'effortEvent': {
      const effective =
        'effective' in action.event
          ? (action.event.effective ?? 'provider-default')
          : 'unavailable';
      const statusMessage = `effort ${action.event.requested} → ${effective}`;
      return {
        ...state,
        effort: action.event,
        statusMessage,
        statusState: { ...state.statusState, message: statusMessage },
      };
    }

    case 'followupQueueChanged': {
      const overlay = state.overlay;
      const queue = overlay?.type === 'permission' ? overlay.resumeOverlay : overlay;
      if (queue?.type !== 'queue') return { ...state, followupQueue: action.snapshot };
      const next = retainQueueSelection(queue, state.followupQueue.items, action.snapshot.items);
      return {
        ...state,
        followupQueue: action.snapshot,
        overlay: overlay?.type === 'permission' ? { ...overlay, resumeOverlay: next } : next,
      };
    }

    case 'showCommandPalette': {
      const previous = state.overlay;
      const previousValue =
        previous?.type === 'commands' && previous.query === action.query
          ? previous.items[previous.selectedIndex]?.value
          : undefined;
      return {
        ...state,
        overlay: {
          type: 'commands',
          query: action.query,
          items: action.items,
          selectedIndex: Math.max(
            0,
            action.items.findIndex(item => item.value === previousValue)
          ),
        },
      };
    }

    case 'showFilePicker':
      return {
        ...state,
        overlay: {
          type: 'files',
          base: action.base,
          query: action.query,
          items: action.items,
          selectedIndex: clampNumber(
            state.overlay?.type === 'files' ? state.overlay.selectedIndex : 0,
            0,
            Math.max(0, action.items.length - 1)
          ),
        },
      };

    case 'showShortcuts':
      return { ...state, overlay: { type: 'shortcuts' } };

    case 'moveOverlaySelection': {
      const overlay = state.overlay;
      if (!overlay || overlay.type === 'shortcuts') return state;
      const lastIndex = Math.max(
        0,
        overlayItemCount(overlay, state.followupQueue.items.length) - 1
      );
      const selectedIndex = clampNumber(overlay.selectedIndex + action.delta, 0, lastIndex);
      if (selectedIndex === overlay.selectedIndex) return state;
      return {
        ...state,
        overlay:
          overlay.type === 'sessions'
            ? { ...overlay, selectedIndex, preview: undefined }
            : overlay.type === 'queue'
              ? { ...overlay, selectedIndex, notice: undefined }
              : { ...overlay, selectedIndex },
      };
    }

    case 'closeOverlay':
      return {
        ...state,
        overlay:
          state.overlay?.type === 'permission' ? (state.overlay.resumeOverlay ?? null) : null,
      };

    case 'setToolOutputViewMode':
      return { ...state, toolOutputViewMode: action.mode };
  }
}

export function createTuiUiEventSink(
  dispatch: (action: TuiUiAction) => void,
  options: { idFactory?: () => string } = {}
): UiEventSink {
  let nextId = 1;
  const idFactory = options.idFactory ?? (() => `tui-${nextId++}`);

  return {
    append: entry => {
      const id = idFactory();
      dispatch({ type: 'appendTranscript', entry: { id, ...entry } });
      return id;
    },
    update: (id, patch) => dispatch({ type: 'updateTranscript', id, patch }),
    finalize: (id, patch) => dispatch({ type: 'finalizeTranscript', id, patch }),
    remove: id => dispatch({ type: 'removeTranscript', id }),
    replaceTranscript: entries => dispatch({ type: 'replaceTranscript', entries }),
    clearTranscript: () => dispatch({ type: 'clearTranscript' }),
    setStatus: message => dispatch({ type: 'setStatus', message }),
    showSessionPicker: request => dispatch({ type: 'showSessionPicker', request }),
    showModelPicker: request => dispatch({ type: 'showModelPicker', request }),
    showEditPreview: request => dispatch({ type: 'showEditPreview', request }),
    showPermissionRequest: request => dispatch({ type: 'showPermissionRequest', request }),
    toolStarted: event => dispatch({ type: 'toolStarted', event }),
    toolFinished: event => dispatch({ type: 'toolFinished', event }),
    sessionRestored: (event: RuntimeSessionRestoredEvent) => {
      const view = createSessionRestoredView(event);
      if (event.reason === 'new') {
        dispatch({ type: 'startSession', sessionId: event.sessionId, model: event.model });
        dispatch({
          type: 'appendTranscript',
          entry: { id: idFactory(), role: 'status', title: 'new', content: view.headline },
        });
        return;
      }
      const lines = [view.headline];
      if (view.summary) lines.push(`Summary: ${view.summary}`);
      if (view.summaryGeneratedAt) {
        lines.push(
          `Generated: ${new Date(view.summaryGeneratedAt).toLocaleString()} (${view.checkpointId ? 'compact checkpoint' : 'generated on resume'})`
        );
      }
      if (typeof view.summaryCoveredMessages === 'number') {
        lines.push(`Covers: ${view.summaryCoveredMessages} source messages`);
      }
      for (const warning of view.warnings ?? []) lines.push(`⚠ ${warning}`);
      lines.push(
        `✔ Restored ${event.restoredMessages} model-context messages / ${event.transcriptMessages ?? event.messageCount ?? event.restoredMessages} transcript messages`
      );
      if (event.transcriptTruncated) {
        lines.push(
          typeof event.visibleTranscriptMessages === 'number' && event.visibleTranscriptMessages > 0
            ? `Display: showing recent ${event.visibleTranscriptMessages}; older transcript remains durable`
            : 'Display: transcript omitted from this view; history remains durable'
        );
      }
      const id = idFactory();
      dispatch({
        type: 'appendTranscript',
        entry: {
          id,
          role: 'status',
          title: 'resume',
          content: lines.join('\n'),
        },
      });
    },
    subtaskEvent: event => dispatch({ type: 'subtaskEvent', event }),
    researchEvent: event => dispatch({ type: 'researchEvent', event }),
    goalEvent: event => dispatch({ type: 'goalEvent', event }),
    effortEvent: event => dispatch({ type: 'effortEvent', event }),
    followupQueueChanged: snapshot => dispatch({ type: 'followupQueueChanged', snapshot }),
    setProcessing: processing => dispatch({ type: 'setProcessing', processing }),
    agentModeChanged: snapshot => dispatch({ type: 'agentModeChanged', snapshot }),
    clearView: () => dispatch({ type: 'clearTranscript' }),
  };
}

function appendRuntimeToolEvent(state: TuiUiState, event: TuiRuntimeToolEvent): TuiUiState {
  // Keyed by (callId, type) so a re-emitted event (e.g. a status update that
  // re-fires `started`) replaces its prior copy instead of appending a
  // duplicate, while the distinct started/finished lifecycle events for the
  // same callId are both retained. Active-tool counting (countActiveTools)
  // already relies on the callId/type pairing, so this keeps the feed and the
  // count consistent.
  const key = `${event.callId}:${event.type}`;
  const withoutDuplicate = state.runtimeToolEvents.filter(e => `${e.callId}:${e.type}` !== key);
  const next = [...withoutDuplicate, event];
  return {
    ...state,
    runtimeToolEvents: next.slice(-MAX_RUNTIME_TOOL_EVENTS),
  };
}

/** Count tools with a 'started' event but no matching 'finished' event. */
function countActiveTools(events: TuiRuntimeToolEvent[]): number {
  const finished = new Set<string>();
  let active = 0;
  for (const ev of events) {
    if (ev.type === 'finished') {
      finished.add(ev.callId);
    }
  }
  for (const ev of events) {
    if (ev.type === 'started' && !finished.has(ev.callId)) {
      active += 1;
    }
  }
  return active;
}

/** Count subtasks in a non-terminal state (queued/running). */
function countActiveSubtasks(timeline: SubtaskTimelineEntry[]): number {
  return timeline.filter(e => e.state === 'queued' || e.state === 'running').length;
}

/** Recompute status counts after tool/subtask state changes. */
function updateStatusCounts(state: TuiUiState): TuiUiState {
  return {
    ...state,
    statusState: {
      ...state.statusState,
      activeTools: countActiveTools(state.runtimeToolEvents),
      activeSubtasks: countActiveSubtasks(state.subtaskTimeline),
    },
  };
}

function isLiveTranscriptAppend(entry: TranscriptAppendEntry): boolean {
  return entry.live ?? entry.role === 'tool';
}

function advanceCompletedTranscriptPrefix(state: TuiUiState): TuiUiState {
  let completedTranscriptCount = state.completedTranscriptCount;
  while (
    completedTranscriptCount < state.transcript.length &&
    state.transcript[completedTranscriptCount]?.finalized
  ) {
    completedTranscriptCount += 1;
  }
  return completedTranscriptCount === state.completedTranscriptCount
    ? state
    : { ...state, completedTranscriptCount };
}

function recomputeCompletedTranscriptPrefix(state: TuiUiState): TuiUiState {
  let completedTranscriptCount = 0;
  while (
    completedTranscriptCount < state.transcript.length &&
    state.transcript[completedTranscriptCount]?.finalized
  ) {
    completedTranscriptCount += 1;
  }
  return { ...state, completedTranscriptCount };
}

function retainQueueSelection(
  overlay: FollowupQueueOverlay,
  before: readonly FollowupQueueItem[],
  after: readonly FollowupQueueItem[]
): FollowupQueueOverlay {
  const focusedId = before[overlay.selectedIndex]?.id;
  const index = after.findIndex(item => item.id === focusedId);
  return {
    ...overlay,
    selectedIndex:
      index < 0 ? Math.max(0, Math.min(overlay.selectedIndex, after.length - 1)) : index,
  };
}

function overlayItemCount(
  overlay: Exclude<TuiOverlayState, null | { type: 'shortcuts' }>,
  queueLength: number
): number {
  switch (overlay.type) {
    case 'sessions':
      return overlay.matches.length;
    case 'queue':
      return queueLength;
    case 'model':
      return overlay.request.models.length;
    case 'edit':
      return overlay.request.candidates.length;
    case 'permission':
      return createPermissionDecisionPickerState(overlay.request).visibleItems.length;
    case 'commands':
    case 'files':
      return overlay.items.length;
  }
}

function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.floor(value)));
}
