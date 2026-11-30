/**
 * Orion Code - global configuration management.
 *
 * Config stored in ~/.orion-code/orion.yaml
 * ORION_CODE_CONFIG_DIR selects an isolated configuration root.
 */

import { existsSync, readFileSync } from 'fs';
import { CORE_SCHEMA, load as loadYaml, dump as dumpYaml, YAMLException } from 'js-yaml';
import { randomBytes } from 'crypto';
import { join } from 'path';
import { ensureConfigDir, getGlobalConfigPath, getConfigDir } from './config-dir';
import { atomicWriteFileSync } from './atomic-write';
import { withFileLockSync } from './file-lock';
import type { ModelPricing } from '../core/cost-tracker';
import { isEffortPreference, type EffortPreference } from './effort';
import { buildRegistry, type ModelRegistryConfig } from './model-registry';

// ============================================================================
// 类型定义
// ============================================================================

/** 项目级配置 */
export interface ProjectConfig {
  /** 允许的工具列表 */
  allowedTools?: string[];
  /**
   * Bounded project guidance for semantic compaction. This can influence
   * emphasis, but it cannot override tool protocol, safety, or acceptance
   * evidence invariants.
   */
  compactInstructions?: string;
  /**
   * Project-level sandbox override, shallow-merged on top of `GlobalConfig.sandbox`.
   * Absent keys inherit the global value; the effective default is `profile: 'none'`.
   */
  sandbox?: SandboxConfig;
  /** 最后会话 ID */
  lastSessionId?: string;
  /** 最后使用的模型 */
  lastModel?: string;
  /** 是否已接受信任对话框 */
  hasTrustDialogAccepted?: boolean;
  /** Project default reasoning effort. */
  defaultEffort?: EffortPreference;
}

/** How to handle tool permission checks that request interactive confirmation. */
export type ToolConfirmationPolicy = 'ask' | 'allow' | 'deny';

/**
 * OS-level isolation requested for shell command execution.
 * `none` is the default and reproduces pre-sandbox behaviour exactly.
 */
export type SandboxProfile = 'none' | 'read-only' | 'workspace-write';

/** Concrete mechanism used to deliver a {@link SandboxProfile}. */
export type SandboxBackend = 'seatbelt' | 'bubblewrap' | 'docker';

/**
 * Sandbox settings. Valid at global scope and, as an override, per project.
 * See `src/tools/sandbox.ts` for the full contract (probing, fail-closed
 * behaviour and backend selection).
 */
export interface SandboxConfig {
  /** Defaults to `none`. Unknown values fail closed instead of downgrading. */
  profile?: SandboxProfile;
  /** Force a backend instead of auto-selecting the first available one. */
  backend?: SandboxBackend | 'auto';
  /** Allow outbound network. Defaults to false for every non-`none` profile. */
  allowNetwork?: boolean;
  /** Extra writable roots for `workspace-write`, beyond the cwd and temp dir. */
  writableRoots?: string[];
  /** Container image; required by (and only used for) the `docker` backend. */
  image?: string;
}

/** Runtime-only UI renderer selection. TUI is the product default; Terminal is the technical fallback. */
export type UIRenderer = 'terminal' | 'tui';

/** How UI permission prompts should be handled. */
export type UIConfirmationMode = 'config' | 'interactive';

/** Stable TUI theme ids. Orion Pixel is the product default from v0.1.7. */
export type TuiThemePreference = 'orion-pixel' | 'classic' | 'high-contrast' | 'auto';
export type TuiMotionPreference = 'full' | 'reduced' | 'off';
export type TuiStatusItem =
  | 'mode'
  | 'goal'
  | 'model'
  | 'effort'
  | 'context'
  | 'permission'
  | 'queue'
  | 'activity';

/** Semantic keymap actions. Raw escape sequences are deliberately unsupported. */
export type TuiKeymapAction =
  | 'submit'
  | 'queue'
  | 'interrupt'
  | 'history-search'
  | 'external-editor'
  | 'transcript'
  | 'redraw'
  | 'exit';

/** UI configuration that is safe to persist globally. */
export interface UIConfig {
  /** Runtime-only renderer override; rejected in persisted orion.yaml. */
  renderer?: UIRenderer;
  /** Whether confirmations are handled by config fallback or interactive UI. */
  confirmations?: UIConfirmationMode;
  /** Product theme. Existing configs without this field receive Orion Pixel. */
  theme?: TuiThemePreference;
  /** Motion policy for bounded terminal animations. */
  motion?: TuiMotionPreference;
  /** Show the Orion pixel hunter when space permits. */
  mascot?: boolean;
  /** Ordered, renderer-owned status items. */
  statusLine?: TuiStatusItem[];
  /** Optional semantic key bindings; invalid/conflicting bindings are ignored. */
  keymap?: Partial<Record<TuiKeymapAction, string[]>>;
}

/** Remote MCP service used by the built-in web_search tool. */
export interface WebSearchMcpConfig {
  /** Provider profile id. Use "auto" or omit to infer from apiBaseUrl/model. */
  provider?: string;
  /** Streamable HTTP MCP endpoint. */
  endpoint?: string;
  /** API key for the WebSearch MCP service. */
  apiKey?: string;
  /** Optional tool name override when the MCP exposes multiple tools. */
  toolName?: string;
  /** Request timeout in milliseconds. */
  timeoutMs?: number;
  /** How to apply apiKey. Defaults to bearer Authorization. */
  authType?: 'bearer' | 'header' | 'query' | 'none';
  /** Header name for authType "bearer" or "header". Defaults to Authorization. */
  apiKeyHeader?: string;
  /** Query parameter name for authType "query". */
  apiKeyQueryParam?: string;
  /** Extra HTTP headers for the MCP endpoint. */
  headers?: Record<string, string>;
}

