/**
 * orion code - LLM 服务层
 *
 * 封装 OpenAI 兼容 API，支持流式和非流式调用。
 * 兼容 OpenAI、Claude (via proxy)、本地 Ollama 等。
 * 支持工具调用（function calling）和 agentic 循环。
 * 支持重试机制和 fallback model。
 */

import OpenAI from 'openai';
import type {
  ChatCompletionCreateParams,
  ChatCompletionMessageParam,
  ChatCompletionTool,
} from 'openai/resources/chat/completions';
import { randomUUID } from 'crypto';
import { ChatCompletionSseStream } from './chat-completion-sse';
import { diagnoseProviderError, toLLMProviderError } from './provider-diagnostics';
import type { ProviderErrorType } from './provider-diagnostics';
import {
  extractRetryAfterMs,
  ProviderRetryExhaustedError,
  type ProviderAttemptReporter,
  type ProviderFailureKind,
  type ProviderRequestDiagnosticsV2,
} from './provider-resilience';
import { assertToolCallGroups } from './compact/tool-call-groups';
import { estimateMessagesTokens } from '../utils/token-estimate';
import { hasVisibleAssistantText } from '../utils/terminal-text';
import {
  buildProviderEffortParams,
  resolveEffort,
  type EffortPreference,
  type ProviderEffortSnapshot,
  type ReasoningCapability,
  type ResolvedEffort,
} from './effort';
import type { ProviderProtocol } from './model-registry';
import type { ProviderRequestGate } from './provider-resilience/request-gate';
import { ProviderStreamIncompleteError } from './provider-resilience/error-classifier';

export { LLMProviderError } from './provider-diagnostics';
export type { ProviderErrorDiagnostic, ProviderErrorType } from './provider-diagnostics';

// ============================================================================
// 类型定义
// ============================================================================

/** LLM 配置 — 用户只需关注 3 项 */
export interface LLMConfig {
  /** API Key */
  apiKey: string;
  /** API Base URL（兼容第三方） */
  baseUrl?: string;
  /** 模型名称 */
  model: string;
  /** 备用模型（主模型失败时切换） */
  fallbackModel?: string;
  /** 请求超时 (ms) */
  timeout?: number;
  providerProtocol?: ProviderProtocol;
  reasoningCapability?: ReasoningCapability;
  fallbackReasoningCapability?: ReasoningCapability;
  effortPreference?: EffortPreference;
  maxOutputTokens?: number;
  contextWindow?: number;
  // 以下参数由 Agent 智能控制，不暴露给用户:
  // maxTokens:    代码 8192 / 分析 4096 / 简短 512
  // temperature:  代码 0.1 / 分析 0.3 / 创意 0.7
  // maxRetries:   指数退避，自动调整
}

export interface LLMModelRoute {
  model: string;
  providerKey: string;
  client: OpenAI;
  contextWindow: number;
  maxOutputTokens: number;
  protocol: ProviderProtocol;
  reasoningCapability?: ReasoningCapability;
}

interface RequestModelRoute {
  model: string;
  providerKey: string;
  client: OpenAI;
  maxOutputTokens: number;
  effort: ProviderEffortSnapshot;
}

/** 重试配置 */
export interface RetryConfig {
  /** 最大重试次数 */
  maxRetries: number;
  /** 基础延迟 ms */
  baseDelayMs: number;
  /** 最大延迟 ms */
  maxDelayMs?: number;
  /** Maximum wait honoured from Retry-After; larger provider values are clamped. */
  maxRetryAfterMs?: number;
  /** Abort retries and retry backoff when the current turn is interrupted */
  abortSignal?: AbortSignal;
  /** 重试回调 */
  onRetry?: (attempt: number, error: Error, delayMs: number) => void;
}

export interface LLMRequestDiagnostics {
  retryCount: number;
  retryDelayMs: number;
  retryErrorTypes: ProviderErrorType[];
  lastRetryErrorType?: ProviderErrorType;
  lastRetryStatus?: number;
  fallbackTriggered: boolean;
  fallbackFromModel?: string;
  fallbackToModel?: string;
  fallbackFromProvider?: string;
  fallbackToProvider?: string;
  finalModel: string;
  finalProvider?: string;
  usingFallback: boolean;
  recoveryCount: number;
  unknownBilledAttemptCount: number;
  usageConfidence: ProviderRequestDiagnosticsV2['usageConfidence'];
}

/** Fallback 触发错误 */
export class FallbackTriggeredError extends Error {
  constructor(
    public readonly originalModel: string,
    public readonly fallbackModel: string
  ) {
    super(`Fallback triggered: ${originalModel} -> ${fallbackModel}`);
    this.name = 'FallbackTriggeredError';
  }
}

/** Cache control hint for provider-level prompt caching */
export interface CacheControl {
  type: 'ephemeral';
}

/** Provider-agnostic cache control content part.
 *  Appended to content arrays when cacheControl is set on a message.
 *  Supported by Anthropic (via OpenAI-compatible) — silently ignored by OpenAI. */
export interface CacheControlContentPart {
  type: 'text';
  text: '';
  cache_control: { type: 'ephemeral' };
}

/** 对话消息 */
export interface Message {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
  /** Provider-level prompt caching hint. Set on messages expected to be identical
   *  across consecutive requests (e.g. static system prompt prefix). */
  cacheControl?: CacheControl;
}

/** 工具定义 */
export interface Tool {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

/** LLM 响应 */
export interface LLMUsage {
  promptTokens: number;
  completionTokens: number;
  cachedPromptTokens?: number;
  /** Provider-reported billed cost in USD, when supplied by the API. */
  costUsd?: number;
  /** Provider request id, or a locally generated id when omitted. */
  requestId?: string;
  /** Provider-reported reasoning tokens; already included in completionTokens. */
  reasoningTokens?: number;
  effortRequested?: EffortPreference;
  effortEffective?: import('./effort').EffortLevel;
  effortSource?: ResolvedEffort['source'];
  providerProtocol?: ProviderProtocol;
}

export interface LLMUsageEvent {
  usage: LLMUsage;
  model: string;
  operation: 'chat' | 'chat_stream' | 'compact_summary';
}

export interface CompactSummaryTransport {
  readonly revision: number;
  readonly llm: Pick<LLMService, 'chat'>;
}

export interface LLMResponse {
  /** 回复内容 */
  content: string;
  /** Token 用量 */
  usage?: LLMUsage;
  /** 使用的模型 */
  model: string;
  /** Provider finish reason normalized across OpenAI-compatible gateways. */
  finishReason?: LLMFinishReason;
  /** Exact non-empty provider finish_reason for diagnostics and compatibility. */
  rawFinishReason?: string;
  /** Explicit provider signal about ending the turn, when supplied. */
  endTurn?: boolean;
  /** 工具调用 */
  toolCalls?: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }>;
}

export type LLMFinishReason =
  | 'stop'
  | 'length'
  | 'tool_calls'
  | 'content_filter'
  | 'incomplete'
  | 'unknown';

