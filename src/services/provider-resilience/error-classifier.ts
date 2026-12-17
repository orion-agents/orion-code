/**
 * v0.2.25 — Provider Error Classifier.
 *
 * Maps raw errors from OpenAI SDK / HTTP to structured ProviderFailureKind
 * and RetryDisposition. Typed signals take priority over string matching.
 */

import type { ProviderFailureKind, RetryDisposition } from './types';

export interface ClassificationResult {
  kind: ProviderFailureKind;
  disposition: RetryDisposition;
  retryAfterMs?: number;
  status?: number;
}

export class ProviderStreamIncompleteError extends Error {
  constructor() {
    super('The provider stream ended with an incomplete response.');
    this.name = 'ProviderStreamIncompleteError';
  }
}

export class ProviderStreamIdleTimeoutError extends Error {
  constructor() {
    super('Provider SSE idle timeout waiting for the next event.');
    this.name = 'ProviderStreamIdleTimeoutError';
  }
}

export function classifyProviderError(
  error: unknown,
  semanticDeltaSeen: boolean
): ClassificationResult {
  // Local budget/policy preflight failures happen before any provider request.
  // Keep them fail-fast so the caller can preserve the typed control signal.
  if (isProviderRequestPreflightError(error)) {
    return { kind: 'preflight_rejected', disposition: 'fail_fast' };
  }

  // User abort
  if (isAbortError(error)) {
    return { kind: 'aborted', disposition: 'fail_fast' };
  }

  if (error instanceof ProviderStreamIncompleteError) {
    return {
      kind: 'stream_interrupted',
      disposition: semanticDeltaSeen ? 'recover_stream' : 'retry_precommit',
    };
  }

  if (error instanceof ProviderStreamIdleTimeoutError) {
    return {
      kind: 'read_timeout',
      disposition: semanticDeltaSeen ? 'recover_stream' : 'retry_precommit',
    };
  }

  // Extract status and headers
  const status = extractStatus(error);
  const retryAfterMs = extractRetryAfterMs(error);

  // Non-retryable by status
  if (status === 401 || status === 403) {
    return { kind: 'auth_failed', disposition: 'fail_fast', status };
  }
  // SSE errors arrive after HTTP 200, and the SDK leaves their error status unset.
  if (status === undefined && (error as { code?: unknown } | null)?.code === 'invalid_api_key') {
    return { kind: 'auth_failed', disposition: 'fail_fast' };
  }
  if (status === 402 || (status === 429 && isQuotaError(error))) {
    return { kind: 'quota_or_credit_exhausted', disposition: 'fail_fast', retryAfterMs, status };
  }
  if (status === 404) {
    return { kind: 'model_not_found', disposition: 'fail_fast', status };
  }
  if (status === 400) {
    if (isUnsupportedEffort(error)) {
      return { kind: 'unsupported_effort', disposition: 'fail_fast', status };
    }
    if (isContextOverflow(error)) {
      return { kind: 'context_overflow', disposition: 'fail_fast', status };
    }
    return { kind: 'invalid_request', disposition: 'fail_fast', status };
  }
  if (status === 413) {
    return { kind: 'request_too_large', disposition: 'fail_fast', status };
  }

  // Content policy
  if (isContentPolicy(error)) {
    return { kind: 'content_policy', disposition: 'fail_fast', status };
  }

  // Retryable by status
  if (status === 408) {
    return {
      kind: 'conflict',
      disposition: semanticDeltaSeen ? 'recover_stream' : 'retry_precommit',
      retryAfterMs,
      status,
    };
  }
  if (status === 409) {
    return { kind: 'conflict', disposition: 'retry_precommit', retryAfterMs, status };
  }
  if (status === 429) {
    return {
      kind: 'rate_limit',
      disposition: semanticDeltaSeen ? 'recover_stream' : 'retry_precommit',
      retryAfterMs,
      status,
    };
  }
  if (status === 529) {
    return {
      kind: 'provider_overloaded',
      disposition: semanticDeltaSeen ? 'recover_stream' : 'retry_precommit',
      retryAfterMs,
      status,
    };
  }
  if (status && status >= 500) {
    return {
      kind: 'server_error',
      disposition: semanticDeltaSeen ? 'recover_stream' : 'retry_precommit',
      retryAfterMs,
      status,
    };
  }

  // Network errors
  if (isConnectionReset(error)) {
    return {
      kind: 'connection_reset',
      disposition: semanticDeltaSeen ? 'recover_stream' : 'retry_precommit',
    };
  }
  if (isTimeout(error)) {
    return {
      kind: isConnectTimeout(error) ? 'connect_timeout' : 'read_timeout',
      disposition: semanticDeltaSeen ? 'recover_stream' : 'retry_precommit',
    };
  }
  if (isNetworkError(error)) {
    return {
      kind: 'network_error',
      disposition: semanticDeltaSeen ? 'recover_stream' : 'retry_precommit',
    };
  }

  // Malformed response
  if (isMalformedResponse(error)) {
    return {
      kind: 'malformed_response',
      disposition: semanticDeltaSeen ? 'recover_stream' : 'retry_precommit',
    };
  }

  // Stream interrupted
  if (semanticDeltaSeen) {
    return { kind: 'stream_interrupted', disposition: 'recover_stream' };
  }

  return { kind: 'unknown', disposition: 'retry_precommit' };
}

