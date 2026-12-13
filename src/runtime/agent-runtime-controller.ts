import { AsyncLocalStorage } from 'async_hooks';
import { findCommand, getVisibleCommands } from '../commands';
import { parseInput } from '../commands/parser';
import { buildLiveSessionPreview } from '../commands/session-command-handlers';
import { retiredCommandNotice } from '../commands/retired-commands';
import type {
  AgentMode,
  CommandContext,
  CommandResult,
  RegisteredSlashCommand,
} from '../commands/types';
import { isTargetCommand, parseTargetCommand } from '../commands/target-command';
import type { AppState } from '../framework/store';
import type {
  AgentRuntimeEventSink,
  AgentRuntimeInput,
  AgentRuntimeInputResult,
  AgentRuntimeInterruptResult,
  AgentRuntimeSubmitResult,
} from './agent-runtime-protocol';
import {
  createAgentRuntimeEventSinkFromUiEvents,
  createUiEventSinkFromAgentRuntimeEvents,
} from './agent-runtime-protocol';
import { permissionPendingStatus } from './agent-status';
import {
  PendingFollowupChangedError,
  type AgentRuntimeRunnerV1,
  type AgentRuntimeRunInputOptionsV1,
} from './agent-runtime-runner';
import type { ThreadTranscriptHistorySource } from './thread-session-index';
import type { ThreadSessionRuntimeActivationV1 } from './thread-session-view';
import type {
  OrionCodeUiRuntime,
  FollowupQueueItem,
  FollowupQueueSnapshot,
  ToolPermissionRequest,
  TranscriptAppendEntry,
  UiEventSink,
  UiRendererCapabilities,
} from './ui-events';
import { resolveUiRendererCapabilities } from './ui-events';
import type { CommandUiRenderer } from '../commands/types';
import { TurnController, type TurnControllerOptions } from './turn-controller';
import type { AgentTurnRequest, GoalRuntimeEvent } from './goals/types';
import type { GoalRuntimeControlResultV2, GoalRuntimeControlV2 } from './goal-runtime-coordinator';
import {
  AgentModeLifecycleController,
  nextAgentMode,
  type AgentModeSnapshot,
} from '../framework/agent-mode';
import { isSensitiveFieldName, redactTraceText } from '../services/redaction';
import { resumeSession, type SessionMeta } from '../services/session-storage';
import { sanitizeTerminalText } from '../tui-core/style';
import {
  FOLLOWUP_INPUT_BYTES,
  FOLLOWUP_QUEUE_LIMIT,
  type QueuedFollowupItem,
} from './followup-queue-store';
import { createRuntimeId } from './protocol/runtime-protocol-v1';

export type {
  AgentRuntimeInput,
  AgentRuntimeInputResult,
  AgentRuntimeInterruptResult,
  AgentRuntimeSubmitResult,
} from './agent-runtime-protocol';

export type AgentRuntimeRunner = AgentRuntimeRunnerV1;
export type RunInputOptions = AgentRuntimeRunInputOptionsV1;

type PendingFollowup = Pick<QueuedFollowupItem, 'id' | 'revision'>;

export interface AgentRuntimeToolPermissionRequest {
  name: string;
  args: Record<string, unknown>;
  reason?: string;
  abortSignal?: AbortSignal;
}

/** Secret-free immutable read model for reconnecting renderer surfaces. */
export interface AgentRuntimePendingPermissionSnapshot {
  readonly id: string;
  readonly name: string;
  readonly reason?: string;
  readonly args: Readonly<Record<string, unknown>>;
}

/** Item-local queue CAS failure used by Web and renderer adapters. */
export class FollowupQueueConflictError extends Error {
  readonly code = 'queue_item_conflict';

  constructor(message: string) {
    super(message);
    this.name = 'FollowupQueueConflictError';
  }
}

/** Exact agent-mode input used by renderers with a three-state selector. */
export interface AgentRuntimeSetAgentModeInput {
  readonly type: 'set_agent_mode';
  readonly mode: AgentMode;
  readonly source?: 'picker' | 'command' | 'programmatic';
}

export type AgentRuntimeControllerInput = AgentRuntimeInput | AgentRuntimeSetAgentModeInput;

export interface AgentRuntimeControllerOptions extends TurnControllerOptions {
  runtime: OrionCodeUiRuntime;
  events?: UiEventSink;
  eventSink?: AgentRuntimeEventSink;
  runner?: AgentRuntimeRunner;
  /** Renderer presentation capabilities passed into command execution. */
  uiCapabilities?: UiRendererCapabilities;
  /** Active renderer adapter identity for renderer-layer diagnostics. */
  uiRenderer?: CommandUiRenderer;
  /** Hand a resumed TUI its process-local durable history reader. */
  onRestoreTranscriptHistory?: (source: ThreadTranscriptHistorySource | undefined) => void;
  echoSubmittedInput?: boolean;
  runningStatus?: string | ((input: string) => string);
  readyStatus?: string | (() => string);
  useRuntimeToolPermissions?: boolean;
  restartingStatus?: string;
  revisionStatus?: string;
  commandWhileRunningStatus?: string;
  interruptedStatus?: string;
  exitPromptStatus?: string;
  beforeTurn?: (input: string) => void;
  afterTurnLoop?: () => void;
  onTurnError?: (error: unknown) => void;
  /** Optional lifecycle injection for deterministic runtime tests and embedders. */
  agentModeLifecycle?: AgentModeLifecycleController;
}

function submittedEntry(input: string): TranscriptAppendEntry {
  const parsed = parseInput(input.trim());
  return {
    role: parsed.isCommand ? 'command' : 'user',
    title: parsed.isCommand ? 'command' : 'you',
    content: input,
  };
}

function statusText(
  value: string | ((input: string) => string) | undefined,
  input: string
): string {
  if (!value) return '';
  return typeof value === 'function' ? value(input) : value;
}

function resumeSessionInput(sessionId: string, allProjects?: boolean): string {
  return `/resume ${sessionId}${allProjects ? ' --all' : ''}`;
}

/**
 * UI-independent turn runner for interactive Orion Code surfaces.
 *
 * Renderers own local editing, overlays, cursor, and transcript layout. This
 * controller owns the shared coding-agent semantics: one active turn at a time,
 * live revision, abort cleanup, processing state, and Ctrl+C double-exit
 * intent. If different UIs need different visual behavior, they should adapt
 * these results and events instead of reimplementing the turn lifecycle.
 */
export class AgentRuntimeController {
  private readonly turnController: TurnController;
  private readonly runner: AgentRuntimeRunner;
  private readonly eventSink: AgentRuntimeEventSink;
  private readonly agentModeLifecycle: AgentModeLifecycleController;
  private readonly pendingPermissions = new Map<
    string,
    {
      request: AgentRuntimeToolPermissionRequest;
      snapshot: AgentRuntimePendingPermissionSnapshot;
      finish: (approved: boolean) => void;
    }
  >();
  private activeRun: Promise<void> | null = null;
  private sessionChange?: string;
  private activeReview?: AbortController;
  private pendingAgentMode: AgentMode | null = null;
  private readonly goalControlRuns = new Set<Promise<void>>();
  private activeGoalRuntimeTransitions = 0;
  private goalRuntimeActive = false;
  private goalEventRevision = 0;
  private settingsBoundarySynchronizations = 0;
  private reportedInvalidConfigRevision?: string;
  private stopping = false;
  private nextPermissionRequestId = 1;
  private readonly queuedCommands: string[] = [];
  private followupQueue: QueuedFollowupItem[] = [];
  private followupSessionId?: string;
  private followupsPaused = false;
  private compacting = false;
  private nextFollowupId = 1;
  constructor(private readonly options: AgentRuntimeControllerOptions) {
    if (!options.events && !options.eventSink) {
      throw new Error('AgentRuntimeController requires either events or eventSink');
    }

    this.turnController = new TurnController(options);
    const downstream =
      options.eventSink ?? createAgentRuntimeEventSinkFromUiEvents(options.events as UiEventSink);
    this.eventSink = {
      emit: event => {
        if (event.type === 'goal_event') this.observeGoalRuntimeEvent(event.event);
        const result = downstream.emit(event);
        if (event.type === 'session_restored') {
          const warning = this.runner.compactRecoveryWarning?.(event.event.sessionId);
          if (warning) {
            this.emitAppend({ role: 'system', title: 'compact recovery', content: warning });
          }
          this.loadFollowupQueue(true);
        }
        return result;
      },
    };
    this.agentModeLifecycle =
      options.agentModeLifecycle ?? new AgentModeLifecycleController(options.runtime.store);
    this.agentModeLifecycle.subscribe(snapshot => {
      this.eventSink.emit({ type: 'agent_mode_changed', snapshot });
    });
    options.runtime.bindSettingsRuntimeIdleProbe?.(
      () =>
        (this.settingsBoundarySynchronizations > 0 || !this.turnController.hasActiveTurn()) &&
        this.activeGoalRuntimeTransitions === 0 &&
        !this.goalRuntimeActive
    );
    const events = createUiEventSinkFromAgentRuntimeEvents(this.eventSink);
    this.runner =
      options.runner ??
      options.runtime.createAgentRunner?.(events, {
        approvalHandler: request => this.requestToolPermission(request),
        // Every renderer restores history from a bounded, cursor-bound surface
        // projection. Replaying the complete durable Thread here couples Runtime
        // recovery to UI history size and makes /resume O(total Thread facts).
        replayHistoryOnRestore: false,
      }) ??
      createUnavailableRunner();
    this.loadFollowupQueue();
    this.emitAgentModeSnapshot();
  }

