/**
 * v0.2.25 — Provider Resilience Coordinator.
 *
 * Single owner of all Provider retry decisions. Replaces withRetry() in llm.ts
 * and the global fallback mutable state. All root/child/compact requests go
 * through this coordinator.
 */

import { randomUUID } from 'crypto';
import type {
  ProviderRequestContext,
  ProviderAttemptRecord,
  ProviderRequestDiagnosticsV2,
  ProviderResilienceConfig,
  ProviderAttemptReporter,
} from './types';
import { DEFAULT_PROVIDER_RESILIENCE_CONFIG } from './types';
import { classifyProviderError } from './error-classifier';
import type { GateLease, ProviderRequestGate } from './request-gate';
import { incrementDiagnosticMetric } from '../../utils/observability';
import { LLMProviderError } from '../provider-diagnostics';

export class ProviderResilienceCoordinator {
  private readonly config: ProviderResilienceConfig;

  constructor(
    config?: Partial<ProviderResilienceConfig>,
    private readonly requestGate?: ProviderRequestGate
  ) {
    this.config = { ...DEFAULT_PROVIDER_RESILIENCE_CONFIG, ...config };
  }

  /** Execute a logical request with full retry/fallback/recovery logic. */
  async execute<T>(
    ctx: ProviderRequestContext,
    transport: (
      attempt: number,
      signal?: AbortSignal,
      model?: string,
      reporter?: ProviderAttemptReporter,
      providerKey?: string
    ) => Promise<{
      response: T;
      usage?: { promptTokens: number; completionTokens: number; totalTokens: number };
      providerRequestId?: string;
    }>,
    _options?: {
      onStreamChunk?: (text: string) => void;
      buildRecoveryRequest?: (partialText: string) => Promise<unknown>;
    }
  ): Promise<{ result: T; diagnostics: ProviderRequestDiagnosticsV2 }> {
    const diagnostics: ProviderRequestDiagnosticsV2 = {
      logicalRequestId: ctx.logicalRequestId,
      operation: ctx.operation,
      requestedModel: ctx.requestedModel,
      sdkRetriesDisabled: true,
      finalState: 'succeeded',
      attempts: [],
      retryCount: 0,
      recoveryCount: 0,
      fallbackCount: 0,
      totalBackoffMs: 0,
      usageConfidence: 'unknown',
      unknownBilledAttemptCount: 0,
    };

    const deadline = Date.now() + this.config.maxElapsedMs;
    const remainingMs = () => deadline - Date.now();
    let lastError: unknown;
    const elapsedError = () => {
      diagnostics.finalState = 'retry_exhausted';
      const cause =
        lastError ??
        new LLMProviderError({
          type: 'provider_busy',
          code: 'provider_admission_timeout',
          retryable: true,
          providerMessage: '',
          hint: 'The request expired while waiting for provider capacity.',
        });
      return new ProviderRetryExhaustedError(diagnostics, 'max elapsed time exceeded', cause);
    };
    let currentModel = ctx.requestedModel;
    let currentProviderKey = ctx.providerKey;
    let fallbackUsed = false;
    let recoveredStream = false;

    for (let attempt = 1; attempt <= this.config.maxTotalAttempts; attempt++) {
      // Check abort
      if (ctx.abortSignal?.aborted) {
        diagnostics.finalState = 'aborted';
        throw new ProviderRetryExhaustedError(diagnostics, 'aborted by signal');
      }
      if (remainingMs() <= 0) throw elapsedError();

      const attemptRecord = this.startAttempt(ctx, attempt, currentModel, currentProviderKey);
      diagnostics.attempts.push(attemptRecord);
      let gateLease: GateLease | undefined;
      const gateDeadline =
        this.requestGate && Number.isFinite(deadline) ? new AbortController() : undefined;

      try {
        if (this.requestGate) {
          const abortSignal =
            gateDeadline && ctx.abortSignal
              ? AbortSignal.any([gateDeadline.signal, ctx.abortSignal])
              : (gateDeadline?.signal ?? ctx.abortSignal);
          const timer = gateDeadline && setTimeout(() => gateDeadline.abort(), remainingMs());
          try {
            gateLease = await this.requestGate.acquire({
              priority: 0,
              providerKey: currentProviderKey,
              abortSignal,
            });
          } finally {
            clearTimeout(timer);
          }
          // A slot can become available after the deadline but before the timer fires.
          if (remainingMs() <= 0) gateDeadline?.abort();
          gateDeadline?.signal.throwIfAborted();
        }
        const result = await transport(
          attempt,
          ctx.abortSignal,
          currentModel,
          this.createAttemptReporter(attemptRecord),
          currentProviderKey
        );

        attemptRecord.outcome = 'succeeded';
        attemptRecord.endedAt = Date.now();
        if (result.usage) attemptRecord.usage = result.usage;
        if (result.providerRequestId) attemptRecord.providerRequestId = result.providerRequestId;

        diagnostics.finalModel = currentModel;
        diagnostics.finalState = recoveredStream ? 'recovered' : 'succeeded';
        if (result.usage) {
          diagnostics.usageConfidence =
            diagnostics.unknownBilledAttemptCount > 0 ? 'partial' : 'exact';
        }
        incrementDiagnosticMetric('provider.request.succeeded');

        return { result: result.response, diagnostics };
      } catch (error) {
        attemptRecord.endedAt = Date.now();
        attemptRecord.outcome = 'failed';
        if (gateDeadline?.signal.aborted && !ctx.abortSignal?.aborted) throw elapsedError();
        lastError = error;

        const classification = classifyProviderError(error, attemptRecord.semanticDeltaSeen);
        if (ctx.abortSignal?.aborted || classification.kind === 'aborted') {
          attemptRecord.outcome = 'aborted';
          attemptRecord.failureKind = 'aborted';
          attemptRecord.retryDisposition = 'fail_fast';
          diagnostics.finalState = 'aborted';
          incrementDiagnosticMetric('provider.failure.aborted');
          incrementDiagnosticMetric('provider.request.aborted');
          throw new ProviderRetryExhaustedError(diagnostics, 'aborted by signal', error);
        }
        const cooldownDelay =
          this.requestGate &&
          (classification.kind === 'rate_limit' ||
            (classification.kind === 'server_error' && classification.status === 503))
            ? (classification.retryAfterMs ?? 0)
            : 0;
        if (cooldownDelay > 0) {
          const reason =
            classification.kind === 'rate_limit' ? 'Provider rate limit' : 'Provider unavailable';
          this.requestGate?.enterCooldown(
            currentProviderKey,
            Date.now() + cooldownDelay,
            `${reason}; retry-after ${cooldownDelay}ms`
          );
        }
        attemptRecord.failureKind = classification.kind;
        if (attemptRecord.semanticDeltaSeen && !attemptRecord.usage) {
          diagnostics.unknownBilledAttemptCount++;
          diagnostics.usageConfidence = 'partial';
          recoveredStream = true;
        }
        const shouldFallback =
          !fallbackUsed &&
          typeof ctx.fallbackModel === 'string' &&
          ctx.fallbackModel.length > 0 &&
          (ctx.fallbackModel !== currentModel ||
            (ctx.fallbackProviderKey ?? ctx.providerKey) !== currentProviderKey) &&
          [
            'rate_limit',
            'provider_overloaded',
            'server_error',
            'network_error',
            'connect_timeout',
            'read_timeout',
            'connection_reset',
            'quota_or_credit_exhausted',
            'model_not_found',
          ].includes(classification.kind);
        const disposition = shouldFallback ? 'fallback_once' : classification.disposition;
        attemptRecord.retryDisposition = disposition;
        attemptRecord.retryAfterMs = classification.retryAfterMs;
        attemptRecord.status = classification.status;

        switch (disposition) {
          case 'fail_fast':
            diagnostics.finalState = 'failed_fast';
            incrementDiagnosticMetric(`provider.failure.${classification.kind}`);
            incrementDiagnosticMetric('provider.request.failed_fast');
            throw new ProviderRetryExhaustedError(
              diagnostics,
              `fail fast: ${classification.kind}`,
              error
            );

          case 'retry_precommit':
          case 'recover_stream':
            if (attempt >= this.config.maxTotalAttempts) {
              diagnostics.finalState = 'retry_exhausted';
              throw new ProviderRetryExhaustedError(
                diagnostics,
                `max attempts (${this.config.maxTotalAttempts}) reached`,
                error
              );
            }
            if (
              disposition === 'recover_stream' &&
              diagnostics.recoveryCount >= this.config.maxStreamRecoveries
            ) {
              diagnostics.finalState = 'retry_exhausted';
              throw new ProviderRetryExhaustedError(
                diagnostics,
                `max stream recoveries (${this.config.maxStreamRecoveries}) reached`,
                error
              );
            }
            const delay = computeProviderBackoff(this.config, attempt, classification.retryAfterMs);
            if (Math.max(delay, cooldownDelay) >= remainingMs()) throw elapsedError();
            attemptRecord.backoffMs = delay;
            diagnostics.totalBackoffMs += delay;
            diagnostics.retryCount++;
            incrementDiagnosticMetric('provider.retry');

            if (disposition === 'recover_stream') {
              diagnostics.recoveryCount++;
              incrementDiagnosticMetric('provider.stream_recovery');
            }

            // Cooldown controls admission while this attempt releases its slot.
            gateLease?.release();
            gateLease = undefined;
            await this.sleep(delay, ctx.abortSignal);
            break;

          case 'fallback_once':
            fallbackUsed = true;
            diagnostics.fallbackCount++;
            incrementDiagnosticMetric('provider.fallback');
            currentModel = ctx.fallbackModel as string;
            currentProviderKey = ctx.fallbackProviderKey ?? ctx.providerKey;
            break;

          case 'defer_until_cooldown':
            diagnostics.finalState = 'retry_exhausted';
            incrementDiagnosticMetric('provider.cooldown');
            throw new ProviderRetryExhaustedError(diagnostics, 'provider cooldown active', error);
        }
      } finally {
        gateLease?.release();
      }
    }

    diagnostics.finalState = 'retry_exhausted';
    throw new ProviderRetryExhaustedError(
      diagnostics,
      `max attempts exhausted: ${String(lastError)}`,
      lastError
    );
  }