/** Additional skills roots loaded at startup. */
export interface SkillsConfig {
  /** Paths to skill roots or direct skill directories. */
  paths?: string[];
}

/** Agent-loop guardrails. Defaults remain internal, these fields only override them. */
export interface AgentLoopBudgetConfig {
  /** Maximum LLM requests allowed for one user turn. */
  maxLlmRequestsPerUserTurn?: number;
  /** Maximum tool calls allowed for one user turn. */
  maxToolCallsPerUserTurn?: number;
  /** Consecutive single read-only tool turns before injecting a batch_read hint. */
  maxReadOnlyFragmentation?: number;
  /** Shared tool-output compression allowance; bounded per-result recovery previews remain. */
  maxModelVisibleToolBytes?: number;
}

export interface AgentLoopConfig {
  /** Optional budget overrides. Orion Code may still raise defaults for complex tasks. */
  budget?: AgentLoopBudgetConfig;
  /** Whether an explicitly created Goal may schedule another turn without user input. */
  continuation?: 'agent' | 'manual';
  /** Total bounds for newly created Goals; persisted Goal budgets survive restart/resume. */
  goalBudget?: { maxTokens?: number; maxElapsedMs?: number };
}

/** Subagent mode: whether the `subtask` capability is exposed to the root Agent. */
export type SubagentMode = 'off' | 'explicit' | 'auto';

/** Built-in subagent roles exposed to the root Agent. */
export type SubagentRole = 'research' | 'review' | 'test-investigate';

/**
 * User-facing subagent configuration (all fields optional; missing fields fall
 * back to runtime defaults). The runtime resolves and clamps this to a full
 * {@link SubagentConfig} at startup.
 */
export interface SubagentUserConfig {
  mode?: SubagentMode;
  maxParallel?: number;
  maxTasksPerTurn?: number;
  maxTurnsPerTask?: number;
  maxModelRequestsPerTask?: number;
  maxModelRequestsPerTurn?: number;
  maxToolCallsPerTask?: number;
  timeoutMs?: number;
  roles?: SubagentRole[];
}

/** Cost-accounting configuration. Rates are USD per one million tokens. */
export interface CostConfig {
  /** Per-model overrides for providers that do not return billed cost. */
  modelPricing?: Record<string, ModelPricing>;
  /** Fallback for unknown models. Omit to use Orion Code's conservative estimate. */
  defaultPricing?: ModelPricing;
}

/**
 * 全局配置 — 用户只需关注少量核心项
 * maxTokens/temperature/retries 等由 Agent 智能控制
 */
export interface GlobalConfig extends Partial<ModelRegistryConfig> {
  /** Persisted configuration schema version, optional in a minimal new profile. */
  schemaVersion?: number;
  /** 默认模型 */
  defaultModel: string;
  /** 备用模型（主模型过载时自动切换） */
  fallbackModel?: string;
  /** Tool confirmation fallback while the current CLI cannot show prompts. */
  toolConfirmation?: ToolConfirmationPolicy;
  /** Machine-wide tool permission rules applied to every project. */
  allowedTools?: string[];
  /** Global default reasoning effort. */
  defaultEffort?: EffortPreference;
  /** WebSearch MCP configuration. */
  webSearch?: WebSearchMcpConfig;
  /** Terminal UI configuration. */
  ui?: UIConfig;
  /** Additional user-managed skills roots. */
  skills?: SkillsConfig;
  /** Agent-loop guardrails. */
  agentLoop?: AgentLoopConfig;
  /** Read-only subagent runtime configuration (v0.2.20 beta). */
  subagents?: SubagentUserConfig;
  /** Cost-accounting overrides for custom or routed models. */
  cost?: CostConfig;
  /** OS-level sandbox for shell execution. Defaults to `{ profile: 'none' }`. */
  sandbox?: SandboxConfig;

  // ---- 内部标识 ----
  userId?: string;
  firstStartTime?: string;

  // ---- 项目配置 ----
  projects?: Record<string, ProjectConfig>;
}

// ============================================================================
// 默认配置
// ============================================================================

const DEFAULT_CONFIG: GlobalConfig = {
  schemaVersion: 1,
  defaultModel: 'gpt-4o',
  toolConfirmation: 'allow',
};

const CONFIG_SCHEMA_VERSION = 1;

/** A parsed canonical v0.4 configuration document. Unknown fields are rejected. */
export type GlobalConfigDocument = Record<string, unknown>;