  hasActiveTurn(): boolean {
    return this.compacting || Boolean(this.activeReview) || this.turnController.hasActiveTurn();
  }

  getFollowupQueue(): readonly FollowupQueueItem[] {
    return Object.freeze(this.followupQueue.map(item => projectFollowupQueueItem(item)));
  }

  getAgentModeSnapshot(): AgentModeSnapshot {
    return this.agentModeSnapshot();
  }

  getFollowupQueueSnapshot(): FollowupQueueSnapshot {
    return Object.freeze({
      items: Object.freeze(this.followupQueue.map(item => projectFollowupQueueItem(item))),
      limit: FOLLOWUP_QUEUE_LIMIT,
    });
  }

  editFollowupQueueItem(
    itemId: string,
    expectedRevision: number,
    text: string
  ): AgentRuntimeInputResult {
    const next = text.trim();
    if (!next) return { type: 'empty' };
    const index = this.followupQueue.findIndex(item => item.id === itemId);
    if (index < 0 || this.followupQueue[index].revision !== expectedRevision) {
      throw new FollowupQueueConflictError('The queued message changed before it was edited.');
    }
    const current = this.followupQueue[index];
    const resolvedText = `${next}${current.contextSuffix}`;
    if (!this.checkFollowupSize(resolvedText)) return { type: 'command_ignored' };
    const items = [...this.followupQueue];
    items[index] = {
      ...current,
      text: next,
      resolvedText,
      revision: current.revision + 1,
    };
    this.saveFollowupQueue(items);
    return { type: 'followup_queue_changed' };
  }

  moveFollowupQueueItem(
    itemId: string,
    expectedRevision: number,
    targetIndex: number
  ): AgentRuntimeInputResult {
    const index = this.followupQueue.findIndex(item => item.id === itemId);
    if (
      index < 0 ||
      this.followupQueue[index].revision !== expectedRevision ||
      !Number.isSafeInteger(targetIndex)
    ) {
      throw new FollowupQueueConflictError('The queued message changed before it was moved.');
    }
    const bounded = Math.max(0, Math.min(this.followupQueue.length - 1, targetIndex));
    const items = [...this.followupQueue];
    const [item] = items.splice(index, 1);
    items.splice(bounded, 0, { ...item, revision: item.revision + 1 });
    this.saveFollowupQueue(items);
    return { type: 'followup_queue_changed' };
  }

  removeFollowupQueueItem(itemId: string, expectedRevision: number): AgentRuntimeInputResult {
    const index = this.followupQueue.findIndex(item => item.id === itemId);
    if (index < 0 || this.followupQueue[index].revision !== expectedRevision) {
      throw new FollowupQueueConflictError('The queued message changed before it was removed.');
    }
    this.saveFollowupQueue(this.followupQueue.filter(item => item.id !== itemId));
    return { type: 'followup_queue_changed' };
  }

  /**
   * Return a detached read model for browser refresh/reconnect recovery.
   * AbortSignal and resolver ownership remain private to the controller.
   */
  getPendingPermissions(): readonly AgentRuntimePendingPermissionSnapshot[] {
    return Object.freeze([...this.pendingPermissions.values()].map(entry => entry.snapshot));
  }

  /** Thin /goal control surface; GoalRuntimeCoordinatorV2 owns every mutation. */
  handleTargetInput(rawInput: string): {
    handled: boolean;
    statusText?: string;
    runtimeResult: AgentRuntimeSubmitResult;
  } {
    if (this.sessionChange) {
      return { handled: true, runtimeResult: this.rejectDuringSessionChange() };
    }
    const parsed = parseTargetCommand(rawInput);
    if (!parsed.ok) {
      this.emitAppend({
        role: 'error',
        title: 'goal',
        content: parsed.error,
        errorLayer: 'runtime',
      });
      this.emitStatus(parsed.error);
      return {
        handled: true,
        statusText: parsed.error,
        runtimeResult: { type: 'command_handled' },
      };
    }
    return {
      handled: true,
      runtimeResult: this.startGoalControl(parsed.input),
    };
  }

  /** Goal controls remain available while a turn is active only when they can stop or inspect it. */
  canInterceptTargetCommand(input: string, duringActiveTurn: boolean): boolean {
    if (!isTargetCommand(input)) return false;
    const parsed = parseTargetCommand(input);
    if (!parsed.ok || !duringActiveTurn) return true;
    return ['status', 'pause', 'clear'].includes(parsed.input.action);
  }

  /** v0.1.1: emit shutdown_requested event through the renderer protocol. */
  emitShutdownRequested(reason?: string): void {
    this.runner.interrupt?.(reason ?? 'shutdown requested');
    this.eventSink.emit({ type: 'shutdown_requested', reason });
  }

  setVerificationState(state: 'pending' | 'running' | 'passed' | 'failed' | 'gated'): void {
    this.turnController.setVerificationState(state);
  }

  getVerificationState(): 'pending' | 'running' | 'passed' | 'failed' | 'gated' | undefined {
    return this.turnController.getVerificationState();
  }

  clearExitIntent(): void {
    this.turnController.clearExitIntent();
  }

  handle(input: AgentRuntimeControllerInput): AgentRuntimeInputResult {
    switch (input.type) {
      case 'submit':
        return this.submitInput(input.text, false, input.whileProcessing);
      case 'queue_followup':
        return this.queueFollowup(input.text, input.resolvedText);
      case 'manage_followup_queue':
        return this.sessionChange
          ? this.rejectDuringSessionChange()
          : this.manageFollowupQueue(input.action, input.itemId);
      case 'select_session':
        return this.submitInput(resumeSessionInput(input.sessionId, input.allProjects), true);
      case 'permission_decision':
        return this.recordPermissionDecision(input.requestId, input.approved, input.scope);
      case 'interrupt':
        return this.interrupt();
      case 'clear_exit_intent':
        this.clearExitIntent();
        return { type: 'exit_intent_cleared' };
      case 'goal_control':
        return this.startGoalControl(input);
      case 'cycle_agent_mode':
        return this.sessionChange ? this.rejectDuringSessionChange() : this.cycleAgentMode();
      case 'set_agent_mode':
        return this.setAgentMode(input.mode);
    }
  }

  /** Set an exact mode immediately while idle, or at the next logical-request boundary. */
  setAgentMode(mode: AgentMode): AgentRuntimeInputResult {
    if (this.sessionChange) return this.rejectDuringSessionChange();
    const deferred = this.turnController.hasActiveTurn();
    if (!deferred) {
      this.pendingAgentMode = null;
      return {
        type: 'agent_mode_changed',
        snapshot: this.agentModeLifecycle.setMode(mode),
        appliesFrom: 'immediate',
      };
    }

    const baseMode = this.agentModeLifecycle.snapshot().baseMode;
    this.pendingAgentMode = mode === baseMode ? null : mode;
    const snapshot = this.agentModeSnapshot();
    this.emitAgentModeSnapshot(snapshot);
    return {
      type: 'agent_mode_changed',
      snapshot,
      appliesFrom: 'next-logical-request',
    };
  }