function isUnsupportedEffort(error: unknown): boolean {
  const msg = lowerMessage(error);
  const namesEffortField =
    msg.includes('reasoning_effort') ||
    msg.includes('reasoning effort') ||
    msg.includes('thinking level') ||
    msg.includes('output_config.effort');
  return (
    namesEffortField &&
    (msg.includes('unsupported') ||
      msg.includes('not support') ||
      msg.includes('unknown') ||
      msg.includes('invalid'))
  );
}

function isProviderRequestPreflightError(error: unknown): boolean {
  return error instanceof Error && error.name === 'ProviderRequestPreflightError';
}

function isAbortError(error: unknown): boolean {
  if (error instanceof Error) {
    return (
      error.name === 'AbortError' ||
      error.name === 'CanceledError' ||
      error.message?.includes('abort') ||
      error.message?.includes('cancel')
    );
  }
  return false;
}

function extractStatus(error: unknown): number | undefined {
  const e = error as Record<string, unknown> | undefined;
  if (!e) return undefined;
  if (typeof e.status === 'number') return e.status;
  if (typeof e.statusCode === 'number') return e.statusCode;
  return undefined;
}

/**
 * Lower-cased `error.message` used for keyword matching below.
 * Accepts any thrown value (including `null`/primitives) and never throws.
 */
function lowerMessage(error: unknown): string {
  const e = error as Record<string, unknown> | undefined | null;
  return String(e?.message ?? '').toLowerCase();
}

function isQuotaError(error: unknown): boolean {
  const e = error as Record<string, unknown> | undefined;
  if (!e) return false;
  const msg = String(e.message ?? '').toLowerCase();
  const code = String(e.code ?? '').toLowerCase();
  return (
    msg.includes('quota') ||
    msg.includes('credit') ||
    msg.includes('insufficient') ||
    code === 'insufficient_quota' ||
    code === 'billing_not_active'
  );
}

function isContextOverflow(error: unknown): boolean {
  const msg = lowerMessage(error);
  return (
    msg.includes('context') &&
    (msg.includes('overflow') || msg.includes('too long') || msg.includes('maximum context'))
  );
}

function isContentPolicy(error: unknown): boolean {
  const msg = lowerMessage(error);
  return (
    msg.includes('content') &&
    (msg.includes('policy') || msg.includes('safety') || msg.includes('moderation'))
  );
}

function isConnectionReset(error: unknown): boolean {
  const msg = lowerMessage(error);
  return msg.includes('reset') || msg.includes('econnreset') || msg.includes('epipe');
}

function isTimeout(error: unknown): boolean {
  const msg = lowerMessage(error);
  return msg.includes('timeout') || msg.includes('timed out');
}

function isConnectTimeout(error: unknown): boolean {
  const msg = lowerMessage(error);
  return msg.includes('connect') && msg.includes('timeout');
}

function isNetworkError(error: unknown): boolean {
  const msg = lowerMessage(error);
  return (
    msg.includes('econnrefused') ||
    msg.includes('enotfound') ||
    msg.includes('enonet') ||
    msg.includes('network') ||
    msg.includes('dns')
  );
}

function isMalformedResponse(error: unknown): boolean {
  const msg = lowerMessage(error);
  return (
    msg.includes('malformed') || msg.includes('unexpected token') || msg.includes('parse error')
  );
}

export function extractRetryAfterMs(error: unknown): number | undefined {
  const e = error as Record<string, unknown> | undefined;
  if (!e) return undefined;
  const response = e.response as Record<string, unknown> | undefined;
  const headers = e.headers ?? response?.headers;
  const milliseconds = readHeader(headers, 'retry-after-ms');
  if (milliseconds !== undefined) {
    const value = Number(milliseconds);
    if (Number.isFinite(value) && value > 0) return value;
  }

  const retryAfter = readHeader(headers, 'retry-after');
  if (retryAfter === undefined) return undefined;
  const millisecondsFromSeconds = Number(retryAfter) * 1000;
  if (Number.isFinite(millisecondsFromSeconds) && millisecondsFromSeconds > 0) {
    return millisecondsFromSeconds;
  }

  const dateMs = Date.parse(retryAfter) - Date.now();
  if (Number.isFinite(dateMs) && dateMs > 0) return dateMs;
  return undefined;
}

function readHeader(headers: unknown, name: string): string | undefined {
  if (!headers || typeof headers !== 'object') return undefined;
  const get = (headers as { get?: unknown }).get;
  if (typeof get === 'function') {
    const value = get.call(headers, name) as unknown;
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
  }

  for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
    if (key.toLowerCase() !== name) continue;
    const scalar = Array.isArray(value) ? value[0] : value;
    if (typeof scalar === 'string' || typeof scalar === 'number') {
      const text = String(scalar).trim();
      return text || undefined;
    }
  }
  return undefined;
}