  getConfig(): ProviderResilienceConfig {
    return { ...this.config };
  }

  private startAttempt(
    ctx: ProviderRequestContext,
    attempt: number,
    model: string,
    providerKey: string
  ): ProviderAttemptRecord {
    return {
      attemptId: randomUUID().slice(0, 8),
      logicalRequestId: ctx.logicalRequestId,
      attemptNumber: attempt,
      model,
      providerKey,
      startedAt: Date.now(),
      endedAt: 0,
      semanticDeltaSeen: false,
      visibleTextBytes: 0,
      toolCallDeltaSeen: false,
      terminalFinishReasonSeen: false,
      outcome: 'failed',
    };
  }

  private createAttemptReporter(attempt: ProviderAttemptRecord): ProviderAttemptReporter {
    return {
      onTextDelta: text => {
        if (!text) return;
        attempt.semanticDeltaSeen = true;
        attempt.visibleTextBytes += Buffer.byteLength(text, 'utf8');
      },
      onToolCallDelta: () => {
        attempt.semanticDeltaSeen = true;
        attempt.toolCallDeltaSeen = true;
      },
      onFinishReason: finishReason => {
        const normalized = finishReason.trim();
        if (!normalized) return;
        attempt.terminalFinishReasonSeen = true;
        attempt.finishReason = normalized;
      },
    };
  }