  private queueFollowup(input: string, resolvedInput?: string): AgentRuntimeSubmitResult {
    const text = input.trim();
    if (!text) return { type: 'empty' };
    if (!this.hasActiveTurn()) {
      this.emitStatus('Nothing is running; press Enter to submit this message now.');
      return { type: 'command_ignored' };
    }
    this.loadFollowupQueue();
    if (this.followupQueue.length >= FOLLOWUP_QUEUE_LIMIT) {
      this.emitStatus(`Follow-up queue is full (${FOLLOWUP_QUEUE_LIMIT}).`);
      return { type: 'followup_queue_full' };
    }
    const resolvedText = resolvedInput?.trim() || text;
    if (!this.checkFollowupSize(resolvedText)) return { type: 'followup_queue_rejected' };
    const contextSuffix = resolvedText.startsWith(text) ? resolvedText.slice(text.length) : '';
    const item: QueuedFollowupItem = {
      id: this.options.runtime.followupQueueStore
        ? createRuntimeId()
        : `followup-${this.nextFollowupId++}`,
      text,
      resolvedText,
      contextSuffix,
      queuedAt: Date.now(),
      revision: 1,
    };
    try {
      this.saveFollowupQueue([...this.followupQueue, item]);
    } catch (error) {
      this.reportFollowupFailure(error);
      return { type: 'followup_queue_rejected' };
    }
    this.emitStatus(`Queued follow-up ${this.followupQueue.length}/${FOLLOWUP_QUEUE_LIMIT}.`);
    return { type: 'followup_queued', itemId: item.id };
  }

  private checkFollowupSize(text: string): boolean {
    if (Buffer.byteLength(text, 'utf8') <= FOLLOWUP_INPUT_BYTES) return true;
    this.emitStatus('Follow-up input exceeds 256 KiB.');
    return false;
  }

  private loadFollowupQueue(force = false): void {
    const session = this.options.runtime.getSession();
    if (!force && session?.id === this.followupSessionId) return;
    const hadItems = this.followupQueue.length > 0;
    this.followupSessionId = session?.id;
    this.followupQueue = [];
    this.followupsPaused = false;
    const store = this.options.runtime.followupQueueStore;
    if (session && store) {
      try {
        const saved = store.load(session);
        this.followupQueue = saved;
        const admitted = this.runner.admittedFollowups?.(
          session.id,
          saved.map(item => item.id)
        );
        const remaining = admitted ? saved.filter(item => !admitted.has(item.id)) : saved;
        if (remaining.length !== saved.length) this.saveFollowupQueue(remaining);
        this.followupsPaused = remaining.length > 0;
        if (this.followupsPaused) {
          const message = `Recovered ${remaining.length} queued follow-up(s). Use /queue resume to run or /queue clear to remove.`;
          this.emitAppend({ role: 'system', title: 'follow-up recovery', content: message });
          this.emitStatus(message);
        }
      } catch (error) {
        this.reportFollowupFailure(error);
      }
    }
    if (hadItems || this.followupQueue.length > 0) this.emitFollowupQueue();
  }

  private saveFollowupQueue(next: QueuedFollowupItem[]): void {
    const store = this.options.runtime.followupQueueStore;
    if (store) {
      const session = this.options.runtime.getSession();
      if (!session || session.id !== this.followupSessionId) {
        throw new Error('The session changed before the follow-up queue was saved.');
      }
      store.replace(session, this.followupQueue, next);
    }
    this.followupQueue = next;
    if (next.length === 0) this.followupsPaused = false;
    this.emitFollowupQueue();
  }

  private reportFollowupFailure(error: unknown): void {
    this.followupsPaused = true;
    this.emitStatus(`Follow-up queue: ${error instanceof Error ? error.message : String(error)}`);
  }

  private nextPendingFollowup(): { request: AgentTurnRequest; item: PendingFollowup } | undefined {
    const sessionId = this.options.runtime.getSession()?.id;
    const item = this.followupQueue[0];
    if (this.followupsPaused || !item || sessionId !== this.followupSessionId) return;
    return {
      item,
      request: {
        inputKind: 'user',
        text: item.resolvedText,
        sessionId: sessionId ?? 'pending-session',
        persistAsUserMessage: true,
        echoToTranscript: false,
        alreadyEchoed: true,
        generation: 0,
      },
    };
  }

  private manageFollowupQueue(
    action: 'clear' | 'remove' | 'resume',
    itemId?: string
  ): AgentRuntimeInputResult {
    this.loadFollowupQueue();
    if (action === 'resume') {
      if (this.hasActiveTurn() || this.activeRun || this.goalRuntimeActive) {
        this.emitStatus('Wait for the current work to finish before resuming the follow-up queue.');
        return { type: 'command_ignored' };
      }
      this.followupsPaused = false;
      const pending = this.nextPendingFollowup();
      if (pending) return this.submitTurnRequest(pending.request, pending.item);
    } else if (this.followupQueue.length > 0) {
      try {
        this.saveFollowupQueue(
          action === 'clear' ? [] : this.followupQueue.filter(item => item.id !== itemId)
        );
      } catch (error) {
        this.reportFollowupFailure(error);
        return { type: 'command_ignored' };
      }
    }
    this.emitStatus(
      this.followupQueue.length > 0
        ? `${this.followupQueue.length} follow-up(s) queued.`
        : 'Follow-up queue is empty.'
    );
    return { type: 'followup_queue_changed' };
  }

  submit(input: string): AgentRuntimeSubmitResult {
    return this.submitInput(input);
  }