/** Safe field/position diagnostics, never YAML source lines or configuration values. */
export class GlobalConfigDocumentValidationError extends Error {
  constructor(
    readonly field: string,
    readonly configPath?: string
  ) {
    super(`Invalid Orion configuration field: ${field}${configPath ? ` in ${configPath}` : ''}`);
    this.name = 'GlobalConfigDocumentValidationError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function invalidField(field: string): never {
  throw new GlobalConfigDocumentValidationError(field);
}

function validateKnownKeys(
  record: Record<string, unknown>,
  keys: readonly string[],
  field = ''
): void {
  for (const key of Object.keys(record)) {
    if (!keys.includes(key)) {
      // Unknown keys can themselves contain secrets. Only display identifier-like names.
      const safeKey = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/u.test(key) ? key : '$unknown';
      invalidField(field ? `${field}.${safeKey}` : safeKey);
    }
  }
}

function validateDocumentTree(
  value: unknown,
  ancestors = new Set<object>(),
  depth = 0,
  budget = { remaining: 20_000 }
): void {
  if (--budget.remaining < 0) invalidField('$size');
  if (depth > 100) invalidField('$depth');
  if (typeof value === 'number' && !Number.isFinite(value)) invalidField('$number');
  if (value === null || typeof value !== 'object') return;
  if (ancestors.has(value)) invalidField('$cycle');
  if (
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) !== Object.prototype &&
    Object.getPrototypeOf(value) !== null
  ) {
    invalidField('$type');
  }
  ancestors.add(value);
  for (const child of Object.values(value))
    validateDocumentTree(child, ancestors, depth + 1, budget);
  ancestors.delete(value);
}

function validateOptionalString(
  record: Record<string, unknown>,
  key: string,
  field: string,
  allowEmpty = true
): void {
  const value = record[key];
  if (value === undefined) return;
  if (typeof value !== 'string' || (!allowEmpty && value.trim().length === 0)) invalidField(field);
}

function validateOptionalStringArray(
  record: Record<string, unknown>,
  key: string,
  field: string
): void {
  const value = record[key];
  if (value === undefined) return;
  if (!Array.isArray(value) || !value.every(item => typeof item === 'string')) invalidField(field);
}

function validateOptionalBoolean(
  record: Record<string, unknown>,
  key: string,
  field: string
): void {
  const value = record[key];
  if (value !== undefined && typeof value !== 'boolean') invalidField(field);
}

function validateOptionalPositiveInteger(
  record: Record<string, unknown>,
  key: string,
  field: string
): void {
  const value = record[key];
  if (value !== undefined && (!Number.isSafeInteger(value) || Number(value) <= 0)) {
    invalidField(field);
  }
}

function validateSandboxDocument(value: unknown, field: string): void {
  if (value === undefined) return;
  if (!isRecord(value)) invalidField(field);
  validateKnownKeys(value, ['profile', 'backend', 'allowNetwork', 'writableRoots', 'image'], field);
  if (
    value.profile !== undefined &&
    value.profile !== 'none' &&
    value.profile !== 'read-only' &&
    value.profile !== 'workspace-write'
  ) {
    invalidField(`${field}.profile`);
  }
  if (
    value.backend !== undefined &&
    value.backend !== 'auto' &&
    value.backend !== 'seatbelt' &&
    value.backend !== 'bubblewrap' &&
    value.backend !== 'docker'
  ) {
    invalidField(`${field}.backend`);
  }
  validateOptionalBoolean(value, 'allowNetwork', `${field}.allowNetwork`);
  validateOptionalStringArray(value, 'writableRoots', `${field}.writableRoots`);
  validateOptionalString(value, 'image', `${field}.image`);
}

function validateProjectDocument(value: unknown): void {
  if (!isRecord(value)) invalidField('projects.*');
  validateKnownKeys(
    value,
    [
      'allowedTools',
      'compactInstructions',
      'sandbox',
      'lastSessionId',
      'lastModel',
      'hasTrustDialogAccepted',
      'defaultEffort',
    ],
    'projects.*'
  );
  validateOptionalStringArray(value, 'allowedTools', 'projects.*.allowedTools');
  validateOptionalString(value, 'compactInstructions', 'projects.*.compactInstructions');
  validateSandboxDocument(value.sandbox, 'projects.*.sandbox');
  validateOptionalString(value, 'lastSessionId', 'projects.*.lastSessionId');
  validateOptionalString(value, 'lastModel', 'projects.*.lastModel');
  validateOptionalBoolean(value, 'hasTrustDialogAccepted', 'projects.*.hasTrustDialogAccepted');
  if (value.defaultEffort !== undefined && !isEffortPreference(value.defaultEffort)) {
    invalidField('projects.*.defaultEffort');
  }
}

function validatePricing(value: unknown, field: string): void {
  if (!isRecord(value)) invalidField(field);
  validateKnownKeys(value, ['input', 'output', 'cachedInput'], field);
  for (const key of ['input', 'output'] as const) {
    if (typeof value[key] !== 'number' || !Number.isFinite(value[key]) || value[key] < 0) {
      invalidField(`${field}.${key}`);
    }
  }
  if (
    value.cachedInput !== undefined &&
    (typeof value.cachedInput !== 'number' ||
      !Number.isFinite(value.cachedInput) ||
      value.cachedInput < 0)
  ) {
    invalidField(`${field}.cachedInput`);
  }
}

/**
 * Validate the v0.4 schema without silently normalizing misspelled or retired fields.
 */