  private sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise(resolve => {
      if (signal?.aborted) {
        resolve();
        return;
      }
      const finish = (): void => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      };
      const timer = setTimeout(finish, ms);
      const onAbort = (): void => {
        clearTimeout(timer);
        finish();
      };
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
}

/**
 * Equal-jitter retry delay with Retry-After taking precedence. Provider waits
 * above the configured cap are clamped to the cap instead of discarded.
 */
export function computeProviderBackoff(
  config: ProviderResilienceConfig,
  attempt: number,
  retryAfterMs?: number,
  random: () => number = Math.random
): number {
  if (typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
    const cappedRetryAfter = Math.min(retryAfterMs, config.maxRetryAfterMs);
    return Math.min(config.maxRetryAfterMs, Math.max(cappedRetryAfter, config.minRateLimitDelayMs));
  }
  const cap = Math.max(
    0,
    Math.min(config.maxDelayMs, config.baseDelayMs * Math.pow(2, Math.max(0, attempt - 1)))
  );
  return cap / 2 + Math.floor(random() * (cap / 2));
}

export class ProviderRetryExhaustedError extends Error {
  readonly recoverableTurnFailure = true;

  constructor(
    readonly diagnostics: ProviderRequestDiagnosticsV2,
    reason: string,
    readonly originalError?: unknown
  ) {
    super(`Provider retry exhausted: ${reason}`);
    this.name = 'ProviderRetryExhaustedError';
  }
}