  private submitInput(
    input: string,
    selectingSession = false,
    whileProcessing = false
  ): AgentRuntimeSubmitResult {
    const submitted = input.trim();
    if (!submitted) return { type: 'empty' };

    const parsedInput = parseInput(submitted);
    const command = parsedInput.canonicalName ? findCommand(parsedInput.canonicalName) : undefined;
    if (command?.name === 'quit') {
      this.emitShutdownRequested('user request');
      return { type: 'exit_requested' };
    }

    if (parsedInput.isCommand) {
      const retired = retiredCommandNotice(parsedInput.name, parsedInput.args);
      if (retired || !command) {
        const message =
          retired ?? `Unknown command /${parsedInput.name}. Use /help to list supported commands.`;
        this.emitAppend({
          role: 'error',
          title: retired ? 'retired command' : 'unknown command',
          content: message,
        });
        this.emitStatus(message);
        return { type: 'command_handled' };
      }
    }

    if (this.sessionChange) return this.rejectDuringSessionChange(command);

    if (isTargetCommand(submitted)) {
      return this.handleTargetInput(submitted).runtimeResult;
    }

    if (command) {
      const isReview = command.name === 'review';
      const changesSession =
        ['new', 'fork', 'rename', 'resume'].includes(command.name) ||
        (command.name === 'session' && /^rename(?:\s|$)/u.test(parsedInput.args));
      if (
        (isReview || changesSession) &&
        (this.activeRun || this.goalControlRuns.size > 0 || this.goalRuntimeActive || this.stopping)
      ) {
        if (
          command.name === 'resume' &&
          this.options.uiRenderer === 'tui' &&
          !selectingSession &&
          !this.stopping
        ) {
          const request = buildLiveSessionPreview(this.options.runtime.cwd, parsedInput.args);
          if (request) {
            this.eventSink.emit({ type: 'session_picker_requested', request });
            return { type: 'command_handled' };
          }
          this.emitStatus(
            'Saved session catalog unavailable. Try /resume once the current work ends.'
          );
          return { type: 'command_rejected_busy', commandId: command.id };
        }
        this.emitStatus(`/${command.name} rejected: an agent operation is active.`);
        return { type: 'command_rejected_busy', commandId: command.id };
      }
      if (this.hasActiveTurn()) {
        if (
          command.busyPolicy === 'reject-busy' ||
          ((this.compacting || this.activeReview) && command.busyPolicy !== 'immediate')
        ) {
          this.emitStatus(`/${command.name} rejected: an agent turn is active.`);
          return { type: 'command_rejected_busy', commandId: command.id };
        }
        if (command.busyPolicy === 'immediate') {
          this.emitImmediateCommandSnapshot(command.name);
          return { type: 'command_handled' };
        }
        if (this.queuedCommands.length >= 32) {
          this.emitStatus(`/${command.name} rejected: the command queue is full.`);
          return { type: 'command_rejected_busy', commandId: command.id };
        }
        this.queuedCommands.push(submitted);
        this.emitAppend(submittedEntry(submitted));
        this.emitStatus(`Queued /${command.name}; it will apply after the active logical request.`);
        return { type: 'command_queued', commandId: command.id };
      }

      if (changesSession) this.sessionChange = command.name;
      const run = (
        isReview
          ? this.runTrackedReview(command, parsedInput.args)
          : this.runCommand(command, parsedInput.args)
      )
        .catch(error => this.handleCommandError(command, error))
        .finally(() => {
          if (changesSession) this.sessionChange = undefined;
          if (this.activeRun === run) this.activeRun = null;
        });
      this.activeRun = run;
      return { type: 'command_handled' };
    }

    if (this.options.uiRenderer === 'tui' && (whileProcessing || this.hasActiveTurn())) {
      return this.steerActiveTurn(submitted);
    }

    if (this.compacting || this.activeReview) return this.queueFollowup(submitted);

    if (this.turnController.hasActiveTurn()) {
      this.turnController.clearExitIntent();
      this.turnController.requestRevision(submitted);
      // v0.1.3 (G1): echo the incremental input to the transcript immediately,
      // so the user sees their correction without waiting for the turn to abort.
      // A runtime-owned durable transcript disables this optimistic projection
      // and emits the revision from its authoritative user item instead.
      if (this.options.echoSubmittedInput ?? true) {
        this.emitAppend(submittedEntry(submitted));
      }
      this.emitStatus(this.options.revisionStatus ?? '已接收补充，正在中断当前轮…');
      return { type: 'revision_requested' };
    }

    const session = this.options.runtime.getSession() ?? this.options.runtime.ensureSession();
    const request: AgentTurnRequest = {
      inputKind: 'user',
      text: submitted,
      sessionId: session?.id ?? 'pending-session',
      persistAsUserMessage: true,
      echoToTranscript: true,
      generation: 0,
    };
    return this.submitTurnRequest(request);
  }

  private steerActiveTurn(input: string): AgentRuntimeSubmitResult {
    const { status, activeTurnId } = this.turnController.getSnapshot();
    this.turnController.clearExitIntent();
    if (this.compacting || this.activeReview || status === 'aborting' || this.stopping) {
      return this.rejectSteer('The active operation cannot be steered.');
    }
    const target =
      activeTurnId !== undefined
        ? ({ kind: 'foreground', controllerTurnId: activeTurnId } as const)
        : this.goalRuntimeActive
          ? ({ kind: 'goal' } as const)
          : undefined;
    if (!target) return this.rejectSteer('The active turn has ended.');
    if (!this.runner.steer) return this.rejectSteer('This runtime cannot steer the active turn.');

    try {
      const result = this.runner.steer(input, target);
      if (result.status === 'steered') {
        return { type: 'steered', turnId: result.turnId };
      }
      const ended = result.reason === 'no_active_turn' || result.reason === 'turn_mismatch';
      return this.rejectSteer(
        ended ? 'The active turn has ended.' : 'The active turn is not accepting instructions.'
      );
    } catch {
      return this.rejectSteer('The runtime could not save your instruction.');
    }
  }

  private rejectSteer(message: string): { type: 'steer_rejected' } {
    this.emitStatus(`${message} Draft kept.`);
    return { type: 'steer_rejected' };
  }

  private rejectDuringSessionChange(command?: RegisteredSlashCommand): AgentRuntimeSubmitResult {
    this.emitStatus(`Wait for /${this.sessionChange} to finish changing the session.`);
    return command
      ? { type: 'command_rejected_busy', commandId: command.id }
      : { type: 'command_ignored' };
  }

  private emitImmediateCommandSnapshot(name: string): void {
    const snapshot = this.options.runtime.store.getSnapshot?.() ?? {
      currentModel: this.options.runtime.config.model ?? 'unknown',
      agentMode: 'interactive',
      effortPreference: 'auto',
      resolvedEffort: null,
      tokenUsage: null,
    };
    if (name === 'help') {
      const roots = getVisibleCommands(this.options.uiRenderer)
        .filter(command => command.audience === 'primary')
        .slice(0, 12)
        .map(command => `/${command.name}`)
        .join('  ');
      this.emitAppend({ role: 'system', title: '/help', content: roots });
      this.emitStatus('Help snapshot shown; active turn continues.');
      return;
    }
    if (name === 'status') {
      this.emitStatus(
        `running model=${snapshot.currentModel} mode=${snapshot.agentMode} effort=${snapshot.resolvedEffort?.effective ?? snapshot.effortPreference}`
      );
      return;
    }
    if (name === 'usage') {
      const usage = snapshot.tokenUsage;
      this.emitStatus(
        `usage prompt=${usage?.promptTokens ?? 0} completion=${usage?.completionTokens ?? 0}`
      );
      return;
    }
    this.emitStatus(`/${name} acknowledged; active turn continues.`);
  }

  private async runTrackedReview(command: RegisteredSlashCommand, args: string): Promise<void> {
    const review = new AbortController();
    this.activeReview = review;
    this.options.runtime.store.setProcessing(true);
    this.emitProcessing(true);
    this.emitStatus('Review running…');
    try {
      await this.runCommand(command, args, review.signal);
    } finally {
      this.activeReview = undefined;
      this.options.runtime.store.setProcessing(false);
      this.emitProcessing(false);
    }
    if (!this.stopping) {
      const pending = this.nextPendingFollowup();
      if (pending) await this.runTurn(pending.request, pending.item);
    }
  }

  private async runCommand(
    command: RegisteredSlashCommand,
    args: string,
    abortSignal?: AbortSignal
  ): Promise<void> {
    if (command.risk !== 'read-only') await this.options.runtime.synchronizeSettings?.();
    const renderer =
      this.options.uiRenderer ?? this.options.runtime.config.ui?.renderer ?? 'terminal';
    if (command.rendererScope && !command.rendererScope.includes(renderer)) {
      this.emitAppend({
        role: 'error',
        title: `/${command.name} unavailable`,
        content: `/${command.name} is not available in the ${renderer} renderer. Supported renderers: ${command.rendererScope.join(', ')}.`,
        errorLayer: 'runtime',
        command: commandIdentity(command, false),
      });
      return;
    }

    const context = this.createCommandContext(abortSignal);
    const { result, output } = await captureCommandOutput(() => command.execute(context, args));
    const commandMeta = commandIdentity(command, result.success);

    if (output) {
      this.emitAppend({
        role: result.success ? 'system' : 'error',
        title: `/${command.name}`,
        content: output,
        command: commandMeta,
      });
    }
    if (result.output) {
      this.emitAppend({
        role: result.success ? 'system' : 'error',
        title: `/${command.name}`,
        content: result.output,
        command: commandMeta,
      });
    }
    if (result.error) {
      this.emitAppend({
        role: 'error',
        title: `/${command.name}`,
        content: result.error,
        errorLayer: 'runtime',
        command: commandMeta,
      });
    }
    if (result.sessionPicker) {
      this.eventSink.emit({ type: 'session_picker_requested', request: result.sessionPicker });
    }
    if (result.modelPicker) {
      this.eventSink.emit({ type: 'model_picker_requested', request: result.modelPicker });
    }
    if (result.editPreview) {
      this.eventSink.emit({ type: 'edit_preview_requested', request: result.editPreview });
    }
    if (result.effortEvent) {
      this.eventSink.emit({ type: 'effort_event', event: result.effortEvent });
    }

    if (command.name === 'compact' && !this.stopping) {
      const pending = this.nextPendingFollowup();
      if (pending) await this.runTurn(pending.request, pending.item);
    }

    if (result.continueAsChat) {
      const session = this.options.runtime.getSession() ?? this.options.runtime.ensureSession();
      await this.runTurn({
        inputKind: 'user',
        text: result.chatInput ?? args,
        sessionId: session?.id ?? 'pending-session',
        persistAsUserMessage: true,
        echoToTranscript: true,
        generation: 0,
      });
    }
  }