export function validateGlobalConfigDocumentStrict(
  value: unknown
): asserts value is GlobalConfigDocument {
  if (!isRecord(value)) invalidField('$');
  validateDocumentTree(value);
  validateKnownKeys(value, [
    'schemaVersion',
    'providers',
    'models',
    'defaultModel',
    'fallbackModel',
    'toolConfirmation',
    'allowedTools',
    'defaultEffort',
    'webSearch',
    'ui',
    'skills',
    'agentLoop',
    'subagents',
    'cost',
    'sandbox',
    'userId',
    'firstStartTime',
    'projects',
  ]);
  if (value.schemaVersion !== undefined && value.schemaVersion !== CONFIG_SCHEMA_VERSION) {
    invalidField('schemaVersion');
  }

  validateOptionalString(value, 'defaultModel', 'defaultModel', false);
  validateOptionalString(value, 'fallbackModel', 'fallbackModel', false);
  validateOptionalString(value, 'userId', 'userId', false);
  validateOptionalString(value, 'firstStartTime', 'firstStartTime', false);
  validateOptionalStringArray(value, 'allowedTools', 'allowedTools');
  if (
    value.toolConfirmation !== undefined &&
    value.toolConfirmation !== 'ask' &&
    value.toolConfirmation !== 'allow' &&
    value.toolConfirmation !== 'deny'
  ) {
    invalidField('toolConfirmation');
  }
  if (value.defaultEffort !== undefined && !isEffortPreference(value.defaultEffort)) {
    invalidField('defaultEffort');
  }
  validateSandboxDocument(value.sandbox, 'sandbox');

  if (value.projects !== undefined) {
    if (!isRecord(value.projects)) invalidField('projects');
    for (const project of Object.values(value.projects)) validateProjectDocument(project);
  }

  if (value.ui !== undefined) {
    if (!isRecord(value.ui)) invalidField('ui');
    validateKnownKeys(
      value.ui,
      ['confirmations', 'theme', 'motion', 'mascot', 'statusLine', 'keymap'],
      'ui'
    );
    const { confirmations, theme, motion } = value.ui;
    if (
      confirmations !== undefined &&
      confirmations !== 'config' &&
      confirmations !== 'interactive'
    ) {
      invalidField('ui.confirmations');
    }
    if (theme !== undefined && !TUI_THEME_PREFERENCES.has(theme as TuiThemePreference)) {
      invalidField('ui.theme');
    }
    if (motion !== undefined && !TUI_MOTION_PREFERENCES.has(motion as TuiMotionPreference)) {
      invalidField('ui.motion');
    }
    validateOptionalBoolean(value.ui, 'mascot', 'ui.mascot');
    validateOptionalStringArray(value.ui, 'statusLine', 'ui.statusLine');
    if (
      Array.isArray(value.ui.statusLine) &&
      !value.ui.statusLine.every(item => TUI_STATUS_ITEMS.has(item as TuiStatusItem))
    )
      invalidField('ui.statusLine');
    if (value.ui.keymap !== undefined) {
      if (!isRecord(value.ui.keymap)) invalidField('ui.keymap');
      validateKnownKeys(value.ui.keymap, [...TUI_KEYMAP_ACTIONS], 'ui.keymap');
      const claimedBindings = new Set<string>();
      for (const [action, bindings] of Object.entries(value.ui.keymap)) {
        if (
          !Array.isArray(bindings) ||
          !bindings.every(
            binding =>
              typeof binding === 'string' && TUI_KEY_BINDINGS.has(binding.trim().toLowerCase())
          )
        )
          invalidField(`ui.keymap.${action}`);
        for (const binding of bindings as string[]) {
          const normalized = binding.trim().toLowerCase();
          if (claimedBindings.has(normalized)) invalidField(`ui.keymap.${action}`);
          claimedBindings.add(normalized);
        }
      }
    }
  }

  if (value.webSearch !== undefined) {
    if (!isRecord(value.webSearch)) invalidField('webSearch');
    validateKnownKeys(
      value.webSearch,
      [
        'provider',
        'endpoint',
        'apiKey',
        'toolName',
        'timeoutMs',
        'authType',
        'apiKeyHeader',
        'apiKeyQueryParam',
        'headers',
      ],
      'webSearch'
    );
    for (const key of [
      'provider',
      'endpoint',
      'apiKey',
      'toolName',
      'apiKeyHeader',
      'apiKeyQueryParam',
    ]) {
      validateOptionalString(value.webSearch, key, `webSearch.${key}`);
    }
    validateOptionalPositiveInteger(value.webSearch, 'timeoutMs', 'webSearch.timeoutMs');
    if (
      value.webSearch.authType !== undefined &&
      !['bearer', 'header', 'query', 'none'].includes(String(value.webSearch.authType))
    ) {
      invalidField('webSearch.authType');
    }
    if (value.webSearch.headers !== undefined) {
      if (
        !isRecord(value.webSearch.headers) ||
        !Object.values(value.webSearch.headers).every(header => typeof header === 'string')
      ) {
        invalidField('webSearch.headers');
      }
    }
  }

  if (value.skills !== undefined) {
    if (!isRecord(value.skills)) invalidField('skills');
    validateKnownKeys(value.skills, ['paths'], 'skills');
    validateOptionalStringArray(value.skills, 'paths', 'skills.paths');
  }
  if (value.agentLoop !== undefined) {
    if (!isRecord(value.agentLoop)) invalidField('agentLoop');
    validateKnownKeys(value.agentLoop, ['budget', 'continuation', 'goalBudget'], 'agentLoop');
    if (
      value.agentLoop.continuation !== undefined &&
      value.agentLoop.continuation !== 'agent' &&
      value.agentLoop.continuation !== 'manual'
    ) {
      invalidField('agentLoop.continuation');
    }
    if (value.agentLoop.goalBudget !== undefined) {
      if (!isRecord(value.agentLoop.goalBudget)) invalidField('agentLoop.goalBudget');
      validateKnownKeys(
        value.agentLoop.goalBudget,
        ['maxTokens', 'maxElapsedMs'],
        'agentLoop.goalBudget'
      );
      for (const key of ['maxTokens', 'maxElapsedMs']) {
        validateOptionalPositiveInteger(
          value.agentLoop.goalBudget,
          key,
          `agentLoop.goalBudget.${key}`
        );
        if (
          value.agentLoop.goalBudget[key] !== undefined &&
          !Number.isSafeInteger(value.agentLoop.goalBudget[key])
        )
          invalidField(`agentLoop.goalBudget.${key}`);
      }
    }
    if (value.agentLoop.budget !== undefined) {
      if (!isRecord(value.agentLoop.budget)) invalidField('agentLoop.budget');
      validateKnownKeys(
        value.agentLoop.budget,
        [
          'maxLlmRequestsPerUserTurn',
          'maxToolCallsPerUserTurn',
          'maxReadOnlyFragmentation',
          'maxModelVisibleToolBytes',
        ],
        'agentLoop.budget'
      );
      for (const key of [
        'maxLlmRequestsPerUserTurn',
        'maxToolCallsPerUserTurn',
        'maxReadOnlyFragmentation',
        'maxModelVisibleToolBytes',
      ]) {
        validateOptionalPositiveInteger(value.agentLoop.budget, key, `agentLoop.budget.${key}`);
      }
    }
  }
  if (value.subagents !== undefined) {
    if (!isRecord(value.subagents)) invalidField('subagents');
    validateKnownKeys(
      value.subagents,
      [
        'mode',
        'maxParallel',
        'maxTasksPerTurn',
        'maxTurnsPerTask',
        'maxModelRequestsPerTask',
        'maxModelRequestsPerTurn',
        'maxToolCallsPerTask',
        'timeoutMs',
        'roles',
      ],
      'subagents'
    );
    if (
      value.subagents.mode !== undefined &&
      value.subagents.mode !== 'off' &&
      value.subagents.mode !== 'explicit' &&
      value.subagents.mode !== 'auto'
    ) {
      invalidField('subagents.mode');
    }
    for (const key of [
      'maxParallel',
      'maxTasksPerTurn',
      'maxTurnsPerTask',
      'maxModelRequestsPerTask',
      'maxModelRequestsPerTurn',
      'maxToolCallsPerTask',
      'timeoutMs',
    ]) {
      validateOptionalPositiveInteger(value.subagents, key, `subagents.${key}`);
    }
    if (value.subagents.roles !== undefined) {
      if (
        !Array.isArray(value.subagents.roles) ||
        !value.subagents.roles.every(role =>
          ['research', 'review', 'test-investigate'].includes(String(role))
        )
      ) {
        invalidField('subagents.roles');
      }
    }
  }
  if (value.cost !== undefined) {
    if (!isRecord(value.cost)) invalidField('cost');
    validateKnownKeys(value.cost, ['modelPricing', 'defaultPricing'], 'cost');
    if (value.cost.defaultPricing !== undefined) {
      validatePricing(value.cost.defaultPricing, 'cost.defaultPricing');
    }
    if (value.cost.modelPricing !== undefined) {
      if (!isRecord(value.cost.modelPricing)) invalidField('cost.modelPricing');
      for (const pricing of Object.values(value.cost.modelPricing)) {
        validatePricing(pricing, 'cost.modelPricing.*');
      }
    }
  }

  const hasProviders = value.providers !== undefined;
  const hasModels = value.models !== undefined;
  if (hasProviders || hasModels) {
    if (!Array.isArray(value.providers) || !value.providers.every(isRecord)) {
      invalidField('providers');
    }
    if (!Array.isArray(value.models) || !value.models.every(isRecord)) invalidField('models');
    for (const provider of value.providers) {
      validateKnownKeys(
        provider,
        ['id', 'baseUrl', 'apiKey', 'protocol', 'displayName'],
        'providers.*'
      );
      validateOptionalString(provider, 'id', 'providers.*.id', false);
      validateOptionalString(provider, 'baseUrl', 'providers.*.baseUrl', false);
      validateOptionalString(provider, 'apiKey', 'providers.*.apiKey', false);
      validateOptionalString(provider, 'displayName', 'providers.*.displayName');
      if (
        typeof provider.id !== 'string' ||
        typeof provider.baseUrl !== 'string' ||
        typeof provider.apiKey !== 'string'
      ) {
        invalidField('providers');
      }
      if (
        provider.protocol !== 'openai-completions' &&
        provider.protocol !== 'anthropic-messages'
      ) {
        invalidField('providers.*.protocol');
      }
    }
    for (const model of value.models) {
      validateKnownKeys(
        model,
        [
          'id',
          'displayName',
          'provider',
          'model',
          'contextWindow',
          'maxOutputTokens',
          'aliases',
          'enabled',
          'reasoning',
          'reasoningCapability',
          'temperatureMode',
          'cost',
        ],
        'models.*'
      );
      if (model.reasoningCapability !== undefined) {
        if (!isRecord(model.reasoningCapability)) invalidField('models.*.reasoningCapability');
        validateKnownKeys(
          model.reasoningCapability,
          ['kind', 'supportedLevels', 'defaultLevel', 'adapter', 'source'],
          'models.*.reasoningCapability'
        );
      }
      validateOptionalString(model, 'id', 'models.*.id', false);
      validateOptionalString(model, 'displayName', 'models.*.displayName');
      validateOptionalString(model, 'provider', 'models.*.provider', false);
      validateOptionalString(model, 'model', 'models.*.model', false);
      if (
        typeof model.id !== 'string' ||
        typeof model.provider !== 'string' ||
        typeof model.model !== 'string'
      ) {
        invalidField('models');
      }
      validateOptionalPositiveInteger(model, 'contextWindow', 'models.*.contextWindow');
      validateOptionalPositiveInteger(model, 'maxOutputTokens', 'models.*.maxOutputTokens');
      validateOptionalStringArray(model, 'aliases', 'models.*.aliases');
      validateOptionalBoolean(model, 'enabled', 'models.*.enabled');
      validateOptionalBoolean(model, 'reasoning', 'models.*.reasoning');
      if (
        model.temperatureMode !== undefined &&
        model.temperatureMode !== 'supported' &&
        model.temperatureMode !== 'unsupported'
      ) {
        invalidField('models.*.temperatureMode');
      }
      if (model.cost !== undefined) validatePricing(model.cost, 'models.*.cost');
    }
    let validation;
    try {
      validation = buildRegistry(value as unknown as ModelRegistryConfig);
    } catch {
      invalidField('providers/models');
    }
    if (!validation.valid) invalidField('providers/models');
  }
}