export function normalizeFinishReason(value: unknown): LLMFinishReason | undefined {
  if (typeof value !== 'string') return undefined;
  const reason = value.trim().toLowerCase();
  if (!reason) return undefined;
  if (['stop', 'end', 'end_turn', 'completed', 'complete', 'success'].includes(reason)) {
    return 'stop';
  }
  if (['length', 'max_tokens', 'max_output_tokens', 'token_limit'].includes(reason)) {
    return 'length';
  }
  if (['tool_calls', 'tool_call', 'tool_use', 'function_call'].includes(reason)) {
    return 'tool_calls';
  }
  if (['content_filter', 'content_filtered', 'safety', 'blocked'].includes(reason)) {
    return 'content_filter';
  }
  if (reason === 'error') return 'incomplete';
  return 'unknown';
}

function rawFinishReason(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** 流式回调 */
export type StreamCallback = (chunk: string) => void;

/** 工具回调 — LLM 流式输出时的钩子 */
export interface StreamCallbacks {
  /** 文本块回调 */
  onChunk?: StreamCallback;
  /** 思考提示回调（流式开始前） */
  onThinking?: () => void;
  /**
   * 推理文本回调 — 承载 `delta.reasoning_content`（DeepSeek/Qwen/GLM/Kimi 等
   * 推理模型的思考通道惯例）。每收到一段思考文本触发一次。
   */
  onThinkingText?: StreamCallback;
}

export type StructuredOutputSchema = boolean | Readonly<Record<string, unknown>>;

export interface StreamOptions {
  abortSignal?: AbortSignal;
  outputSchema?: StructuredOutputSchema;
}

export interface ProviderRequestPreflightContext {
  operation: 'chat' | 'chat_stream';
  attempt: number;
  model: string;
  estimatedPromptTokens: number;
}

export interface ProviderRequestPreflightDecision {
  available: boolean;
  reason?: string;
}

export type ProviderRequestPreflight = (
  context: ProviderRequestPreflightContext
) => ProviderRequestPreflightDecision | Promise<ProviderRequestPreflightDecision>;

export class ProviderRequestPreflightError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProviderRequestPreflightError';
  }
}

function providerErrorTypeForFailureKind(kind?: ProviderFailureKind): ProviderErrorType {
  switch (kind) {
    case 'model_not_found':
      return 'model_not_found';
    case 'invalid_endpoint':
    case 'connect_timeout':
    case 'connection_reset':
    case 'network_error':
      return 'invalid_endpoint';
    case 'auth_failed':
    case 'permission_denied':
      return 'auth_failed';
    case 'quota_or_credit_exhausted':
      return 'quota_or_credit_exhausted';
    case 'rate_limit':
      return 'rate_limit';
    case 'provider_overloaded':
    case 'server_error':
      return 'provider_busy';
    case 'unsupported_effort':
      return 'unsupported_effort';
    case 'stream_interrupted':
      return 'stream_interrupted';
    default:
      return 'unknown_provider_error';
  }
}

// ============================================================================
// 重试机制
// ============================================================================

/** 默认重试配置 */
const DEFAULT_RETRY_CONFIG: RetryConfig = {
  maxRetries: 3,
  baseDelayMs: 500,
  maxDelayMs: 10000,
  maxRetryAfterMs: 60_000,
};

/** 529 错误最大重试次数（触发 fallback） */
const MAX_529_RETRIES = 3;

/** 判断错误是否可重试 */
function isRetryableError(error: unknown): boolean {
  return diagnoseProviderError(error).retryable;
}

function isRateLimitError(error: unknown): boolean {
  return diagnoseProviderError(error).type === 'rate_limit';
}

function createAbortError(): Error {
  const error = new Error('Operation cancelled');
  error.name = 'AbortError';
  return error;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw createAbortError();
  }
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

