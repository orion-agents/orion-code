import type { Message } from '../llm';
import { incrementDiagnosticMetric } from '../../utils/observability';
import { compactMessages, type CompactOptions, type CompactResult } from './compact';
import { canonicalMessagesFingerprint } from './fingerprint';

const TIMEOUT_MS = 8_000;
const MAX_CANDIDATE_AGE_MS = 120_000;

type CandidateState = 'preparing' | 'ready' | 'adopted' | 'discarded' | 'failed' | 'foreground';

export interface BackgroundCompactStatus {
  readonly state: CandidateState;
  readonly reason?: string;
  readonly elapsedMs: number;
  readonly sourceMessages?: number;
  readonly summaryAttempts?: number;
  readonly summaryResponses?: number;
  readonly summaryRoute?: CompactResult['summarySource'];
  readonly promptTokens?: number;
  readonly completionTokens?: number;
}

interface Attempt {
  readonly fingerprint: string;
  readonly compatibility: string;
  readonly messageCount: number;
  readonly startedAt: number;
  readonly controller: AbortController;
  readonly clean: () => void;
  result?: CompactResult;
  summaryAttempts: number;
  summaryResponses: number;
  promptTokens?: number;
  completionTokens?: number;
}

/** In-memory work owned by a session. This object cannot commit a checkpoint. */
export class BackgroundCompactCandidate {
  private attempt?: Attempt;
  private lastAttempt?: { fingerprint: string; compatibility: string };
  private lastStatus?: BackgroundCompactStatus;

  constructor(private readonly onStatus?: (status: BackgroundCompactStatus) => void) {}

  getStatus(): BackgroundCompactStatus | undefined {
    if (this.attempt && this.lastStatus?.state === 'preparing') {
      return { ...this.lastStatus, elapsedMs: Date.now() - this.attempt.startedAt };
    }
    return this.lastStatus;
  }

  offer(
    messages: readonly Message[],
    fingerprint: string,
    compatibility: string,
    options: CompactOptions,
    abortSignal?: AbortSignal
  ): void {
    if (abortSignal?.aborted) return;
    if (this.attempt && this.matches(this.attempt, messages, fingerprint, compatibility)) return;
    this.cancel('source_changed');
    if (
      this.lastAttempt?.fingerprint === fingerprint &&
      this.lastAttempt.compatibility === compatibility
    )
      return;
    const controller = new AbortController();
    const onAbort = () => this.cancel('cancelled');
    const timer = setTimeout(() => this.cancel('timeout'), TIMEOUT_MS);
    timer.unref();
    abortSignal?.addEventListener('abort', onAbort, { once: true });
    const attempt: Attempt = {
      fingerprint,
      compatibility,
      messageCount: messages.length,
      startedAt: Date.now(),
      controller,
      summaryAttempts: 0,
      summaryResponses: 0,
      clean: () => {
        clearTimeout(timer);
        abortSignal?.removeEventListener('abort', onAbort);
      },
    };
    this.attempt = attempt;
    this.lastAttempt = { fingerprint, compatibility };
    this.record(attempt, 'preparing');
    const snapshot = structuredClone([...messages]);
    const contextCapsule = structuredClone(options.contextCapsule);
    const harnessState = structuredClone(options.harnessState);
    const llm = options.llm;
    // Yield a turn of the event loop so starting speculative work does not add
    // summary planning or provider round trips to the requesting checkpoint.
    void new Promise<void>(resolve => setImmediate(resolve)).then(async () => {
      if (this.attempt !== attempt || controller.signal.aborted) return;
      try {
        const result = await compactMessages(snapshot, {
          ...options,
          contextCapsule,
          harnessState,
          ...(llm
            ? {
                llm: {
                  chat: async (input, tools, request) => {
                    attempt.summaryAttempts++;
                    incrementDiagnosticMetric('compact.candidate.summary_attempt');
                    this.record(attempt, 'preparing');
                    const response = await llm.chat(input, tools, request);
                    if (this.attempt !== attempt || controller.signal.aborted) return response;
                    attempt.summaryResponses++;
                    if (response.usage) {
                      attempt.promptTokens =
                        (attempt.promptTokens ?? 0) + response.usage.promptTokens;
                      attempt.completionTokens =
                        (attempt.completionTokens ?? 0) + response.usage.completionTokens;
                    }
                    this.record(attempt, 'preparing');
                    return response;
                  },
                },
              }
            : {}),
          abortSignal: controller.signal,
        });
        if (this.attempt !== attempt) return;
        if (result.plan.evictedGroups.length === 0) {
          this.finish(attempt, 'discarded', 'no_evictable_history');
          return;
        }
        attempt.result = result;
        attempt.clean();
        // Keep cancellation armed while a ready candidate waits for the next
        // checkpoint, even though no provider work remains.
        abortSignal?.addEventListener('abort', onAbort, { once: true });
        this.record(attempt, 'ready', result.diagnostics.find(entry => entry.fallbackUsed)?.code);
      } catch {
        if (this.attempt === attempt) this.finish(attempt, 'failed', 'summary_invalid');
      }
    });
  }