  private async activateSessionRuntime(
    selected: SessionMeta,
    activation?: ThreadSessionRuntimeActivationV1,
    projection?: Pick<AppState, 'conversationHistory' | 'harnessState'>
  ): Promise<void> {
    const { runtime } = this.options;
    const previous = runtime.getSession();
    const snapshot = runtime.store.getSnapshot();
    const previousGoalActive = this.goalRuntimeActive;
    try {
      runtime.setSession(selected);
      if (projection) runtime.store.setState(projection);
      await this.runner.restoreSession?.(activation);
    } catch (error) {
      runtime.setSession(previous);
      this.goalRuntimeActive = previousGoalActive;
      runtime.store.setState({
        conversationHistory: snapshot.conversationHistory,
        tokenUsage: snapshot.tokenUsage,
        contextUsage: snapshot.contextUsage,
        harnessState: snapshot.harnessState,
        lastLoopStats: snapshot.lastLoopStats,
        currentPlan: snapshot.currentPlan,
        todos: snapshot.todos,
        agentMode: snapshot.agentMode,
        planMode: snapshot.planMode,
        planReturnMode: snapshot.planReturnMode,
      });
      if (previous) {
        try {
          resumeSession(previous.id);
          await this.runner.restoreSession?.();
        } catch (restoreError) {
          const startFailure = error instanceof Error ? error.message : String(error);
          const rollbackFailure =
            restoreError instanceof Error ? restoreError.message : String(restoreError);
          throw new Error(
            `Could not switch sessions (${startFailure}) or reopen the previous runtime (${rollbackFailure}).`
          );
        }
      }
      throw error;
    }
  }

  private async startNewSession(createSession: () => SessionMeta): Promise<SessionMeta> {
    if (this.stopping) throw new Error('The runtime is shutting down.');

    const created = createSession();
    await this.activateSessionRuntime(created);
    this.queuedCommands.length = 0;
    this.turnController.clearExitIntent();
    this.agentModeLifecycle.setMode('interactive');
    this.eventSink.emit({ type: 'transcript_replace', entries: [] });
    this.eventSink.emit({
      type: 'session_restored',
      event: {
        reason: 'new',
        sessionId: created.id,
        projectPath: created.projectPath,
        model: created.model,
        restoredMessages: 0,
        messageCount: 0,
      },
    });
    return created;
  }

  private createCommandContext(abortSignal?: AbortSignal): CommandContext {
    const createFreshSession = this.options.runtime.createFreshSession;
    const renderer =
      this.options.uiRenderer ?? this.options.runtime.config.ui?.renderer ?? 'terminal';
    return {
      cwd: this.options.runtime.cwd,
      config: this.options.runtime.config,
      store: this.options.runtime.store,
      llm: this.options.runtime.llm,
      abortSignal,
      compactCoordinator: this.options.runtime.compactCoordinator,
      modelCoordinator: this.options.runtime.modelCoordinator,
      sessionComposerControls: this.options.runtime.sessionComposerControls,
      sessionId: this.options.runtime.getSession()?.id,
      ensureSession: this.options.runtime.ensureSession,
      startNewSession: createFreshSession
        ? () => this.startNewSession(createFreshSession)
        : undefined,
      setSession: session => this.options.runtime.setSession(session),
      activateSessionRuntime: this.runner.restoreSession
        ? (session, activation, projection) =>
            this.activateSessionRuntime(session, activation, projection)
        : undefined,
      sessionRestored: event => this.eventSink.emit({ type: 'session_restored', event }),
      ...((renderer === 'terminal' || renderer === 'tui') && {
        replaceTranscript: (entries: readonly import('./ui-events').TranscriptEntry[]) =>
          this.eventSink.emit({ type: 'transcript_replace', entries: [...entries] }),
      }),
      onRestoreTranscriptHistory:
        renderer === 'tui' ? this.options.onRestoreTranscriptHistory : undefined,
      getSession: this.options.runtime.getSession,
      writeOutput: text => {
        if (text.trim()) this.emitAppend({ role: 'system', content: text });
      },
      writeLine: text => {
        if (text?.trim()) this.emitAppend({ role: 'system', content: text });
      },
      requestShutdown: reason => this.emitShutdownRequested(reason),
      uiRenderer: renderer,
      uiCapabilities: resolveUiRendererCapabilities(this.options.uiCapabilities, renderer),
      agentModeLifecycle: this.agentModeLifecycle,
      getHarnessDiagnostics: this.options.runtime.getHarnessDiagnostics,
      getConversationTurnCount: () => {
        const sessionId = this.options.runtime.getSession()?.id;
        return sessionId ? this.runner.conversationTurnCount?.(sessionId) : undefined;
      },
      settingsCoordinator: this.options.runtime.settingsCoordinator,
      describeSettings: this.options.runtime.describeSettings,
      updateSettings: this.options.runtime.updateSettings,
      compact: this.runner.compact ? input => this.runTrackedCompact(input) : undefined,
      reviewPlan: this.runner.reviewPlan ? input => this.runner.reviewPlan!(input) : undefined,
      getPlanReviewState: this.runner.planReviewState
        ? () => this.runner.planReviewState!()
        : undefined,
    };
  }

  private submitTurnRequest(
    request: AgentTurnRequest,
    followup?: PendingFollowup
  ): AgentRuntimeSubmitResult {
    if (this.hasActiveTurn()) return { type: 'command_ignored' };
    if (!this.requestIsCurrent(request)) return { type: 'command_ignored' };

    this.activeRun = this.runTurn(request, followup)
      .catch(error => {
        this.handleRunLoopError(error);
      })
      .finally(() => {
        this.activeRun = null;
      });
    return { type: 'started' };
  }

  interrupt(): AgentRuntimeInterruptResult {
    const shouldExit = this.turnController.registerExitIntent();
    if (this.hasActiveTurn() || this.goalControlRuns.size > 0) {
      if (this.activeReview) {
        this.activeReview.abort('user interrupted');
      } else {
        this.turnController.interruptActiveTurn();
        this.runner.interrupt?.('user interrupted');
      }
      if (shouldExit) return { type: 'exit_requested' };
      this.emitStatus(this.options.interruptedStatus ?? 'Interrupted. Press Ctrl+C again to exit.');
      return { type: 'interrupted' };
    }

    if (shouldExit) return { type: 'exit_requested' };
    this.emitStatus(this.options.exitPromptStatus ?? 'Press Ctrl+C again to exit.');
    return { type: 'exit_prompt' };
  }

  async stopActiveTurn(): Promise<void> {
    this.stopping = true;
    this.activeReview?.abort('runtime stopping');
    this.turnController.interruptActiveTurn();
    this.runner.interrupt?.('runtime stopping');
    this.rejectPendingPermissions();
    await this.waitForIdle().catch(() => undefined);
    // Reset stopping flag so subsequent turns can execute.
    this.stopping = false;
  }

  async waitForIdle(): Promise<void> {
    await Promise.all([this.activeRun ?? Promise.resolve(), ...this.goalControlRuns]);
  }

  async compactContext(): Promise<import('./agent-runtime-runner').AgentRuntimeCompactResultV1> {
    if (this.hasActiveTurn() || !this.runner.compact) {
      return { status: 'rejected', reason: 'runtime_busy' };
    }
    const result = await this.runTrackedCompact({});
    const pending = this.nextPendingFollowup();
    if (pending && !this.stopping) this.submitTurnRequest(pending.request, pending.item);
    return result;
  }