/** Parse exact file bytes through the strict Settings validator. */
export function parseGlobalConfigDocumentStrict(content: string | Buffer): GlobalConfigDocument {
  const text = typeof content === 'string' ? content : content.toString('utf8');
  let parsed: unknown;
  try {
    // CORE_SCHEMA keeps dates as strings and refuses executable/custom tags.
    // The default duplicate-key rejection applies at every mapping depth.
    parsed = loadYaml(text, { schema: CORE_SCHEMA });
  } catch (error) {
    invalidField(
      error instanceof YAMLException
        ? `yaml:${(error.mark?.line ?? 0) + 1}:${(error.mark?.column ?? 0) + 1}`
        : '$yaml'
    );
  }
  validateGlobalConfigDocumentStrict(parsed);
  return parsed;
}

/** Canonical YAML write path. Comments are not retained after a settings mutation. */
export function serializeGlobalConfigDocumentStrict(document: GlobalConfigDocument): string {
  validateGlobalConfigDocumentStrict(document);
  return dumpYaml(document, { noRefs: true, lineWidth: -1, sortKeys: false });
}

const TUI_THEME_PREFERENCES = new Set<TuiThemePreference>([
  'orion-pixel',
  'classic',
  'high-contrast',
  'auto',
]);
const TUI_MOTION_PREFERENCES = new Set<TuiMotionPreference>(['full', 'reduced', 'off']);
const TUI_STATUS_ITEMS = new Set<TuiStatusItem>([
  'mode',
  'goal',
  'model',
  'effort',
  'context',
  'permission',
  'queue',
  'activity',
]);
const TUI_KEYMAP_ACTIONS = new Set<TuiKeymapAction>([
  'submit',
  'queue',
  'interrupt',
  'history-search',
  'external-editor',
  'transcript',
  'redraw',
  'exit',
]);
const TUI_KEY_BINDINGS = new Set([
  'enter',
  'tab',
  'escape',
  'ctrl+c',
  'ctrl+d',
  'ctrl+e',
  'ctrl+l',
  'ctrl+o',
  'ctrl+r',
]);