  take(
    messages: readonly Message[],
    fingerprint: string,
    compatibility: string
  ): CompactResult | undefined {
    const attempt = this.attempt;
    if (!attempt) return undefined;
    if (!this.matches(attempt, messages, fingerprint, compatibility)) {
      this.cancel('source_changed');
      return undefined;
    }
    if (!attempt.result) {
      this.cancel('foreground_required');
      return undefined;
    }
    attempt.clean();
    this.attempt = undefined;
    return attempt.result;
  }

  recordRoute(state: 'adopted' | 'foreground', reason?: string): void {
    incrementDiagnosticMetric(`compact.candidate.${state}`);
    this.publish({
      ...this.lastStatus,
      state,
      reason: reason ?? this.lastStatus?.reason,
      elapsedMs: this.lastStatus?.elapsedMs ?? 0,
    });
  }

  cancel(reason: string): void {
    const attempt = this.attempt;
    if (!attempt) return;
    attempt.controller.abort();
    this.finish(attempt, reason === 'timeout' ? 'failed' : 'discarded', reason);
  }

  private matches(
    attempt: Attempt,
    messages: readonly Message[],
    fingerprint: string,
    compatibility: string
  ): boolean {
    if (
      attempt.compatibility !== compatibility ||
      messages.length < attempt.messageCount ||
      Date.now() - attempt.startedAt > MAX_CANDIDATE_AGE_MS
    ) {
      return false;
    }
    const prefix =
      messages.length === attempt.messageCount
        ? fingerprint
        : canonicalMessagesFingerprint(messages.slice(0, attempt.messageCount));
    return attempt.fingerprint === prefix;
  }

  private finish(attempt: Attempt, state: CandidateState, reason: string): void {
    attempt.clean();
    this.attempt = undefined;
    this.record(attempt, state, reason);
  }

  private record(attempt: Attempt, state: CandidateState, reason?: string): void {
    if (this.lastStatus?.state !== state) incrementDiagnosticMetric(`compact.candidate.${state}`);
    this.publish({
      state,
      ...(reason ? { reason } : {}),
      elapsedMs: Date.now() - attempt.startedAt,
      sourceMessages: attempt.messageCount,
      summaryAttempts: attempt.summaryAttempts,
      summaryResponses: attempt.summaryResponses,
      ...(attempt.result ? { summaryRoute: attempt.result.summarySource } : {}),
      ...(attempt.promptTokens === undefined ? {} : { promptTokens: attempt.promptTokens }),
      ...(attempt.completionTokens === undefined
        ? {}
        : { completionTokens: attempt.completionTokens }),
    });
  }

  private publish(status: BackgroundCompactStatus): void {
    this.lastStatus = status;
    try {
      this.onStatus?.(status);
    } catch {
      // A projection must not prevent compaction from reaching its terminal state.
    }
  }
}
