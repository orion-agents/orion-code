import type {
  AgentRuntimeCompactInputV1,
  AgentRuntimeCompactResultV1,
  AgentRuntimeRunnerV1,
  AgentRuntimeRunInputOptionsV1,
  AgentRuntimeSteerResultV1,
  AgentRuntimeSteerTargetV1,
} from './agent-runtime-runner';
import type { AgentTurnRequest } from './goals/types';
import type { GoalRuntimeControlResultV2, GoalRuntimeControlV2 } from './goal-runtime-coordinator';
import type { OrionRuntimeDiagnosticsV1, OrionRuntimeV1 } from './orion-runtime-v1';
import { ThreadUiAdapterV1, type ThreadUiModeResolverV1 } from './thread-ui-adapter';
import type { UiEventSink } from './ui-events';
import type { ThreadSessionRuntimeActivationV1 } from './thread-session-view';
import { resolvePlanReviewV1 } from './plan-review';
import type { PlanReviewProjectionV1 } from './thread-projection';
import type {
  ModelSwitchCompactPreflightRequest,
  ModelSwitchCompactPreflightReceipt,
} from './model-coordinator';
import type { Message } from '../services/llm';
import { estimateMessagesTokens } from '../utils/token-estimate';
import { digestRuntimeValue } from './protocol/canonical';
import { loadSessionRestoreBundle } from '../services/session-storage';

export interface OrionSessionRunnerOptionsV1 {
  readonly eventSink: UiEventSink;
  readonly getSessionId: () => string;
  readonly createRuntime: (
    sessionId: string,
    activation?: ThreadSessionRuntimeActivationV1
  ) => OrionRuntimeV1 | Promise<OrionRuntimeV1>;
  readonly mode?: ThreadUiModeResolverV1;
  /** Renderer-neutral observer installed after the sole session Runtime starts. */
  readonly onActiveRuntime?: (
    runtime: OrionRuntimeV1,
    sessionId: string,
    activation?: ThreadSessionRuntimeActivationV1
  ) => void | (() => void);
  /** Historical transcript may instead be restored from a cursor-bound surface snapshot. */
  readonly replayHistoryOnRestore?: boolean;
}

interface ActiveSessionRuntimeV1 {
  readonly sessionId: string;
  readonly runtime: OrionRuntimeV1;
  readonly adapter: ThreadUiAdapterV1;
  readonly disposeObserver?: () => void;
}

/**
 * Session-aware product runner. A session switch drains and closes the old
 * OrionRuntime before constructing the next sole Thread owner.
 */
export class OrionSessionRunnerV1 implements AgentRuntimeRunnerV1 {
  private active?: ActiveSessionRuntimeV1;
  private transition: Promise<ActiveSessionRuntimeV1> | undefined;
  private readonly backgroundDrains = new WeakMap<ActiveSessionRuntimeV1, Promise<void>>();
  private closed = false;
  private closeFlight?: Promise<void>;

  constructor(private readonly options: OrionSessionRunnerOptionsV1) {}

  async runInput(input: string, options?: AgentRuntimeRunInputOptionsV1): Promise<void> {
    const active = await this.ensureActive();
    this.assertFollowupSession(active, options);
    return active.adapter.runInput(input, options);
  }

  async runRequest(
    request: AgentTurnRequest,
    options?: AgentRuntimeRunInputOptionsV1
  ): Promise<void> {
    const active = await this.ensureActive();
    this.assertFollowupSession(active, options);
    return active.adapter.runRequest(request, options);
  }

  steer(input: string, target: AgentRuntimeSteerTargetV1): AgentRuntimeSteerResultV1 {
    if (this.closed) return { status: 'rejected', reason: 'shutdown' };
    const active = this.active;
    if (!active || this.transition || active.sessionId !== this.options.getSessionId()) {
      return { status: 'rejected', reason: 'turn_mismatch' };
    }
    return active.adapter.steer(input, target);
  }

  admittedFollowups(sessionId: string, ids: readonly string[]): ReadonlySet<string> {
    if (this.active?.sessionId !== sessionId || ids.length === 0) return new Set();
    const turns = this.active.runtime.thread.getProjection().turns;
    return new Set(ids.filter(id => Object.prototype.hasOwnProperty.call(turns, id)));
  }

  conversationTurnCount(sessionId: string): number | undefined {
    if (this.active?.sessionId !== sessionId) return undefined;
    const turns = this.active.runtime.thread.getProjection().turns;
    return Object.values(turns).filter(turn => turn.mode !== 'maintenance').length;
  }