  private async runTrackedCompact(
    input: import('./agent-runtime-runner').AgentRuntimeCompactInputV1
  ): Promise<import('./agent-runtime-runner').AgentRuntimeCompactResultV1> {
    if (this.hasActiveTurn() || !this.runner.compact) {
      return { status: 'rejected', reason: 'runtime_busy' };
    }
    this.options.runtime.ensureSession();
    this.loadFollowupQueue();
    this.compacting = true;
    try {
      const result = await this.runner.compact(input);
      if (result.status === 'interrupted' && this.followupQueue.length > 0) {
        this.followupsPaused = true;
        this.emitStatus('Compaction interrupted. Use /queue resume to run queued follow-ups.');
      }
      return result;
    } finally {
      this.compacting = false;
    }
  }

  canCompactContext(): boolean {
    return Boolean(this.runner.compact);
  }

  async planReviewState(): Promise<
    import('./thread-projection').PlanReviewProjectionV1 | undefined
  > {
    return this.runner.planReviewState?.();
  }

  async reviewPlan(
    input: Parameters<
      NonNullable<import('./agent-runtime-runner').AgentRuntimeRunnerV1['reviewPlan']>
    >[0]
  ): Promise<import('./plan-review').PlanReviewResolutionReceiptV1> {
    if (!this.runner.reviewPlan) throw new Error('Plan review is unavailable for this Runtime.');
    return this.runner.reviewPlan(input);
  }

  private async runTurn(
    firstRequest: AgentTurnRequest,
    firstFollowup?: PendingFollowup
  ): Promise<void> {
    let nextRequest: AgentTurnRequest | undefined = firstRequest;
    let nextFollowup = firstFollowup;

    while (nextRequest && !this.stopping) {
      if (!this.requestIsCurrent(nextRequest)) break;
      const request: AgentTurnRequest = nextRequest;
      const followup = nextFollowup;
      nextFollowup = undefined;
      let followupAdmitted = false;
      let followupChangedBeforeAdmission = false;
      const isPending = () => {
        const first = this.followupQueue[0];
        return Boolean(
          followup &&
          first &&
          !this.stopping &&
          !this.followupsPaused &&
          this.requestIsCurrent(request) &&
          first.id === followup.id &&
          first.revision === followup.revision
        );
      };
      const onFollowupAdmitted = () => {
        if ((this.followupSessionId ?? 'pending-session') !== request.sessionId) return;
        try {
          this.saveFollowupQueue(this.followupQueue.filter(item => item.id !== followup?.id));
          followupAdmitted = true;
        } catch (error) {
          this.reportFollowupFailure(error);
        }
      };
      const planCompletionBeforeRequest = this.agentModeLifecycle.completionRevision();
      const nextInput = request.text?.trim() || 'Continue from the latest durable context.';
      if (
        (this.options.echoSubmittedInput ?? true) &&
        request.echoToTranscript &&
        !request.alreadyEchoed
      ) {
        this.emitAppend(submittedEntry(nextInput));
      }
      this.options.beforeTurn?.(nextInput);

      const turn = this.turnController.beginTurn(nextInput);
      let settingsReady = true;
      try {
        if (this.options.runtime.synchronizeSettings) {
          settingsReady = await this.synchronizeSettingsAtLogicalBoundary();
          if (!settingsReady) break;
        }
        if (followup && !isPending()) throw new PendingFollowupChangedError();
        this.options.runtime.store.setProcessing(true);
        this.emitProcessing(true);
        const runningStatus = statusText(this.options.runningStatus, nextInput);
        if (runningStatus) this.emitStatus(runningStatus);
        const durableFollowup = followup && this.options.runtime.followupQueueStore;
        const options: AgentRuntimeRunInputOptionsV1 = {
          abortSignal: turn.abortSignal,
          turnId: turn.id,
          ...(durableFollowup && {
            followup: {
              id: followup.id,
              sessionId: request.sessionId,
              isPending,
              onAdmitted: onFollowupAdmitted,
            },
          }),
        };
        if (this.runner.runRequest) {
          await this.runner.runRequest(request, options);
        } else {
          await this.runner.runInput(nextInput, {
            ...options,
            persistAsUserMessage: request.persistAsUserMessage,
            inputKind: request.inputKind,
          });
        }
        if (followup && !durableFollowup) onFollowupAdmitted();
      } catch (error) {
        followupChangedBeforeAdmission = error instanceof PendingFollowupChangedError;
        if (!turn.abortSignal.aborted && !followupChangedBeforeAdmission) {
          if (this.options.onTurnError) this.options.onTurnError(error);
          else {
            const message = error instanceof Error ? error.message : String(error);
            this.emitAppend({ role: 'error', content: `Error: ${message}` });
          }
        }
      } finally {
        const revision = this.turnController.finishTurn(turn.id);
        if (followup && !followupAdmitted && !followupChangedBeforeAdmission) {
          this.followupsPaused = true;
        }
        if (settingsReady) {
          // Durable request runners commit and enqueue Plan execution at the Thread boundary.
          // The legacy runInput path still needs the controller-owned compatibility follow-up.
          const completedPlan = this.runner.runRequest
            ? undefined
            : (this.agentModeLifecycle.completedPlanSince(planCompletionBeforeRequest) ??
              undefined);
          this.applyPendingAgentMode(Boolean(completedPlan));
          try {
            await this.options.runtime.sessionComposerControls?.applyPendingAtLogicalBoundary();
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.emitAppend({
              role: 'error',
              title: 'composer controls',
              content: `Deferred Composer control failed: ${message}`,
              errorLayer: 'runtime',
            });
            this.emitStatus(`Composer control rollback: ${message}`);
          }

          if (revision?.trim()) {
            this.emitStatus(this.options.restartingStatus ?? '根据补充调整方向中…');
            nextRequest = {
              inputKind: 'revision',
              text: revision,
              sessionId: this.options.runtime.getSession()?.id ?? request.sessionId,
              persistAsUserMessage: true,
              echoToTranscript: true,
              alreadyEchoed: true,
              generation: 0,
            };
          } else if (completedPlan) {
            nextRequest = {
              inputKind: 'plan_execution',
              text: `Execute the saved plan now. Continue autonomously and follow the plan's verification steps.\n\n${completedPlan}`,
              sessionId: this.options.runtime.getSession()?.id ?? request.sessionId,
              persistAsUserMessage: false,
              echoToTranscript: false,
              generation: 0,
            };
            this.emitStatus('Plan saved · starting execution in the selected mode.');
          } else {
            const queuedCommand = this.queuedCommands.shift();
            const pending = queuedCommand ? undefined : this.nextPendingFollowup();
            nextFollowup = pending?.item;
            nextRequest = queuedCommand
              ? {
                  inputKind: 'user',
                  text: queuedCommand,
                  sessionId: request.sessionId,
                  persistAsUserMessage: true,
                  echoToTranscript: false,
                  alreadyEchoed: true,
                  generation: 0,
                }
              : pending?.request;
          }
        }
      }
    }

    this.options.runtime.store.setProcessing(false);
    this.emitProcessing(false);
    if (!this.stopping) {
      const readyStatus =
        typeof this.options.readyStatus === 'function'
          ? this.options.readyStatus()
          : this.options.readyStatus;
      if (this.reportedInvalidConfigRevision) {
        this.emitStatus('Configuration needs repair. Fix orion.yaml and retry.');
      } else if (readyStatus) {
        this.emitStatus(readyStatus);
      }
      this.options.afterTurnLoop?.();
    }
  }

  private handleRunLoopError(error: unknown): void {
    if (this.options.onTurnError) {
      this.options.onTurnError(error);
    } else {
      const message = error instanceof Error ? error.message : String(error);
      this.emitAppend({
        role: 'error',
        content: `[RUNTIME] Error: ${message}`,
        errorLayer: 'runtime',
      });
    }

    this.options.runtime.store.setProcessing(false);
    this.emitProcessing(false);
    const readyStatus =
      typeof this.options.readyStatus === 'function'
        ? this.options.readyStatus()
        : this.options.readyStatus;
    if (readyStatus) this.emitStatus(readyStatus);
    this.options.afterTurnLoop?.();
  }

  private handleCommandError(command: RegisteredSlashCommand, error: unknown): void {
    const message = sanitizeTerminalText(
      redactTraceText(error instanceof Error ? error.message : String(error))
    );
    this.emitAppend({
      role: 'error',
      title: `/${command.name}`,
      content: message,
      errorLayer: 'runtime',
      command: commandIdentity(command, false),
    });
    this.emitStatus(`/${command.name} failed; the active turn state was not changed.`);
  }