/** Give SDK listeners an attempt-local signal and retain cancellation through response consumption. */
async function withProviderSignal<T>(
  signal: AbortSignal | undefined,
  request: (attemptSignal?: AbortSignal) => Promise<T>
): Promise<T> {
  if (!signal) return request();

  throwIfAborted(signal);
  const attempt = new AbortController();
  const abort = () => attempt.abort(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  try {
    return await request(attempt.signal);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

/** The SDK fetch timer ends at headers. Keep a deadline through the request promise. */
async function withProviderDeadline<T>(
  signal: AbortSignal | undefined,
  timeoutMs: number,
  request: (attemptSignal: AbortSignal) => Promise<T>
): Promise<T> {
  throwIfAborted(signal);
  const deadline = new AbortController();
  const attemptSignal = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
  const timer = setTimeout(() => deadline.abort(), timeoutMs);
  try {
    return await request(attemptSignal);
  } catch (error) {
    // The SDK preserves received HTTP status after an error body is aborted.
    const hasHttpStatus = error instanceof OpenAI.APIError && error.status !== undefined;
    if (deadline.signal.aborted && !signal?.aborted && !hasHttpStatus) {
      throw new OpenAI.APIConnectionTimeoutError();
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** 指数退避计算 */
function exponentialBackoff(attempt: number, baseDelayMs: number, maxDelayMs?: number): number {
  const delay = baseDelayMs * Math.pow(2, attempt - 1);
  return maxDelayMs ? Math.min(delay, maxDelayMs) : delay;
}

/** Sleep 函数 */
function sleep(ms: number, abortSignal?: AbortSignal): Promise<void> {
  if (!abortSignal) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  return new Promise((resolve, reject) => {
    if (abortSignal.aborted) {
      reject(createAbortError());
      return;
    }

    const timeout = setTimeout(() => {
      abortSignal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timeout);
      reject(createAbortError());
    };
    abortSignal.addEventListener('abort', onAbort, { once: true });
  });
}

/** 带重试的操作 */
async function withRetry<T>(
  operation: (attempt: number) => Promise<T>,
  config: RetryConfig
): Promise<T> {
  let lastError: Error | undefined;

  for (let attempt = 1; attempt <= config.maxRetries + 1; attempt++) {
    try {
      throwIfAborted(config.abortSignal);
      return await operation(attempt);
    } catch (error: unknown) {
      lastError = error instanceof Error ? error : new Error(String(error));

      if (!isRetryableError(error)) {
        throw lastError;
      }

      if (attempt > config.maxRetries) {
        throw lastError;
      }

      let delayMs = exponentialBackoff(attempt, config.baseDelayMs, config.maxDelayMs);

      const retryAfter = extractRetryAfterMs(error);
      if (retryAfter !== undefined) {
        delayMs = Math.min(retryAfter, config.maxRetryAfterMs ?? 60_000);
      } else if (isRateLimitError(error)) {
        delayMs = Math.max(delayMs, Math.min(2000, config.baseDelayMs * 4));
      }

      config.onRetry?.(attempt, lastError, delayMs);

      await sleep(delayMs, config.abortSignal);
    }
  }

  throw lastError ?? new Error('Unknown error');
}

// ============================================================================
// LLMService
// ============================================================================

// ============================================================================
// Agent 内部参数默认值（用户无需配置）
// ============================================================================

const DEFAULT_MAX_TOKENS = 8192; // 代码场景需要足够长的输出
const DEFAULT_TEMPERATURE = 0.1; // 代码场景需要确定性输出
const DEFAULT_MAX_RETRIES = DEFAULT_RETRY_CONFIG.maxRetries;
const DEFAULT_RETRY_DELAY = DEFAULT_RETRY_CONFIG.baseDelayMs;

function toNonNegativeFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return undefined;
}

/**
 * Read a property off a value that may not be an object at all.
 *
 * Usage and billing payloads are typed `unknown` here on purpose:
 * "OpenAI-compatible" is a claim, not a guarantee, and the fields below are
 * exactly the non-standard ones where gateways disagree with the spec.
 */
function readField(source: unknown, key: string): unknown {
  if (typeof source !== 'object' || source === null) return undefined;
  return (source as Record<string, unknown>)[key];
}

/** Extract non-standard billing fields used by OpenAI-compatible providers. */
function extractProviderCost(usage: unknown, response: unknown): number | undefined {
  return [
    readField(usage, 'cost'),
    readField(usage, 'total_cost'),
    readField(usage, 'cost_usd'),
    readField(response, 'cost'),
    readField(response, 'total_cost'),
    readField(response, 'cost_usd'),
  ]
    .map(toNonNegativeFiniteNumber)
    .find(value => value !== undefined);
}

function extractLLMUsage(usage: unknown, response: unknown, requestId?: string): LLMUsage {
  const cachedPromptTokens = toNonNegativeFiniteNumber(
    readField(readField(usage, 'prompt_tokens_details'), 'cached_tokens') ??
      readField(readField(usage, 'input_tokens_details'), 'cached_tokens')
  );
  const reasoningTokens = toNonNegativeFiniteNumber(
    readField(readField(usage, 'completion_tokens_details'), 'reasoning_tokens') ??
      readField(readField(usage, 'output_tokens_details'), 'reasoning_tokens')
  );
  return {
    promptTokens:
      toNonNegativeFiniteNumber(
        readField(usage, 'prompt_tokens') ?? readField(usage, 'input_tokens')
      ) ?? 0,
    completionTokens:
      toNonNegativeFiniteNumber(
        readField(usage, 'completion_tokens') ?? readField(usage, 'output_tokens')
      ) ?? 0,
    ...(cachedPromptTokens !== undefined ? { cachedPromptTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(extractProviderCost(usage, response) !== undefined
      ? { costUsd: extractProviderCost(usage, response) }
      : {}),
    requestId: requestId || randomUUID(),
  };
}

/**
 * A tool call as it arrives on the wire, which is not the same thing as a
 * finished tool call: every field can be absent because the provider streams
 * the name and the JSON arguments across many chunks.
 */
interface WireToolCallDelta {
  index?: number;
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: string };
}

/**
 * A streaming chunk as it actually arrives.
 *
 * The spec puts incremental output in `choices[].delta`, but several
 * OpenAI-compatible gateways also emit a complete `choices[].message` on the
 * final chunk instead — the SDK's `ChatCompletionChunk` does not model that,
 * so the shared stream collector models both wire shapes.
 */
interface WireStreamChunk {
  id?: string;
  model?: string;
  usage?: unknown;
  end_turn?: boolean | null;
  choices?: Array<{
    delta?: {
      content?: string | null;
      /** 推理模型思考通道（DeepSeek/Qwen/GLM/Kimi 等网关惯例） */
      reasoning_content?: string | null;
      tool_calls?: WireToolCallDelta[];
    };
    message?: {
      content?: string | null;
      tool_calls?: WireToolCallDelta[];
    };
    finish_reason?: string | null;
    end_turn?: boolean | null;
  }>;
}

/** A non-streaming completion, same caveat as {@link WireStreamChunk}. */
interface WireChatCompletion {
  id?: string;
  model?: string;
  usage?: unknown;
  end_turn?: boolean | null;
  choices?: Array<{
    message?: {
      content?: string | null;
      tool_calls?: Array<{
        id: string;
        function: { name: string; arguments: string };
      }>;
    };
    finish_reason?: string | null;
    end_turn?: boolean | null;
  }>;
}

function readEndTurn(response: WireChatCompletion | WireStreamChunk): boolean | undefined {
  const choiceEndTurn = response.choices?.[0]?.end_turn;
  if (typeof choiceEndTurn === 'boolean') return choiceEndTurn;
  return typeof response.end_turn === 'boolean' ? response.end_turn : undefined;
}

function readCompletionTermination(response: WireChatCompletion) {
  const choice = response.choices?.[0];
  const raw = rawFinishReason(choice?.finish_reason);
  return {
    finishReason:
      normalizeFinishReason(raw) ??
      (choice?.message?.tool_calls?.length ? 'tool_calls' : undefined),
    rawFinishReason: raw,
    endTurn: readEndTurn(response),
  } as const;
}

type StreamToolCall = NonNullable<LLMResponse['toolCalls']>[number];
type PendingStreamToolCall = Omit<StreamToolCall, 'id'> & { id?: string };

function parseStreamToolArguments(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
  } catch {
    // An incomplete argument fragment may be followed by more frames.
  }
  return undefined;
}

function normalizeCompleteStreamToolCalls(
  calls: readonly StreamToolCall[],
  requireExplicitArguments: boolean
): boolean {
  const ids = new Set<string>();
  for (const call of calls) {
    if (!call.id || ids.has(call.id) || !call.function.name.trim()) return false;
    const argsText = call.function.arguments.trim();
    const args = parseStreamToolArguments(requireExplicitArguments ? argsText : argsText || '{}');
    if (!args) return false;
    ids.add(call.id);
    call.function.arguments = JSON.stringify(args);
  }
  return true;
}

function isStructuredStreamPrelude(chunk: WireStreamChunk): boolean {
  const choices = chunk.choices ?? [];
  return (
    chunk.usage == null &&
    typeof chunk.end_turn !== 'boolean' &&
    Array.isArray(choices) &&
    choices.every(
      choice =>
        choice != null &&
        choice.message == null &&
        !rawFinishReason(choice.finish_reason) &&
        typeof choice.end_turn !== 'boolean' &&
        Object.entries(choice.delta ?? {}).every(
          ([field, value]) =>
            field === 'role' ||
            value == null ||
            value === '' ||
            (field === 'tool_calls' && Array.isArray(value) && value.length === 0)
        )
    )
  );
}

function rejectsStructuredOutput(error: unknown): boolean {
  if (!(error instanceof OpenAI.APIError)) return false;
  // Chat Completions SSE errors have no HTTP error status. Require the
  // explicit capability error code before treating an in-stream error as one.
  if (error.status === undefined) return error.code === 'unsupported_response_format';
  if (error.status !== 400 && error.status !== 422) return false;
  return (
    error.param === 'response_format' ||
    error.param?.startsWith('response_format.') === true ||
    error.code === 'unsupported_response_format' ||
    /(?:response[_ ]format|json_schema).{0,100}(?:unsupported|not supported|not recognized|unknown)|(?:unsupported|unknown).{0,100}(?:response[_ ]format|json_schema)/iu.test(
      error.message
    )
  );
}

export class LLMService {
  private client: OpenAI;
  private providerKey = 'default';
  private contextWindow?: number;
  private fallbackRoute?: LLMModelRoute;
  private compactTransportRevision = 0;
  private config: {
    model: string;
    fallbackModel: string;
    maxTokens: number;
    temperature: number;
    timeout: number;
    maxRetries: number;
    retryBaseDelay: number;
  };
  private consecutive529Errors = 0;
  private usingFallback = false;
  private lastRequestDiagnostics: LLMRequestDiagnostics;
  private readonly structuredOutputFallbackRoutes = new Set<string>();
  private usageObservers = new Set<(event: LLMUsageEvent) => void>();
  private providerRequestPreflight?: ProviderRequestPreflight;
  private effortContext: {
    preference: EffortPreference;
    protocol: ProviderProtocol;
    capability?: ReasoningCapability;
    fallbackCapability?: ReasoningCapability;
  };
  /** v0.2.25: injected resilience coordinator (optional — falls back to old withRetry if absent). */
  resilience?: import('./provider-resilience').ProviderResilienceCoordinator;

  constructor(config: LLMConfig) {
    // v0.2.25: disable SDK built-in retry (maxRetries=0). Orion Code owns retry policy.
    this.client = new OpenAI({
      apiKey: config.apiKey,
      baseURL: config.baseUrl,
      timeout: config.timeout ?? 60000,
      maxRetries: 0,
      dangerouslyAllowBrowser: true,
    });

    // Agent 内部控制参数，不由用户配置
    this.contextWindow = config.contextWindow;
    this.config = {
      model: config.model,
      fallbackModel: config.fallbackModel ?? '',
      maxTokens: config.maxOutputTokens ?? DEFAULT_MAX_TOKENS,
      temperature: DEFAULT_TEMPERATURE,
      timeout: config.timeout ?? 60000,
      maxRetries: DEFAULT_MAX_RETRIES,
      retryBaseDelay: DEFAULT_RETRY_DELAY,
    };
    this.effortContext = {
      preference: config.effortPreference ?? 'auto',
      protocol: config.providerProtocol ?? 'openai-completions',
      ...(config.reasoningCapability ? { capability: config.reasoningCapability } : {}),
      ...(config.fallbackReasoningCapability
        ? { fallbackCapability: config.fallbackReasoningCapability }
        : {}),
    };
    this.lastRequestDiagnostics = this.createRequestDiagnostics();
  }

  /** 是否正在使用 fallback model */
  isUsingFallback(): boolean {
    return this.usingFallback;
  }

  getLastRequestDiagnostics(): LLMRequestDiagnostics {
    return {
      ...this.lastRequestDiagnostics,
      retryErrorTypes: [...this.lastRequestDiagnostics.retryErrorTypes],
    };
  }

  /** Observe every successful provider call, including compact summaries. */
  subscribeUsage(observer: (event: LLMUsageEvent) => void): () => void {
    this.usageObservers.add(observer);
    return () => this.usageObservers.delete(observer);
  }

  /** Install a per-provider-attempt budget gate and return a scoped restore callback. */
  setProviderRequestPreflight(preflight?: ProviderRequestPreflight): () => void {
    const previous = this.providerRequestPreflight;
    this.providerRequestPreflight = preflight;
    return () => {
      if (this.providerRequestPreflight === preflight) this.providerRequestPreflight = previous;
    };
  }

  private async assertProviderRequestAllowed(
    operation: ProviderRequestPreflightContext['operation'],
    attempt: number,
    messages: Message[],
    model = this.config.model
  ): Promise<void> {
    if (!this.providerRequestPreflight) return;
    const decision = await this.providerRequestPreflight({
      operation,
      attempt,
      model,
      estimatedPromptTokens: estimateMessagesTokens(messages),
    });
    if (!decision.available) {
      throw new ProviderRequestPreflightError(
        decision.reason ?? 'Provider request rejected by token budget preflight.'
      );
    }
  }

  /** 触发 fallback */
  triggerFallback(): void {
    if (this.config.fallbackModel && !this.usingFallback) {
      this.usingFallback = true;
      this.config.model = this.config.fallbackModel;
      this.consecutive529Errors = 0;
    }
  }

  /** 重置为原始 model */
  resetToPrimary(): void {
    this.usingFallback = false;
    this.consecutive529Errors = 0;
  }

  /**
   * 非流式对话
   */
  async chat(
    messages: Message[],
    tools?: Tool[],
    options?: { abortSignal?: AbortSignal }
  ): Promise<LLMResponse> {
    throwIfAborted(options?.abortSignal);
    const requestDiagnostics = this.createRequestDiagnostics();
    this.lastRequestDiagnostics = requestDiagnostics;
    const modelSnapshot = this.createModelRequestSnapshot();
    let effort = modelSnapshot.primary.effort;
    // v0.2.25: Use resilience coordinator when available.
    let response: WireChatCompletion;
    try {
      if (this.resilience) {
        const result = await this.resilience.execute(
          {
            logicalRequestId: `chat-${Date.now()}`,
            operation: 'root_chat',
            providerKey: modelSnapshot.primary.providerKey,
            requestedModel: modelSnapshot.primary.model,
            fallbackModel: modelSnapshot.fallback?.model,
            fallbackProviderKey: modelSnapshot.fallback?.providerKey,
            abortSignal: options?.abortSignal,
          },
          async (attempt, signal, model = modelSnapshot.primary.model, _reporter, providerKey) => {
            throwIfAborted(signal);
            await this.assertProviderRequestAllowed('chat', attempt, messages, model);
            const route = this.requestRoute(modelSnapshot, model, providerKey);
            effort = route.effort;
            const params: Record<string, unknown> = {
              model,
              messages: this.toOpenAIMessages(messages),
              max_tokens: route.maxOutputTokens,
              temperature: this.config.temperature,
              ...buildProviderEffortParams(effort),
            };
            if (tools && tools.length > 0) params.tools = tools as ChatCompletionTool[];
            return {
              response: await withProviderDeadline(signal, this.config.timeout, attemptSignal =>
                route.client.chat.completions.create(
                  params as unknown as ChatCompletionCreateParams,
                  {
                    signal: attemptSignal,
                  }
                )
              ),
            };
          }
        );
        response = result.result as unknown as WireChatCompletion;
        this.applyResilienceDiagnostics(requestDiagnostics, result.diagnostics);
      } else {
        await this.assertProviderRequestAllowed('chat', 1, messages);
        const params: Record<string, unknown> = {
          model: this.config.model,
          messages: this.toOpenAIMessages(messages),
          max_tokens: this.config.maxTokens,
          temperature: this.config.temperature,
          ...buildProviderEffortParams(effort),
        };
        if (tools && tools.length > 0) params.tools = tools as ChatCompletionTool[];
        response = (await withProviderDeadline(options?.abortSignal, this.config.timeout, signal =>
          this.client.chat.completions.create(params as unknown as ChatCompletionCreateParams, {
            signal,
          })
        )) as unknown as WireChatCompletion;
      }
    } catch (error) {
      if (error instanceof ProviderRetryExhaustedError) {
        this.applyResilienceDiagnostics(requestDiagnostics, error.diagnostics);
        if (error.originalError instanceof ProviderRequestPreflightError) {
          throw error.originalError;
        }
        throw error;
      }
      // v0.2.25: ProviderRetryExhaustedError is a recoverable turn failure.
      if (error instanceof Error && error.name === 'ProviderRetryExhaustedError') throw error;
      if (error instanceof ProviderRequestPreflightError) throw error;
      if (isAbortError(error)) throw error;
      throw toLLMProviderError(error);
    }

    const choice = response.choices?.[0];
    const message = choice?.message;
    const content = message?.content ?? '';
    const toolCalls = message?.tool_calls?.map(tc => ({
      id: tc.id,
      type: 'function' as const,
      function: {
        name: tc.function.name,
        arguments: tc.function.arguments,
      },
    }));
    const usage = response.usage
      ? this.annotateEffortUsage(extractLLMUsage(response.usage, response, response.id), effort)
      : undefined;

    requestDiagnostics.finalModel = response.model ?? this.config.model;
    requestDiagnostics.usingFallback ||= this.usingFallback;
    this.lastRequestDiagnostics = {
      ...requestDiagnostics,
      retryErrorTypes: [...requestDiagnostics.retryErrorTypes],
    };

    if (usage) this.publishUsage(usage, response.model ?? this.config.model, 'chat');

    return {
      content,
      usage,
      model: response.model ?? this.config.model,
      ...readCompletionTermination(response),
      toolCalls,
    };
  }

  /**
   * 流式对话（带重试）
   */
  async chatStream(
    messages: Message[],
    callbacks?: StreamCallbacks | StreamCallback,
    tools?: Tool[],
    options?: StreamOptions
  ): Promise<LLMResponse> {
    const onChunk = typeof callbacks === 'function' ? callbacks : callbacks?.onChunk;
    const onThinking = typeof callbacks === 'object' ? callbacks?.onThinking : undefined;
    const onThinkingText = typeof callbacks === 'object' ? callbacks?.onThinkingText : undefined;
    const requestDiagnostics = this.createRequestDiagnostics();
    this.lastRequestDiagnostics = requestDiagnostics;
    const modelSnapshot = this.createModelRequestSnapshot();
    let visibleStreamText = '';

    const emitStreamText = (
      text: string,
      bufferForRecovery: boolean,
      reporter?: ProviderAttemptReporter
    ): void => {
      if (!text) return;
      reporter?.onTextDelta(text);
      if (bufferForRecovery) return;
      visibleStreamText += text;
      onChunk?.(text);
    };

    const finalizeStreamText = (attemptText: string, bufferForRecovery: boolean): string => {
      if (!bufferForRecovery) return attemptText;
      const suffix = attemptText.slice(visibleStreamText.length);
      if (suffix) {
        visibleStreamText += suffix;
        onChunk?.(suffix);
      }
      return visibleStreamText;
    };

    let incompleteAttempt: Pick<LLMResponse, 'model' | 'usage'> | undefined;
    const readAttempt = async (
      route: RequestModelRoute,
      model: string,
      attempt: number,
      signal?: AbortSignal,
      reporter?: ProviderAttemptReporter
    ) => {
      const params: Record<string, unknown> = {
        model,
        messages: this.toOpenAIMessages(messages),
        max_tokens: route.maxOutputTokens,
        temperature: this.config.temperature,
        stream: true,
        stream_options: { include_usage: true },
        ...buildProviderEffortParams(route.effort),
        ...(tools?.length ? { tools: tools as ChatCompletionTool[] } : {}),
      };
      const schema = options?.outputSchema;
      const routeKey =
        typeof schema === 'object' &&
        schema.type === 'object' &&
        route.effort.protocol === 'openai-completions'
          ? JSON.stringify([route.providerKey, model])
          : undefined;
      if (routeKey !== undefined && !this.structuredOutputFallbackRoutes.has(routeKey)) {
        params.response_format = {
          type: 'json_schema',
          json_schema: { name: 'orion_print_result', schema, strict: false },
        };
      }

      onThinking?.();
      const openStream = async () => {
        const opened = (await withProviderDeadline(signal, this.config.timeout, setupSignal =>
          route.client.chat.completions.create(params as unknown as ChatCompletionCreateParams, {
            signal: setupSignal,
            __streamClass: ChatCompletionSseStream,
          })
        )) as unknown as AsyncIterable<WireStreamChunk>;
        if (opened instanceof ChatCompletionSseStream) opened.setIdleTimeout(this.config.timeout);
        return opened;
      };
      const retryWithoutSchema = async (key: string, error: unknown) => {
        this.structuredOutputFallbackRoutes.add(key);
        delete params.response_format;
        throwIfAborted(signal);
        await this.assertProviderRequestAllowed('chat_stream', attempt + 1, messages, model);
        const diagnostic = diagnoseProviderError(error);
        requestDiagnostics.retryCount++;
        requestDiagnostics.retryErrorTypes.push(diagnostic.type);
        requestDiagnostics.lastRetryErrorType = diagnostic.type;
        requestDiagnostics.lastRetryStatus = diagnostic.status;
        return openStream();
      };
      let stream: AsyncIterable<WireStreamChunk> | undefined;
      let usedModel = model;
      let providerRequestId: string | undefined;
      async function* readStructuredStream(key: string): AsyncGenerator<WireStreamChunk> {
        let receivedModelData = false;
        try {
          stream = await openStream();
          for await (const chunk of stream) {
            receivedModelData ||= !isStructuredStreamPrelude(chunk);
            yield chunk;
          }
        } catch (error) {
          if (receivedModelData || !rejectsStructuredOutput(error)) throw error;
          // A role-only prelude can carry the rejected request's ID and model.
          providerRequestId = undefined;
          usedModel = model;
          stream = await retryWithoutSchema(key, error);
          yield* stream;
        }
      }
      const chunks =
        routeKey !== undefined && params.response_format
          ? readStructuredStream(routeKey)
          : (stream = await openStream());

      let content = '';
      let usage: LLMUsage | undefined;
      let providerFinishReason: string | undefined;
      let endTurn: boolean | undefined;
      const bufferForRecovery = visibleStreamText.length > 0;
      const toolCallsMap = new Map<number, PendingStreamToolCall>();
      let conflictingToolCallIds = false;
      let resetAfterToolStop = false;

      try {
        for await (const chunk of chunks) {
          throwIfAborted(signal);
          const choice = chunk.choices?.[0];
          const delta = choice?.delta;
          const message = choice?.message;
          const deltaText = delta?.content ?? '';
          const snapshotText = message?.content;
          // Keep the streamed prefix and emit only what a full message adds to it.
          const text =
            typeof snapshotText === 'string' && snapshotText.startsWith(content + deltaText)
              ? snapshotText.slice(content.length)
              : deltaText;
          if (text) {
            content += text;
            emitStreamText(text, bufferForRecovery, reporter);
          }
          if (delta?.reasoning_content) onThinkingText?.(delta.reasoning_content);

          const calls = delta?.tool_calls ?? message?.tool_calls ?? [];
          if (calls.length > 0) {
            reporter?.onToolCallDelta();
            if (process.env.ORION_CODE_DEBUG_TOOLS === 'true') {
              console.log('[DEBUG] Raw chunk:', JSON.stringify(chunk, null, 2));
            }
          }
          for (const [position, call] of calls.entries()) {
            const index = call.index ?? position;
            const previous = toolCallsMap.get(index);
            if (!delta?.tool_calls && !call.id && !previous) continue;
            const id = call.id ?? previous?.id;
            if (previous?.id !== undefined && id !== previous.id) {
              conflictingToolCallIds = true;
              continue;
            }
            const fragment = call.function?.arguments ?? '';
            // Some gateways use message frames for deltas. A full named call
            // in a message frame can also carry the authoritative snapshot.
            const snapshot =
              !delta?.tool_calls && call.function?.name && parseStreamToolArguments(fragment);
            toolCallsMap.set(index, {
              id,
              type: 'function',
              function: {
                name: call.function?.name || previous?.function.name || '',
                arguments: snapshot ? fragment : (previous?.function.arguments ?? '') + fragment,
              },
            });
          }

          if (chunk.usage) {
            usage = this.annotateEffortUsage(
              extractLLMUsage(chunk.usage, chunk, chunk.id ?? providerRequestId),
              route.effort
            );
          }
          providerRequestId = chunk.id ?? providerRequestId;
          usedModel = chunk.model ?? usedModel;
          endTurn = readEndTurn(chunk) ?? endTurn;
          const finish = rawFinishReason(choice?.finish_reason);
          if (finish) {
            providerFinishReason = finish;
            reporter?.onFinishReason(finish);
          }
        }
      } catch (error) {
        if (
          signal?.aborted ||
          !(stream instanceof ChatCompletionSseStream) ||
          !stream.wasBodyInterrupted
        ) {
          throw error;
        }

        const finishReason = normalizeFinishReason(providerFinishReason);
        resetAfterToolStop =
          finishReason === 'tool_calls' && endTurn !== true && toolCallsMap.size > 0;
        const receivedTerminalFrame =
          resetAfterToolStop ||
          finishReason === 'length' ||
          finishReason === 'content_filter' ||
          finishReason === 'incomplete' ||
          (finishReason === 'stop' &&
            endTurn !== false &&
            toolCallsMap.size === 0 &&
            hasVisibleAssistantText(content));
        if (!receivedTerminalFrame) {
          if (content && !providerFinishReason && endTurn !== true) {
            incompleteAttempt = { model: usedModel, usage };
          }
          throw error;
        }
        // A reset while reading optional usage leaves the received terminal frame intact.
        // Tool stops still need a complete batch with explicit IDs and arguments.
      }

      throwIfAborted(signal);
      const sawDoneEvent = stream instanceof ChatCompletionSseStream && stream.sawDoneEvent;
      let finishReason = normalizeFinishReason(providerFinishReason);
      // The retry replays the original request. It can extend already emitted
      // text only when it actually reproduces that prefix.
      const divergentReplay = bufferForRecovery && !content.startsWith(visibleStreamText);
      const toolCalls =
        divergentReplay ||
        finishReason === 'length' ||
        finishReason === 'content_filter' ||
        finishReason === 'incomplete'
          ? []
          : [...toolCallsMap.entries()]
              .sort(([a], [b]) => a - b)
              .map(([index, call]) => ({
                ...call,
                id: call.id ?? (resetAfterToolStop ? '' : 'call_' + index),
              }));
      if (
        (!providerFinishReason && endTurn !== true && !sawDoneEvent) ||
        (toolCalls.length > 0 && conflictingToolCallIds) ||
        !normalizeCompleteStreamToolCalls(toolCalls, resetAfterToolStop)
      ) {
        incompleteAttempt = { model: usedModel, usage };
        throw new ProviderStreamIncompleteError();
      }
      if (!providerFinishReason) reporter?.onFinishReason(sawDoneEvent ? '[DONE]' : 'end_turn');
      if (divergentReplay && finishReason !== 'content_filter') finishReason = 'incomplete';
      finishReason ??= toolCalls.length > 0 ? 'tool_calls' : 'stop';
      const response: LLMResponse = {
        content: divergentReplay
          ? visibleStreamText
          : finalizeStreamText(content, bufferForRecovery),
        model: usedModel,
        usage,
        finishReason,
        rawFinishReason:
          divergentReplay && finishReason === 'incomplete' ? undefined : providerFinishReason,
        endTurn: divergentReplay ? undefined : endTurn,
        toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
      };
      incompleteAttempt = undefined;
      if (usage) this.publishUsage(usage, usedModel, 'chat_stream');
      return {
        response,
        usage: usage
          ? {
              promptTokens: usage.promptTokens,
              completionTokens: usage.completionTokens,
              totalTokens: usage.promptTokens + usage.completionTokens,
            }
          : undefined,
        providerRequestId,
      };
    };

    const retryConfig: RetryConfig = {
      maxRetries: this.config.maxRetries,
      baseDelayMs: this.config.retryBaseDelay,
      maxDelayMs: 10000,
      maxRetryAfterMs: 60_000,
      abortSignal: options?.abortSignal,
      onRetry: (_attempt, error, delayMs) => {
        const diagnostic = diagnoseProviderError(error);
        requestDiagnostics.retryCount++;
        requestDiagnostics.retryDelayMs += delayMs;
        requestDiagnostics.retryErrorTypes.push(diagnostic.type);
        requestDiagnostics.lastRetryErrorType = diagnostic.type;
        requestDiagnostics.lastRetryStatus = diagnostic.status;

        // Provider overload/busy errors can often recover by retrying or using fallback.
        if (
          diagnostic.status === 529 ||
          diagnostic.type === 'provider_busy' ||
          diagnostic.type === 'rate_limit'
        ) {
          this.consecutive529Errors++;
          if (
            this.consecutive529Errors >= MAX_529_RETRIES &&
            this.config.fallbackModel &&
            !this.usingFallback
          ) {
            const originalModel = this.config.model;
            this.triggerFallback();
            if (this.config.model !== originalModel) {
              requestDiagnostics.fallbackTriggered = true;
              requestDiagnostics.fallbackFromModel = originalModel;
              requestDiagnostics.fallbackToModel = this.config.model;
            }
          }
        }
        requestDiagnostics.finalModel = this.config.model;
        requestDiagnostics.usingFallback = this.usingFallback;
      },
    };

    try {
      // v0.2.26: Use resilience coordinator when available for streaming too.
      if (this.resilience) {
        const streamResult = await this.resilience.execute(
          {
            logicalRequestId: `stream-${Date.now()}`,
            operation: 'root_chat_stream',
            providerKey: modelSnapshot.primary.providerKey,
            requestedModel: modelSnapshot.primary.model,
            fallbackModel: modelSnapshot.fallback?.model,
            fallbackProviderKey: modelSnapshot.fallback?.providerKey,
            abortSignal: options?.abortSignal,
          },
          async (
            attempt: number,
            signal?: AbortSignal,
            model = modelSnapshot.primary.model,
            reporter?: ProviderAttemptReporter,
            providerKey?: string
          ) => {
            throwIfAborted(signal);
            await this.assertProviderRequestAllowed('chat_stream', attempt, messages, model);
            const route = this.requestRoute(modelSnapshot, model, providerKey);

            return withProviderSignal(signal, attemptSignal =>
              readAttempt(route, model, attempt, attemptSignal, reporter)
            );
          }
        );

        // Unpack resilience result
        const response: LLMResponse = streamResult.result;
        this.applyResilienceDiagnostics(requestDiagnostics, streamResult.diagnostics);
        this.consecutive529Errors = 0;
        requestDiagnostics.finalModel = response.model;
        this.lastRequestDiagnostics = {
          ...requestDiagnostics,
          retryErrorTypes: [...requestDiagnostics.retryErrorTypes],
        };
        return response;
      }

      // Legacy path: without resilience coordinator
      else {
        const response = await withRetry(async attempt => {
          throwIfAborted(options?.abortSignal);
          await this.assertProviderRequestAllowed('chat_stream', attempt, messages);
          const route =
            this.usingFallback && modelSnapshot.fallback
              ? modelSnapshot.fallback
              : this.requestRoute(modelSnapshot, this.config.model);

          const { response } = await withProviderSignal(options?.abortSignal, signal =>
            readAttempt(route, this.config.model, attempt, signal)
          );
          this.consecutive529Errors = 0;
          return response;
        }, retryConfig);
        requestDiagnostics.finalModel = response.model;
        requestDiagnostics.usingFallback = this.usingFallback;
        this.lastRequestDiagnostics = {
          ...requestDiagnostics,
          retryErrorTypes: [...requestDiagnostics.retryErrorTypes],
        };
        return response;
      } // end legacy else branch
    } catch (error) {
      if (error instanceof ProviderRetryExhaustedError) {
        this.applyResilienceDiagnostics(requestDiagnostics, error.diagnostics);
      }
      requestDiagnostics.finalModel = incompleteAttempt?.model ?? this.config.model;
      requestDiagnostics.usingFallback = this.usingFallback;
      this.lastRequestDiagnostics = {
        ...requestDiagnostics,
        retryErrorTypes: [...requestDiagnostics.retryErrorTypes],
      };
      throwIfAborted(options?.abortSignal);
      if (
        error instanceof ProviderRetryExhaustedError &&
        error.originalError instanceof ProviderRequestPreflightError
      ) {
        throw error.originalError;
      }
      if (isAbortError(error)) throw error;
      if (error instanceof ProviderRequestPreflightError) throw error;
      const cause =
        error instanceof ProviderRetryExhaustedError ? (error.originalError ?? error) : error;
      // A retry can fail before producing another stream. Keep the incomplete
      // attempt's visible output even if the last provider error has changed.
      if (incompleteAttempt) {
        const { model, usage } = incompleteAttempt;
        if (usage) this.publishUsage(usage, model, 'chat_stream');
        return { content: visibleStreamText, model, usage, finishReason: 'incomplete' };
      }
      throw toLLMProviderError(cause);
    }
  }

  private publishUsage(
    usage: LLMUsage,
    model: string,
    operation: LLMUsageEvent['operation']
  ): void {
    for (const observer of this.usageObservers) {
      try {
        observer({ usage, model, operation });
      } catch {
        // Telemetry/accounting observers must not fail the model request.
      }
    }
  }

  /**
   * 带工具调用的 agentic 循环
   */
  async chatWithTools(
    messages: Message[],
    tools: Tool[],
    toolExecutor: (name: string, args: Record<string, unknown>) => Promise<string>,
    callbacks?: StreamCallbacks,
    maxIterations = 10
  ): Promise<LLMResponse> {
    let iteration = 0;

    while (iteration < maxIterations) {
      iteration++;

      const response = await this.chatStream(
        messages,
        {
          onChunk: callbacks?.onChunk,
          onThinking: iteration === 1 ? callbacks?.onThinking : undefined,
          onThinkingText: callbacks?.onThinkingText,
        },
        tools
      );

      const assistantMsg: Message = {
        role: 'assistant',
        content: response.content,
      };
      if (response.toolCalls) {
        assistantMsg.tool_calls = response.toolCalls;
      }
      messages.push(assistantMsg);

      if (response.toolCalls && response.toolCalls.length > 0) {
        for (const tc of response.toolCalls) {
          let args: Record<string, unknown>;
          try {
            args = JSON.parse(tc.function.arguments);
          } catch {
            // Malformed JSON arguments from LLM — use empty object as fallback.
            args = {};
          }
          const result = await toolExecutor(tc.function.name, args);
          messages.push({
            role: 'tool',
            content: result,
            tool_call_id: tc.id,
          });
        }
        continue;
      }

      return response;
    }

    return {
      content: '达到了最大执行步数限制，未能完成。请简化任务。',
      model: this.config.model,
    };
  }

  /**
   * 切换模型
   */
  setModel(model: string): void {
    if (model !== this.config.model) this.compactTransportRevision++;
    this.config.model = model;
  }

  /** Replace the active provider transport after a validated profile switch. */
  setProviderClient(client: OpenAI): void {
    if (client !== this.client) this.compactTransportRevision++;
    this.client = client;
    this.consecutive529Errors = 0;
    this.usingFallback = false;
    this.lastRequestDiagnostics = this.createRequestDiagnostics();
  }

  /** Apply a resolved registry profile and its fallback for the next logical request. */
  setModelRoutes(
    primary: LLMModelRoute,
    fallback: LLMModelRoute | undefined,
    preference: EffortPreference
  ): void {
    this.setEffortContext({
      preference,
      protocol: primary.protocol,
      capability: primary.reasoningCapability,
      fallbackCapability: fallback?.reasoningCapability,
    });
    if (
      primary.client !== this.client ||
      primary.model !== this.config.model ||
      primary.contextWindow !== this.contextWindow ||
      primary.maxOutputTokens !== this.config.maxTokens
    ) {
      this.compactTransportRevision++;
    }
    this.client = primary.client;
    this.providerKey = primary.providerKey;
    this.contextWindow = primary.contextWindow;
    this.config.model = primary.model;
    this.config.maxTokens = primary.maxOutputTokens;
    this.config.fallbackModel = fallback?.model ?? '';
    this.fallbackRoute = fallback;
    this.resetToPrimary();
    this.lastRequestDiagnostics = this.createRequestDiagnostics();
  }

  /** Capture the current model and auth transport for one opportunistic summary.
   * This path has its own timing, no model retry or fallback, and no turn budget. */
  captureCompactSummaryTransport(gate: ProviderRequestGate): CompactSummaryTransport {
    const client = this.client;
    const model = this.config.model;
    const maxTokens = Math.min(this.config.maxTokens, 768);
    const providerKey = this.providerKey;
    const revision = this.compactTransportRevision;
    return {
      revision,
      llm: {
        chat: async (messages, _tools, options) => {
          const signal = options?.abortSignal;
          signal?.throwIfAborted();
          if (revision !== this.compactTransportRevision || model !== this.config.model) {
            throw new Error('Compact summary provider changed.');
          }
          const lease = gate.tryAcquireSpeculative(providerKey);
          if (!lease) throw new Error('No idle provider slot for compact summary.');
          try {
            const response = (await withProviderSignal(signal, attemptSignal =>
              client.chat.completions.create(
                { model, messages: this.toOpenAIMessages(messages), max_tokens: maxTokens },
                { signal: attemptSignal, timeout: 8_000, maxRetries: 0 }
              )
            )) as unknown as WireChatCompletion;
            signal?.throwIfAborted();
            if (revision !== this.compactTransportRevision || model !== this.config.model) {
              throw new Error('Compact summary provider changed.');
            }
            const usage = response.usage
              ? extractLLMUsage(response.usage, response, response.id)
              : undefined;
            if (usage) this.publishUsage(usage, response.model ?? model, 'compact_summary');
            return {
              content: response.choices?.[0]?.message?.content ?? '',
              model,
              usage,
              ...readCompletionTermination(response),
            };
          } finally {
            lease.release();
          }
        },
      },
    };
  }

  setEffortContext(input: {
    preference: EffortPreference;
    protocol: ProviderProtocol;
    capability?: ReasoningCapability;
    fallbackCapability?: ReasoningCapability;
  }): ResolvedEffort {
    const resolved = resolveEffort({ session: input.preference, capability: input.capability });
    if (input.preference !== 'auto' && !resolved.supported) {
      throw new Error(resolved.warning ?? 'Effort is not supported by the active profile.');
    }
    this.effortContext = {
      preference: input.preference,
      protocol: input.protocol,
      ...(input.capability
        ? {
            capability: {
              ...input.capability,
              supportedLevels: [...input.capability.supportedLevels],
            },
          }
        : {}),
      ...(input.fallbackCapability
        ? {
            fallbackCapability: {
              ...input.fallbackCapability,
              supportedLevels: [...input.fallbackCapability.supportedLevels],
            },
          }
        : {}),
    };
    return resolved;
  }

  getResolvedEffort(): ResolvedEffort {
    return resolveEffort({
      session: this.effortContext.preference,
      capability: this.effortContext.capability,
    });
  }

  /**
   * 获取当前模型
   */
  getModel(): string {
    return this.config.model;
  }

  /** Maximum completion tokens requested from the provider for each call. */
  getMaxTokens(): number {
    return this.config.maxTokens;
  }

  getContextWindow(): number | undefined {
    return this.contextWindow;
  }

  /**
   * 获取当前配置摘要
   */
  getConfigSummary(): Record<string, string> {
    return {
      model: this.config.model,
      fallback: this.config.fallbackModel || '(none)',
      maxTokens: String(this.config.maxTokens),
      temperature: String(this.config.temperature),
      timeout: String(this.config.timeout),
      maxRetries: String(this.config.maxRetries),
    };
  }

  // ---- Internal ----

  private createModelRequestSnapshot(): {
    primary: RequestModelRoute;
    fallback?: RequestModelRoute;
  } {
    const preference = this.effortContext.preference;
    const primaryCapability = this.effortContext.capability
      ? {
          ...this.effortContext.capability,
          supportedLevels: [...this.effortContext.capability.supportedLevels],
        }
      : undefined;
    const fallbackCapability = this.effortContext.fallbackCapability
      ? {
          ...this.effortContext.fallbackCapability,
          supportedLevels: [...this.effortContext.fallbackCapability.supportedLevels],
        }
      : undefined;
    const primary = {
      model: this.config.model,
      providerKey: this.providerKey,
      client: this.client,
      maxOutputTokens: this.config.maxTokens,
      effort: {
        protocol: this.effortContext.protocol,
        capability: primaryCapability,
        resolved: resolveEffort({ session: preference, capability: primaryCapability }),
      },
    };
    if (!this.config.fallbackModel) return { primary };
    return {
      primary,
      fallback: {
        model: this.config.fallbackModel,
        providerKey: this.fallbackRoute?.providerKey ?? this.providerKey,
        client: this.fallbackRoute?.client ?? this.client,
        maxOutputTokens: this.fallbackRoute?.maxOutputTokens ?? this.config.maxTokens,
        effort: {
          protocol: this.fallbackRoute?.protocol ?? this.effortContext.protocol,
          capability: fallbackCapability,
          resolved: resolveEffort({ session: preference, capability: fallbackCapability }),
        },
      },
    };
  }

  private requestRoute(
    snapshot: ReturnType<LLMService['createModelRequestSnapshot']>,
    model: string,
    providerKey = snapshot.primary.providerKey
  ): RequestModelRoute {
    const { primary, fallback } = snapshot;
    return fallback?.model === model &&
      (model !== primary.model || providerKey !== primary.providerKey)
      ? fallback
      : primary;
  }

  private annotateEffortUsage(usage: LLMUsage, snapshot: ProviderEffortSnapshot): LLMUsage {
    return {
      ...usage,
      effortRequested: snapshot.resolved.requested,
      ...(snapshot.resolved.effective ? { effortEffective: snapshot.resolved.effective } : {}),
      effortSource: snapshot.resolved.source,
      providerProtocol: snapshot.protocol,
    };
  }

  private createRequestDiagnostics(): LLMRequestDiagnostics {
    return {
      retryCount: 0,
      retryDelayMs: 0,
      retryErrorTypes: [],
      fallbackTriggered: false,
      finalModel: this.config.model,
      usingFallback: this.usingFallback,
      recoveryCount: 0,
      unknownBilledAttemptCount: 0,
      usageConfidence: 'unknown',
    };
  }

  private applyResilienceDiagnostics(
    target: LLMRequestDiagnostics,
    diagnostics: ProviderRequestDiagnosticsV2
  ): void {
    const retriedAttempts = diagnostics.attempts.filter(attempt => attempt.backoffMs !== undefined);
    const lastRetriedAttempt = retriedAttempts[retriedAttempts.length - 1];

    target.retryCount += diagnostics.retryCount;
    target.recoveryCount += diagnostics.recoveryCount;
    target.unknownBilledAttemptCount += diagnostics.unknownBilledAttemptCount;
    if (diagnostics.usageConfidence === 'partial' || target.usageConfidence === 'partial') {
      target.usageConfidence = 'partial';
    } else if (diagnostics.usageConfidence === 'exact') {
      target.usageConfidence = 'exact';
    }
    target.retryDelayMs += diagnostics.totalBackoffMs;
    target.retryErrorTypes.push(
      ...retriedAttempts.map(attempt => providerErrorTypeForFailureKind(attempt.failureKind))
    );
    if (lastRetriedAttempt) {
      target.lastRetryErrorType = providerErrorTypeForFailureKind(lastRetriedAttempt.failureKind);
      target.lastRetryStatus = lastRetriedAttempt.status;
    }

    const primary = diagnostics.attempts[0];
    const fallback =
      diagnostics.fallbackCount > 0
        ? diagnostics.attempts.find(
            attempt =>
              attempt.model !== primary?.model || attempt.providerKey !== primary?.providerKey
          )
        : undefined;
    if (diagnostics.fallbackCount > 0) {
      target.fallbackTriggered = true;
      target.fallbackFromModel = diagnostics.requestedModel;
      target.fallbackToModel = fallback?.model;
      target.fallbackFromProvider = primary?.providerKey;
      target.fallbackToProvider = fallback?.providerKey;
    }

    target.finalModel = diagnostics.finalModel ?? target.finalModel;
    target.finalProvider = diagnostics.attempts.at(-1)?.providerKey;
    this.usingFallback =
      Boolean(fallback) ||
      (diagnostics.fallbackCount > 0 &&
        Boolean(diagnostics.finalModel && diagnostics.finalModel !== diagnostics.requestedModel));
    target.usingFallback = this.usingFallback;
  }

  /** 转换为 OpenAI SDK 消息格式 */
  private toOpenAIMessages(messages: Message[]): ChatCompletionMessageParam[] {
    assertToolCallGroups(messages);
    return messages.map(msg => {
      if (msg.role === 'tool') {
        return {
          role: 'tool',
          content: msg.content,
          tool_call_id: msg.tool_call_id ?? '',
        } as ChatCompletionMessageParam;
      }
      if (msg.tool_calls && msg.tool_calls.length > 0) {
        return {
          role: 'assistant',
          content: msg.content,
          tool_calls: msg.tool_calls.map(tc => ({
            id: tc.id,
            type: 'function' as const,
            function: {
              name: tc.function.name,
              arguments: tc.function.arguments,
            },
          })),
        } as ChatCompletionMessageParam;
      }
      // Apply cache control for providers that support it (Anthropic via OpenAI-compatible API).
      // Converts content to content array format with cache_control block appended.
      if (msg.cacheControl?.type === 'ephemeral' && msg.content) {
        return {
          role: msg.role,
          content: [
            { type: 'text', text: msg.content },
            { type: 'text', text: '', cache_control: { type: 'ephemeral' } },
          ],
        } as unknown as ChatCompletionMessageParam;
      }
      return {
        role: msg.role,
        content: msg.content,
      } as ChatCompletionMessageParam;
    });
  }
}