  compactRecoveryWarning(sessionId: string): string | undefined {
    if (this.active?.sessionId !== sessionId) return;
    const events = this.active.runtime.thread.getProjection().compactEvents;
    const latest = events?.[events.length - 1]?.payload;
    if (
      latest?.type === 'compact.failed' &&
      latest.data.failureCode === 'orphaned_before_checkpoint_commit'
    ) {
      return 'Previous compaction was interrupted before its checkpoint committed. Using the last committed context.';
    }
  }

  private assertFollowupSession(
    active: ActiveSessionRuntimeV1,
    options?: AgentRuntimeRunInputOptionsV1
  ): void {
    if (
      options?.followup &&
      (active.sessionId !== options.followup.sessionId ||
        active.sessionId !== this.options.getSessionId())
    ) {
      throw new Error('Queued follow-up belongs to another session.');
    }
  }

  async restoreSession(activation?: ThreadSessionRuntimeActivationV1): Promise<void> {
    if (this.closed) throw new Error('Orion session runner is closed.');
    if (this.transition) await this.transition;
    const sessionId = this.options.getSessionId();
    if (!sessionId.trim()) throw new Error('Orion session identity is empty.');

    const transition = this.switchTo(
      sessionId,
      this.options.replayHistoryOnRestore === false ? undefined : 0,
      activation
    );
    this.transition = transition;
    let active: ActiveSessionRuntimeV1;
    try {
      active = await transition;
    } finally {
      if (this.transition === transition) this.transition = undefined;
    }
    // Interactive commands publish their bounded replacement only after the
    // new owner starts. A runner that replays from the beginning owns its view.
    if (this.options.replayHistoryOnRestore !== false) {
      this.options.eventSink.clearTranscript();
    }
    active.adapter.flush();
  }

  async controlGoal(control: GoalRuntimeControlV2): Promise<GoalRuntimeControlResultV2> {
    const active = await this.ensureActive();
    const result = await active.runtime.controlGoal(control);
    if (result.scheduleContinuation) {
      // The control result is authoritative as soon as its own internal turn is
      // durable. A productive Goal may never become idle, so awaiting the whole
      // Thread here would hide `/goal create|resume` indefinitely. Keep the UI
      // projection pump alive in the background while returning the committed
      // control result immediately.
      this.startBackgroundDrain(active);
    }
    if (this.active === active) active.adapter.flush();
    return result;
  }

  async compact(input: AgentRuntimeCompactInputV1 = {}): Promise<AgentRuntimeCompactResultV1> {
    const active = await this.ensureActive();
    const admission = active.runtime.compact(input);
    if (admission.status !== 'started') {
      return {
        status: 'rejected',
        reason: admission.status === 'rejected' ? admission.reason : 'invalid_admission',
      };
    }
    this.startBackgroundDrain(active);
    const status = await active.runtime.thread.waitForTurnTerminal(admission.turnId);
    if (this.active === active) active.adapter.flush();
    return { status, turnId: admission.turnId };
  }

  /** A committed model-switch receipt always identifies the durable Thread history. */
  async compactForModelSwitch(
    request: ModelSwitchCompactPreflightRequest
  ): Promise<ModelSwitchCompactPreflightReceipt> {
    const active = await this.ensureActive();
    const snapshot = active.runtime.thread.getAdmissionSnapshot();
    if (snapshot.activeTurn || snapshot.queue.length > 0) {
      return { status: 'rejected', error: 'Model-switch compact requires an idle runtime.' };
    }
    const history = active.runtime.graph.compactPersistence.loadModelVisibleHistory() as
      | Message[]
      | undefined;
    const currentTokens = estimateMessagesTokens(history ?? []);
    if (currentTokens <= request.safeInputBudget) return { status: 'not_needed', currentTokens };
    const admission = active.runtime.compact({
      modelSwitchBudget: {
        safeInputBudget: request.safeInputBudget,
        targetTokens: request.targetTokens,
      },
    });
    if (admission.status !== 'started') {
      return {
        status: 'rejected',
        error: `Model-switch compact was not admitted: ${admission.status}.`,
      };
    }
    this.startBackgroundDrain(active);
    const status = await active.runtime.thread.waitForTurnTerminal(admission.turnId);
    if (this.active === active) active.adapter.flush();
    if (status !== 'completed') {
      return { status: 'rejected', error: `Model-switch compact ended as ${status}.` };
    }
    const durable = active.runtime.graph.compactPersistence.loadModelVisibleHistory() as Message[];
    const candidateFingerprint = digestRuntimeValue(durable);
    const completed = active.runtime.graph.compactPersistence
      .listCompactEvents()
      .find(
        event => event.turnId === admission.turnId && event.payload.type === 'compact.completed'
      );
    if (
      completed?.payload.type !== 'compact.completed' ||
      completed.payload.data.nextModelVisibleHistoryDigest !== candidateFingerprint
    ) {
      return { status: 'rejected', error: 'Model-switch compact history could not be read back.' };
    }
    // Session restore normalizes transport fields (for example timestamps).
    // Return the exact provider-visible projection consumed by that path.
    const restored = [...loadSessionRestoreBundle(active.sessionId).history.messages];
    return {
      status: 'committed',
      afterTokens: estimateMessagesTokens(restored),
      candidateFingerprint: digestRuntimeValue(restored),
    };
  }