function sanitizeUiConfig(value: unknown): UIConfig | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const ui: UIConfig = {};
  if (raw.confirmations === 'config' || raw.confirmations === 'interactive') {
    ui.confirmations = raw.confirmations;
  }
  if (typeof raw.theme === 'string' && TUI_THEME_PREFERENCES.has(raw.theme as TuiThemePreference)) {
    ui.theme = raw.theme as TuiThemePreference;
  }
  if (
    typeof raw.motion === 'string' &&
    TUI_MOTION_PREFERENCES.has(raw.motion as TuiMotionPreference)
  ) {
    ui.motion = raw.motion as TuiMotionPreference;
  }
  if (typeof raw.mascot === 'boolean') ui.mascot = raw.mascot;
  if (Array.isArray(raw.statusLine)) {
    ui.statusLine = [
      ...new Set(
        raw.statusLine.filter(
          (item): item is TuiStatusItem =>
            typeof item === 'string' && TUI_STATUS_ITEMS.has(item as TuiStatusItem)
        )
      ),
    ];
  }
  if (raw.keymap && typeof raw.keymap === 'object' && !Array.isArray(raw.keymap)) {
    const keymap: UIConfig['keymap'] = {};
    const claimedBindings = new Set<string>();
    for (const [action, bindings] of Object.entries(raw.keymap as Record<string, unknown>)) {
      if (!TUI_KEYMAP_ACTIONS.has(action as TuiKeymapAction) || !Array.isArray(bindings)) continue;
      const normalized = bindings.filter(
        (binding): binding is string =>
          typeof binding === 'string' && TUI_KEY_BINDINGS.has(binding.trim().toLowerCase())
      );
      const unique = [...new Set(normalized.map(binding => binding.trim().toLowerCase()))].filter(
        binding => {
          if (claimedBindings.has(binding)) return false;
          claimedBindings.add(binding);
          return true;
        }
      );
      if (unique.length > 0) keymap[action as TuiKeymapAction] = unique;
    }
    if (Object.keys(keymap).length > 0) ui.keymap = keymap;
  }
  return Object.keys(ui).length > 0 ? ui : undefined;
}