  private async synchronizeSettingsAtLogicalBoundary(): Promise<boolean> {
    const synchronize = this.options.runtime.synchronizeSettings;
    if (!synchronize) return true;
    this.settingsBoundarySynchronizations += 1;
    try {
      const settings = await synchronize();
      if (
        settings?.state !== 'invalid' ||
        settings.diagnostic?.code !== 'settings_document_invalid'
      ) {
        this.reportedInvalidConfigRevision = undefined;
        return true;
      }
      if (this.reportedInvalidConfigRevision !== settings.revision) {
        this.reportedInvalidConfigRevision = settings.revision;
        this.emitAppend({
          role: 'error',
          title: 'configuration',
          errorLayer: 'runtime',
          content: `${sanitizeTerminalText(settings.diagnostic.message)}. Fix orion.yaml and retry.`,
        });
      }
      return false;
    } finally {
      this.settingsBoundarySynchronizations -= 1;
    }
  }

  private emitAppend(entry: TranscriptAppendEntry): string | void {
    return this.eventSink.emit({ type: 'transcript_append', entry });
  }

  private emitStatus(message: string): void {
    this.eventSink.emit({ type: 'status_changed', message });
  }

  private emitProcessing(processing: boolean): void {
    this.eventSink.emit({ type: 'processing_changed', processing });
  }

  private emitFollowupQueue(): void {
    this.eventSink.emit({
      type: 'followup_queue_changed',
      snapshot: {
        items: this.followupQueue.map(item => projectFollowupQueueItem(item)),
        limit: FOLLOWUP_QUEUE_LIMIT,
      },
    });
  }

  private agentModeSnapshot(): AgentModeSnapshot {
    const snapshot = this.agentModeLifecycle.snapshot();
    return this.pendingAgentMode
      ? { ...snapshot, pendingBaseMode: this.pendingAgentMode }
      : snapshot;
  }

  private emitAgentModeSnapshot(snapshot = this.agentModeSnapshot()): void {
    this.eventSink.emit({
      type: 'agent_mode_changed',
      snapshot,
    });
  }

  private cycleAgentMode(): AgentRuntimeInputResult {
    const deferred = this.turnController.hasActiveTurn();
    if (!deferred) this.pendingAgentMode = null;
    const lifecycleSnapshot = this.agentModeLifecycle.snapshot();
    const nextMode = nextAgentMode(
      this.pendingAgentMode ?? lifecycleSnapshot.pendingBaseMode ?? lifecycleSnapshot.baseMode
    );
    let snapshot: AgentModeSnapshot;
    if (deferred) {
      this.pendingAgentMode = nextMode === lifecycleSnapshot.baseMode ? null : nextMode;
      snapshot = this.agentModeSnapshot();
      this.emitAgentModeSnapshot(snapshot);
    } else {
      snapshot = this.agentModeLifecycle.setMode(nextMode);
    }
    return {
      type: 'agent_mode_changed',
      snapshot,
      appliesFrom: deferred ? 'next-logical-request' : 'immediate',
    };
  }

  private applyPendingAgentMode(completedPlan: boolean): void {
    const pendingMode = this.pendingAgentMode;
    this.pendingAgentMode = null;
    if (pendingMode) {
      this.agentModeLifecycle.setMode(pendingMode);
      return;
    }
    if (!completedPlan) this.agentModeLifecycle.applyPending();
  }

  private requestIsCurrent(request: AgentTurnRequest): boolean {
    const activeSessionId = this.options.runtime.getSession()?.id;
    return !activeSessionId || request.sessionId === activeSessionId;
  }

  async requestToolPermission(request: AgentRuntimeToolPermissionRequest): Promise<boolean> {
    if (request.abortSignal?.aborted || this.stopping) return false;

    const id = `permission-${this.nextPermissionRequestId++}`;
    const runtimeRequest: ToolPermissionRequest = {
      id,
      name: request.name,
      args: request.args,
      reason: request.reason,
      abortSignal: request.abortSignal,
    };
    const snapshot = createPendingPermissionSnapshot(id, request);

    return new Promise<boolean>(resolve => {
      const finish = (approved: boolean) => {
        this.pendingPermissions.delete(id);
        request.abortSignal?.removeEventListener('abort', onAbort);
        resolve(approved);
      };
      const onAbort = () => finish(false);

      this.pendingPermissions.set(id, { request, snapshot, finish });
      request.abortSignal?.addEventListener('abort', onAbort, { once: true });
      this.emitStatus(permissionPendingStatus(request.name));
      this.eventSink.emit({ type: 'permission_requested', request: runtimeRequest });
    });
  }

  private startGoalControl(control: GoalRuntimeControlV2): AgentRuntimeSubmitResult {
    if (this.sessionChange) return this.rejectDuringSessionChange();
    const goalControl = normalizeGoalRuntimeControl(control);
    if (!this.runner.controlGoal) {
      const message = 'Goal runtime is unavailable for the active product session.';
      this.emitAppend({ role: 'error', title: 'goal', content: message, errorLayer: 'runtime' });
      this.emitStatus(message);
      return { type: 'command_handled' };
    }
    const startsGoal = goalControl.action === 'create' || goalControl.action === 'resume';
    const requiresIdle = startsGoal || goalControl.action === 'budget';
    if (
      (this.hasActiveTurn() || this.goalControlRuns.size > 0 || this.goalRuntimeActive) &&
      requiresIdle
    ) {
      const message = `/goal ${goalControl.action} is unavailable while Goal work is running; use /goal pause or /goal clear first.`;
      this.emitStatus(message);
      return { type: 'command_ignored' };
    }
    const stopsGoal = goalControl.action === 'pause' || goalControl.action === 'clear';
    const interruptedRun = stopsGoal ? this.activeRun : null;
    if (stopsGoal) {
      this.turnController.clearExitIntent();
      this.turnController.interruptActiveTurn();
      this.runner.interrupt?.(`goal ${goalControl.action}`);
      this.rejectPendingPermissions();
    }

    const run = Promise.resolve()
      .then(async () => {
        if (interruptedRun) await interruptedRun.catch(() => undefined);
        if (requiresIdle && !(await this.synchronizeSettingsAtLogicalBoundary())) return;
        this.activeGoalRuntimeTransitions += 1;
        const goalEventRevision = this.goalEventRevision;
        let result: GoalRuntimeControlResultV2;
        try {
          result = await this.runner.controlGoal!(goalControl);
        } finally {
          this.activeGoalRuntimeTransitions -= 1;
        }
        if (
          goalEventRevision === this.goalEventRevision &&
          result.accepted &&
          result.action !== 'status'
        ) {
          this.goalRuntimeActive = result.state?.status === 'active' || result.scheduleContinuation;
        }
        this.renderGoalControl(result);
        // Pause/clear must remain available while Goal work is active. Reconcile
        // pending runtime-sensitive edits only after that work has stopped.
        if (stopsGoal && result.accepted) await this.synchronizeSettingsAtLogicalBoundary();
      })
      .catch(error => {
        const message = error instanceof Error ? error.message : String(error);
        this.emitAppend({ role: 'error', title: 'goal', content: message, errorLayer: 'runtime' });
        this.emitStatus(message);
      })
      .finally(() => {
        this.goalControlRuns.delete(run);
      });
    this.goalControlRuns.add(run);
    return { type: 'started' };
  }

  private renderGoalControl(result: GoalRuntimeControlResultV2): void {
    const summary = formatGoalRuntimeStatus(result);
    this.emitAppend({
      role: result.accepted ? 'system' : 'error',
      title: 'goal',
      content: summary,
      ...(result.accepted ? {} : { errorLayer: 'runtime' as const }),
    });
    this.emitStatus(summary);
  }

  private observeGoalRuntimeEvent(event: GoalRuntimeEvent): void {
    if (event.type === 'goal_updated') {
      this.goalEventRevision += 1;
      this.goalRuntimeActive = event.goal.status === 'active';
    } else if (event.type === 'goal_cleared' || event.type === 'goal_completed') {
      this.goalEventRevision += 1;
      this.goalRuntimeActive = false;
    }
  }