  async diagnostics(): Promise<OrionRuntimeDiagnosticsV1> {
    const active = await this.ensureActive();
    return active.runtime.diagnostics();
  }

  async planReviewState(): Promise<PlanReviewProjectionV1 | undefined> {
    const active = await this.ensureActive();
    return active.runtime.thread.getProjection().planReview;
  }

  async reviewPlan(
    input: Parameters<typeof resolvePlanReviewV1>[1]
  ): Promise<ReturnType<typeof resolvePlanReviewV1>> {
    const active = await this.ensureActive();
    const receipt = resolvePlanReviewV1(active.runtime, input);
    if (receipt.admission.status === 'started' || receipt.admission.status === 'queued') {
      this.startBackgroundDrain(active);
    }
    if (this.active === active) active.adapter.flush();
    return receipt;
  }

  interrupt(reason = 'user interrupted'): void {
    this.active?.adapter.interrupt(reason);
  }

  close(reason = 'session runner closed'): Promise<void> {
    if (this.closeFlight) return this.closeFlight;
    this.closed = true;
    this.closeFlight = this.performClose(reason);
    return this.closeFlight;
  }

  private async performClose(reason: string): Promise<void> {
    const transitioning = this.transition;
    if (transitioning) {
      try {
        await transitioning;
      } catch {
        // A failed start owns its own rollback.
      }
    }
    await this.closeActive(reason);
  }

  private ensureActive(): Promise<ActiveSessionRuntimeV1> {
    if (this.closed) return Promise.reject(new Error('Orion session runner is closed.'));
    const sessionId = this.options.getSessionId();
    if (!sessionId.trim()) return Promise.reject(new Error('Orion session identity is empty.'));
    if (this.active?.sessionId === sessionId) return Promise.resolve(this.active);
    if (this.transition) return this.transition.then(() => this.ensureActive());

    this.transition = this.switchTo(sessionId).finally(() => {
      this.transition = undefined;
    });
    return this.transition;
  }

  private async switchTo(
    sessionId: string,
    cursor?: number,
    activation?: ThreadSessionRuntimeActivationV1
  ): Promise<ActiveSessionRuntimeV1> {
    await this.closeActive('session switched');
    if (this.closed) throw new Error('Orion session runner closed during session switch.');
    const runtime = await this.options.createRuntime(sessionId, activation);
    let disposeObserver: (() => void) | undefined;
    try {
      await runtime.start();
      disposeObserver = this.options.onActiveRuntime?.(runtime, sessionId, activation) ?? undefined;
      const adapter = new ThreadUiAdapterV1({
        runtime: runtime.thread,
        uiEventSink: this.options.eventSink,
        mode: this.options.mode,
        ...(cursor === undefined ? {} : { cursor }),
      });
      const active = Object.freeze({ sessionId, runtime, adapter, disposeObserver });
      this.active = active;
      return active;
    } catch (error) {
      disposeObserver?.();
      await runtime.close('session runtime start failed');
      throw error;
    }
  }

  private async closeActive(reason: string): Promise<void> {
    const active = this.active;
    this.active = undefined;
    if (!active) return;
    active.disposeObserver?.();
    active.adapter.close(reason);
    const report = await active.runtime.close(reason);
    if (report.timedOut || report.leaseTimedOut || report.errors.length > 0) {
      throw new Error(
        `Orion Session Runtime cleanup was incomplete (${report.errors.length} error(s), ` +
          `timedOut=${report.timedOut}, leaseTimedOut=${report.leaseTimedOut}).`
      );
    }
  }

  private async drainUntilIdle(active: ActiveSessionRuntimeV1): Promise<void> {
    let idle = false;
    const idlePromise = active.runtime.thread.waitForIdle().finally(() => {
      idle = true;
    });
    while (!idle) {
      if (this.active === active) active.adapter.flush();
      await Promise.race([idlePromise, new Promise<void>(resolve => setImmediate(resolve))]);
    }
    await idlePromise;
    if (this.active === active) active.adapter.flush();
  }

  private startBackgroundDrain(active: ActiveSessionRuntimeV1): void {
    if (this.backgroundDrains.has(active)) return;
    const drain = this.drainUntilIdle(active)
      .catch(() => {
        // Durable Thread facts remain replayable. A presentation pump failure
        // must not manufacture a second runtime owner or abort Goal execution.
      })
      .finally(() => this.backgroundDrains.delete(active));
    this.backgroundDrains.set(active, drain);
  }
}