function sanitizeSandboxConfig(value: unknown): SandboxConfig | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const sanitized: SandboxConfig = {};

  // Preserve invalid enum values as strings so sandbox planning fails closed
  // with an explicit diagnostic instead of silently downgrading to `none`.
  if (raw.profile !== undefined) {
    sanitized.profile = String(raw.profile) as SandboxConfig['profile'];
  }
  if (raw.backend !== undefined) {
    sanitized.backend = String(raw.backend) as SandboxConfig['backend'];
  }
  if (raw.allowNetwork !== undefined && typeof raw.allowNetwork === 'boolean') {
    sanitized.allowNetwork = raw.allowNetwork;
  }
  if (Array.isArray(raw.writableRoots)) {
    sanitized.writableRoots = raw.writableRoots.filter(
      (root): root is string => typeof root === 'string' && root.trim().length > 0
    );
  }
  if (raw.image !== undefined && typeof raw.image === 'string') {
    sanitized.image = raw.image;
  }

  return sanitized;
}

function sanitizeProjectConfig(value: unknown): ProjectConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const raw = value as Record<string, unknown>;
  const sanitized: ProjectConfig = {};

  if (Array.isArray(raw.allowedTools) && raw.allowedTools.every(item => typeof item === 'string')) {
    sanitized.allowedTools = [...(raw.allowedTools as string[])];
  }
  if (typeof raw.compactInstructions === 'string') {
    const compactInstructions = raw.compactInstructions
      .replace(/\r\n?/gu, '\n')
      .trim()
      .slice(0, 1200);
    if (compactInstructions) sanitized.compactInstructions = compactInstructions;
  }
  const sandbox = sanitizeSandboxConfig(raw.sandbox);
  if (sandbox) sanitized.sandbox = sandbox;
  if (typeof raw.lastSessionId === 'string') sanitized.lastSessionId = raw.lastSessionId;
  if (typeof raw.lastModel === 'string') sanitized.lastModel = raw.lastModel;
  if (typeof raw.hasTrustDialogAccepted === 'boolean') {
    sanitized.hasTrustDialogAccepted = raw.hasTrustDialogAccepted;
  }
  if (isEffortPreference(raw.defaultEffort)) sanitized.defaultEffort = raw.defaultEffort;
  return sanitized;
}

function sanitizeGlobalConfig(config: GlobalConfig): GlobalConfig {
  const { ui, ...rest } = config;
  const sanitized: GlobalConfig = { ...rest, schemaVersion: CONFIG_SCHEMA_VERSION };
  if (
    Array.isArray(rest.allowedTools) &&
    rest.allowedTools.every(item => typeof item === 'string')
  ) {
    sanitized.allowedTools = [...new Set(rest.allowedTools)];
  } else {
    delete sanitized.allowedTools;
  }
  if (!isEffortPreference(rest.defaultEffort)) delete sanitized.defaultEffort;

  const sandbox = sanitizeSandboxConfig(rest.sandbox);
  if (sandbox) sanitized.sandbox = sandbox;
  else delete sanitized.sandbox;

  if (rest.projects && typeof rest.projects === 'object') {
    sanitized.projects = Object.fromEntries(
      Object.entries(rest.projects).map(([projectPath, projectConfig]) => [
        projectPath,
        sanitizeProjectConfig(projectConfig),
      ])
    );
  }

  // UI renderer is a runtime choice, but product preferences are persisted.
  const persistedUi = sanitizeUiConfig(ui);
  if (persistedUi) sanitized.ui = persistedUi;

  return sanitized;
}

// ============================================================================
// 加载/保存
// ============================================================================

/**
 * 加载全局配置
 * 如果文件不存在，返回默认配置
 */
export function loadGlobalConfig(): GlobalConfig {
  ensureConfigDir();
  const path = getGlobalConfigPath();

  if (!existsSync(path)) {
    return sanitizeGlobalConfig({ ...DEFAULT_CONFIG });
  }

  try {
    const content = readFileSync(path, 'utf-8');
    const parsed = parseGlobalConfigDocumentStrict(content);
    const defaultModel =
      parsed.defaultModel === undefined && Array.isArray(parsed.models)
        ? buildRegistry(parsed as unknown as ModelRegistryConfig).registry?.defaultProfile?.id
        : undefined;
    return sanitizeGlobalConfig({
      ...DEFAULT_CONFIG,
      ...(defaultModel ? { defaultModel } : {}),
      ...parsed,
    });
  } catch (error) {
    throw new GlobalConfigDocumentValidationError(
      error instanceof GlobalConfigDocumentValidationError ? error.field : '$read',
      path
    );
  }
}

/**
 * 保存全局配置
 */