  private recordPermissionDecision(
    requestId: string,
    approved: boolean,
    scope: unknown = 'once'
  ): AgentRuntimeInputResult {
    const pending = this.pendingPermissions.get(requestId);
    if (!pending) return { type: 'permission_decision_ignored' };
    if (scope !== 'once') {
      const reason = `Approval applies to one operation only. Received scope: ${String(scope)}`;
      pending.finish(false);
      this.emitStatus(`Permission denied: ${reason}`);
      return { type: 'permission_decision_failed', reason };
    }
    pending.finish(approved);
    if (approved) this.emitStatus(`Allowed ${pending.request.name} once`);
    return { type: 'permission_decision_recorded' };
  }

  private rejectPendingPermissions(): void {
    const pending = [...this.pendingPermissions.values()];
    this.pendingPermissions.clear();
    for (const entry of pending) {
      entry.finish(false);
    }
  }
}

const MAX_PERMISSION_SNAPSHOT_DEPTH = 12;

function createPendingPermissionSnapshot(
  id: string,
  request: AgentRuntimeToolPermissionRequest
): AgentRuntimePendingPermissionSnapshot {
  return Object.freeze({
    id,
    name: sanitizePermissionText(request.name),
    ...(request.reason === undefined ? {} : { reason: sanitizePermissionText(request.reason) }),
    args: sanitizePermissionArgs(request.args),
  });
}

function sanitizePermissionArgs(
  args: Readonly<Record<string, unknown>>
): Readonly<Record<string, unknown>> {
  const value = sanitizePermissionValue(args, undefined, new Set<object>(), 0);
  return isPlainRecord(value) ? value : Object.freeze({});
}

function sanitizePermissionValue(
  value: unknown,
  key: string | undefined,
  ancestors: Set<object>,
  depth: number
): unknown {
  if (key && isSensitiveFieldName(key)) return '[REDACTED_SECRET]';
  if (typeof value === 'string') return sanitizePermissionText(value);
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'object') return '[NON_JSON_VALUE]';
  if (depth >= MAX_PERMISSION_SNAPSHOT_DEPTH) return '[TRUNCATED]';
  if (ancestors.has(value)) return '[CIRCULAR]';

  const prototype = Object.getPrototypeOf(value);
  if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) {
    return '[NON_JSON_VALUE]';
  }

  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return Object.freeze(
        value.map(entry => sanitizePermissionValue(entry, undefined, ancestors, depth + 1))
      );
    }
    return Object.freeze(
      Object.fromEntries(
        Object.entries(value).map(([entryKey, entryValue]) => [
          sanitizePermissionText(entryKey),
          sanitizePermissionValue(entryValue, entryKey, ancestors, depth + 1),
        ])
      )
    );
  } finally {
    ancestors.delete(value);
  }
}

function sanitizePermissionText(value: string): string {
  return sanitizeTerminalText(redactTraceText(value));
}

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function formatGoalRuntimeStatus(result: GoalRuntimeControlResultV2): string {
  const state = result.state;
  if (!state) return result.message;
  const objective =
    state.objective.length > 80 ? `${state.objective.slice(0, 77)}...` : state.objective;
  return [
    result.message,
    `Goal: [${state.status}] ${objective} (${state.goalId})`,
    `Progress: ${state.continuationCount} turns · ${state.tokensUsed}/${state.budget.maxTokens ?? 'unlimited'} tokens · ${state.elapsedMs}/${state.budget.maxElapsedMs ?? 'unlimited'} ms`,
    ...(state.lastStopDecision ? [state.lastStopDecision.reason.message] : []),
    ...(state.lastStopDecision?.evidenceRefs?.length
      ? [`Evidence: ${state.lastStopDecision.evidenceRefs.join(', ')}`]
      : []),
  ].join('\n');
}

function normalizeGoalRuntimeControl(control: GoalRuntimeControlV2): GoalRuntimeControlV2 {
  if (control.action === 'create') {
    return {
      action: 'create',
      objective: control.objective,
      ...(control.budget ? { budget: control.budget } : {}),
    };
  }
  if (control.action === 'budget') {
    return { action: 'budget', budget: { ...control.budget } };
  }
  return { action: control.action };
}

function commandIdentity(command: RegisteredSlashCommand, success: boolean) {
  return {
    id: command.id,
    name: command.name,
    source: command.source,
    success,
  };
}

async function captureCommandOutput(
  execute: () => CommandResult | Promise<CommandResult>
): Promise<{ result: CommandResult; output: string }> {
  const capture: CommandOutputCapture = { active: true, lines: [] };
  acquireCommandConsoleBridge();
  try {
    const result = await commandOutputCaptureStorage.run(capture, execute);
    return { result, output: capture.lines.join('\n').trim() };
  } finally {
    capture.active = false;
    releaseCommandConsoleBridge();
  }
}

type CommandConsoleMethodName = 'log' | 'error' | 'warn';

interface CommandConsoleMethods {
  readonly log: typeof console.log;
  readonly error: typeof console.error;
  readonly warn: typeof console.warn;
}

interface CommandOutputCapture {
  active: boolean;
  readonly lines: string[];
}

const commandOutputCaptureStorage = new AsyncLocalStorage<CommandOutputCapture>();
let commandConsoleBridgeReferences = 0;
let commandConsoleOriginalMethods: CommandConsoleMethods | undefined;

const commandConsoleBridge: CommandConsoleMethods = {
  log: (...values: unknown[]) => routeCommandConsole('log', values),
  error: (...values: unknown[]) => routeCommandConsole('error', values),
  warn: (...values: unknown[]) => routeCommandConsole('warn', values),
};

function acquireCommandConsoleBridge(): void {
  if (commandConsoleBridgeReferences === 0) {
    commandConsoleOriginalMethods = {
      log: originalConsoleMethod('log'),
      error: originalConsoleMethod('error'),
      warn: originalConsoleMethod('warn'),
    };
    console.log = commandConsoleBridge.log;
    console.error = commandConsoleBridge.error;
    console.warn = commandConsoleBridge.warn;
  }
  commandConsoleBridgeReferences += 1;
}

function releaseCommandConsoleBridge(): void {
  commandConsoleBridgeReferences = Math.max(0, commandConsoleBridgeReferences - 1);
  if (commandConsoleBridgeReferences !== 0 || !commandConsoleOriginalMethods) return;
  if (console.log === commandConsoleBridge.log) console.log = commandConsoleOriginalMethods.log;
  if (console.error === commandConsoleBridge.error)
    console.error = commandConsoleOriginalMethods.error;
  if (console.warn === commandConsoleBridge.warn) console.warn = commandConsoleOriginalMethods.warn;
}

function originalConsoleMethod(method: CommandConsoleMethodName): typeof console.log {
  const current = console[method];
  if (current !== commandConsoleBridge[method] || !commandConsoleOriginalMethods) return current;
  return commandConsoleOriginalMethods[method];
}

function routeCommandConsole(method: CommandConsoleMethodName, values: readonly unknown[]): void {
  const capture = commandOutputCaptureStorage.getStore();
  if (capture?.active) {
    capture.lines.push(sanitizeTerminalText(redactTraceText(formatConsoleValues(values))));
    return;
  }
  const original = commandConsoleOriginalMethods?.[method];
  if (original && original !== commandConsoleBridge[method]) {
    Reflect.apply(original, console, values);
  }
}

function formatConsoleValues(values: readonly unknown[]): string {
  return values
    .map(value => {
      if (typeof value === 'string') return value;
      try {
        return JSON.stringify(value) ?? String(value);
      } catch {
        return String(value);
      }
    })
    .join(' ');
}

function projectFollowupQueueItem(item: QueuedFollowupItem): FollowupQueueItem {
  return Object.freeze({
    id: item.id,
    text: item.text,
    queuedAt: item.queuedAt,
    revision: item.revision,
  });
}

function createUnavailableRunner(): AgentRuntimeRunnerV1 {
  return {
    async runInput(): Promise<void> {
      throw new Error(
        'No OrionRuntimeV1 runner is configured. Initialize the product runtime before submitting a turn.'
      );
    },
  };
}