export function saveGlobalConfig(config: GlobalConfig): void {
  ensureConfigDir();
  const path = getGlobalConfigPath();
  withFileLockSync(
    path,
    () => {
      if (existsSync(path)) parseGlobalConfigDocumentStrict(readFileSync(path));
      saveGlobalConfigUnlocked(path, config);
    },
    { waitMs: 10_000 }
  );
}

function saveGlobalConfigUnlocked(path: string, config: GlobalConfig): void {
  validateGlobalConfigDocumentStrict(config);
  atomicWriteFileSync(
    path,
    serializeGlobalConfigDocumentStrict(
      sanitizeGlobalConfig(config) as unknown as GlobalConfigDocument
    ),
    { mode: 0o600, fsync: true }
  );
}

/**
 * 更新全局配置（部分更新）
 */
export function updateGlobalConfig(updates: Partial<GlobalConfig>): GlobalConfig {
  ensureConfigDir();
  const path = getGlobalConfigPath();
  return withFileLockSync(
    path,
    () => {
      const config = loadGlobalConfig();
      const newConfig = { ...config, ...updates };
      saveGlobalConfigUnlocked(path, newConfig);
      return newConfig;
    },
    { waitMs: 10_000 }
  );
}

// ============================================================================
// 项目配置
// ============================================================================

export function getProjectConfig(projectPath: string): ProjectConfig {
  const config = loadGlobalConfig();
  return sanitizeProjectConfig(config.projects?.[projectPath]);
}

export function saveProjectConfig(projectPath: string, projectConfig: ProjectConfig): void {
  ensureConfigDir();
  const path = getGlobalConfigPath();
  withFileLockSync(
    path,
    () => {
      const config = loadGlobalConfig();
      config.projects = {
        ...config.projects,
        [projectPath]: projectConfig,
      };
      saveGlobalConfigUnlocked(path, config);
    },
    { waitMs: 10_000 }
  );
}

// ============================================================================
// 用户 ID
// ============================================================================

export function getOrCreateUserId(): string {
  ensureConfigDir();
  const path = getGlobalConfigPath();
  return withFileLockSync(
    path,
    () => {
      const config = loadGlobalConfig();
      if (config.userId) return config.userId;
      const userId = randomBytes(16).toString('hex');
      saveGlobalConfigUnlocked(path, { ...config, userId });
      return userId;
    },
    { waitMs: 10_000 }
  );
}

export function recordFirstStartTime(): void {
  ensureConfigDir();
  const path = getGlobalConfigPath();
  withFileLockSync(
    path,
    () => {
      let document: GlobalConfigDocument;
      if (existsSync(path)) {
        try {
          document = parseGlobalConfigDocumentStrict(readFileSync(path));
        } catch {
          // Startup metadata is optional. Never replace invalid user bytes;
          // the shared startup loader will report the configuration error.
          return;
        }
      } else {
        document = { schemaVersion: CONFIG_SCHEMA_VERSION };
      }
      if (typeof document.firstStartTime === 'string' && document.firstStartTime.trim()) return;

      const candidate: GlobalConfigDocument = {
        ...document,
        schemaVersion: document.schemaVersion ?? CONFIG_SCHEMA_VERSION,
        firstStartTime: new Date().toISOString(),
      };
      validateGlobalConfigDocumentStrict(candidate);
      atomicWriteFileSync(path, serializeGlobalConfigDocumentStrict(candidate), {
        mode: 0o600,
        fsync: true,
      });
    },
    { waitMs: 10_000 }
  );
}

export { incrementSessionCount, updateTokenStats } from './usage-state';

// ============================================================================
// 输入历史
// ============================================================================

const MAX_INPUT_HISTORY = 1000;

export interface InputHistoryEntry {
  content: string;
  timestamp: number;
}

function getInputHistoryPath(): string {
  return join(getConfigDir(), 'input-history.json');
}

export function getInputHistory(): InputHistoryEntry[] {
  const path = getInputHistoryPath();
  return readInputHistory(path);
}

function readInputHistory(path: string): InputHistoryEntry[] {
  if (!existsSync(path)) {
    return [];
  }
  try {
    const content = readFileSync(path, 'utf-8');
    return JSON.parse(content);
  } catch {
    return [];
  }
}

function saveInputHistory(history: InputHistoryEntry[]): void {
  ensureConfigDir();
  const path = getInputHistoryPath();
  atomicWriteFileSync(path, JSON.stringify(history, null, 2), { mode: 0o600 });
}

export function addToInputHistory(content: string): void {
  if (!content.trim()) return;
  ensureConfigDir();
  const path = getInputHistoryPath();
  withFileLockSync(
    path,
    () => {
      const history = readInputHistory(path);
      const existingIndex = history.findIndex(h => h.content === content);
      if (existingIndex >= 0) history.splice(existingIndex, 1);

      history.unshift({ content, timestamp: Date.now() });
      if (history.length > MAX_INPUT_HISTORY) history.splice(MAX_INPUT_HISTORY);
      saveInputHistory(history);
    },
    { waitMs: 10_000 }
  );
}

export function searchInputHistory(query: string): InputHistoryEntry[] {
  const history = getInputHistory();
  if (!query) return history.slice(0, 20);
  return history.filter(h => h.content.toLowerCase().includes(query.toLowerCase())).slice(0, 20);
}
