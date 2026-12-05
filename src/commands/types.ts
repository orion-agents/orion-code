/**
 * orion code - Slash Command System
 *
 * 使用 `/` 前缀的命令系统，支持 Tab 补全、命令建议、参数定义。
 * 非 `/` 前缀的输入直接作为 chat 消息处理。
 */

import type { AppState, Store } from '../framework/store';
import type { LLMService } from '../services/llm';
import type { OrionCodeCLIConfig, UIRenderer } from '../services/config';
import type { SessionMeta } from '../services/session-storage';
import type { CompactCoordinator } from '../services/compact';
import type { ModelCoordinator } from '../runtime/model-coordinator';
import type { SessionComposerControlServiceV1 } from '../runtime/session-composer-control';
import type { SessionGoalV1 } from '../runtime/goals/types';
import type { OrionRuntimeDiagnosticsV1 } from '../runtime/orion-runtime-v1';
import type { ThreadTranscriptHistorySource } from '../runtime/thread-session-index';
import type { ThreadSessionRuntimeActivationV1 } from '../runtime/thread-session-view';
import type {
  EditPreviewRequest,
  ModelPickerRequest,
  RuntimeSessionRestoredEvent,
  RuntimeSettingsMutationV1,
  SessionPickerRequest,
  TranscriptEntry,
  UiRendererCapabilities,
} from '../runtime/ui-events';
import type {
  SettingsCoordinatorV1,
  SettingsDocumentViewV1,
  SettingsUpdateResultV1,
} from '../services/settings-coordinator';

// ============================================================================
// 类型定义 (continued)
// ============================================================================

export type CommandUiRenderer = UIRenderer | 'print' | 'web';

/** 命令执行上下文 */
export interface CommandContext {
  cwd: string;
  config: OrionCodeCLIConfig;
  store: Store;
  llm: LLMService | null;
  compactCoordinator?: CompactCoordinator;
  /** Transactional model/profile switch owner. */
  modelCoordinator?: ModelCoordinator;
  /** Shared session controls for model and effort selection. */
  sessionComposerControls?: SessionComposerControlServiceV1;
  /** 当前会话 ID（用于记录消息） */
  sessionId?: string;
  /** Lazily create or return the active session. */
  ensureSession?: () => SessionMeta;
  /** Start an independent durable session and activate its runtime. */
  startNewSession?: () => Promise<SessionMeta>;
  /** Switch the active session after /resume. */
  setSession?: (session: SessionMeta) => void;
  /** Activate a verified Session/Thread and its read-side projection as one transition. */
  activateSessionRuntime?: (
    session: SessionMeta,
    activation: ThreadSessionRuntimeActivationV1 | undefined,
    projection: Pick<AppState, 'conversationHistory' | 'harnessState'>
  ) => Promise<void>;
  /** Rebind an external runtime after selecting a Session. */
  restoreSessionRuntime?: (activation?: ThreadSessionRuntimeActivationV1) => Promise<void>;
  /** Notify renderer-independent runtime protocol consumers after /resume. */
  sessionRestored?: (event: RuntimeSessionRestoredEvent) => void;
  /** Replace only the renderer's bounded transcript window; model context remains authoritative. */
  replaceTranscript?: (entries: readonly TranscriptEntry[]) => void;
  /** Attach a TUI history reader after the foreground transcript has been replaced. */
  onRestoreTranscriptHistory?: (source: ThreadTranscriptHistorySource | undefined) => void;
  /** Return the active session if one exists. */
  getSession?: () => SessionMeta | null;
  /** Current durable Goal state for compact checkpoint binding. */
  getActiveGoal?: () => SessionGoalV1 | null;
  /** Abort signal for the current CLI turn. */
  abortSignal?: AbortSignal;
  /** Optional current turn ID for per-turn command-side context checks. */
  turnId?: number | string;
  /** Write output while preserving the live input frame, when supported by the UI. */
  writeOutput?: (text: string) => void;
  /** Write one line while preserving the live input frame, when supported by the UI. */
  writeLine?: (text?: string) => void;
  /** Ask the active renderer to begin graceful shutdown. */
  requestShutdown?: (reason?: string) => void;
  /** Active renderer adapter identity, including non-config renderers such as print mode. */
  uiRenderer?: CommandUiRenderer;
  /** Renderer adapter capabilities. Business commands should prefer these over renderer-name checks. */
  uiCapabilities?: UiRendererCapabilities;
  /** Shared BUILD / PLAN / AUTO lifecycle owned by the runtime controller. */
  agentModeLifecycle?: import('../framework/agent-mode').AgentModeLifecycleController;
  /** Read-only v0.2 runtime diagnostics; does not activate lazy Skill or MCP providers. */
  getHarnessDiagnostics?: () => Promise<OrionRuntimeDiagnosticsV1 | undefined>;
  /** Count durable conversation turns in the active Session. */
  getConversationTurnCount?: () => number | undefined;
  /** Product-owned durable Settings authority; commands must never construct their own. */
  settingsCoordinator?: SettingsCoordinatorV1;
  /** Describe effective Settings with current Session overrides. */
  describeSettings?: () => SettingsDocumentViewV1;
  /** Commit a durable Settings mutation through the product runtime hooks. */
  updateSettings?: (input: RuntimeSettingsMutationV1) => Promise<SettingsUpdateResultV1>;
  /** Execute explicit compaction through the v0.2 maintenance transaction. */
  compact?: (
    input: import('../runtime/agent-runtime-runner').AgentRuntimeCompactInputV1
  ) => Promise<import('../runtime/agent-runtime-runner').AgentRuntimeCompactResultV1>;
  /** Resolve the latest durable Plan review through the active Session runtime. */
  reviewPlan?: NonNullable<
    import('../runtime/agent-runtime-runner').AgentRuntimeRunnerV1['reviewPlan']
  >;
  getPlanReviewState?: NonNullable<
    import('../runtime/agent-runtime-runner').AgentRuntimeRunnerV1['planReviewState']
  >;
}

/** 命令执行结果 */
export interface CommandResult {
  success: boolean;
  output?: string;
  error?: string;
  /** 需要后续处理（如 chat） */
  continueAsChat?: boolean;
  chatInput?: string;
  /** Structured session picker request forwarded to renderer adapters. */
  sessionPicker?: SessionPickerRequest;
  /** Structured model picker request forwarded to renderer adapters (interactive switching). */
  modelPicker?: ModelPickerRequest;
  /** Structured edit preview request forwarded to renderer adapters. */
  editPreview?: EditPreviewRequest;
  /** Shared provider-aware effort state event projected by every renderer. */
  effortEvent?: import('../runtime/ui-events').RuntimeEffortEvent;
}

/** 命令参数定义 */
export interface CommandParam {
  name: string;
  description: string;
  required?: boolean;
  default?: string;
}

/** 命令类型 */
export type CommandType = 'builtin' | 'tool' | 'chat';

/** Command category used by palettes and grouped help output. */
export type CommandCategory =
  | 'workflow'
  | 'session'
  | 'context'
  | 'tools'
  | 'model'
  | 'system'
  | 'diagnostics'
  | 'legacy';

/** Agent working mode. */
export type AgentMode = 'interactive' | 'plan' | 'auto';

/** Command execution classification. */
export type CommandExecution = 'builtin' | 'agent-workflow' | 'renderer-local';

/** Product audience used to keep compatibility and internal commands out of default surfaces. */
export type CommandAudience = 'primary' | 'advanced' | 'internal';

/** Behaviour when a command is submitted while an agent turn is active. */
export type CommandBusyPolicy = 'immediate' | 'queue-next' | 'reject-busy';

/** Registration source. Built-ins are reserved and cannot be shadowed by extensions. */
export type CommandSourceKind = 'builtin' | 'skill' | 'mcp-prompt';
export type CommandTrust = 'core' | 'user' | 'project' | 'remote';

export interface CommandSource {
  kind: CommandSourceKind;
  id: string;
  trust: CommandTrust;
}

/** Observable effects used by renderers, permission routing, and documentation. */
export type CommandSideEffect =
  | 'none'
  | 'agent-request'
  | 'session-state'
  | 'project-config'
  | 'global-config'
  | 'workspace-write'
  | 'renderer-view'
  | 'process-lifecycle';

export type CommandDefaultAction = 'execute' | 'show-status' | 'open-picker' | 'show-help';

export interface CommandLifecycle {
  status: 'stable' | 'deprecated' | 'internal';
  since?: string;
  removeIn?: string;
  replacement?: string;
}

/**
 * Parser-facing argument contract. `raw` preserves the user's values and never
 * performs shell expansion. Domain handlers may layer a stricter schema on top.
 */
export interface CommandArgumentSchema {
  kind: 'none' | 'raw' | 'subcommands';
  opaqueTail: boolean;
  subcommands?: string[];
}

/** Command risk level used for safety metadata and permission routing. */
export type CommandRisk = 'read-only' | 'state-write' | 'destructive';

/** Conditional availability descriptor. */
export interface CommandAvailability {
  available: boolean;
  reason?: string;
}

/** Deprecation metadata for commands that have a planned removal window. */
export interface CommandDeprecation {
  since: string;
  replacement?: string;
  removeIn?: string;
}

/** Slash 命令定义 */
export interface SlashCommand {
  name: string;
  aliases?: string[];
  /** 描述（可以是 getter 函数支持动态） */
  description: string;
  /** Product-facing grouping for command palettes and help output. */
  category?: CommandCategory;
  /** Lower values appear earlier inside grouped command lists. */
  priority?: number;
  /** 参数提示（显示在命令名后面） */
  argumentHint?: string;
  params?: CommandParam[];
  type: CommandType;
  /** 是否隐藏（不显示在 help 中） */
  isHidden?: boolean;
  /** Where the command logic lives. */
  execution?: CommandExecution;
  /** Renderers where this command is meaningful. Omit for all-renderer commands. */
  rendererScope?: CommandUiRenderer[];
  /** Safety classification. Commands without metadata default to 'state-write'. */
  risk?: CommandRisk;
  /** Dynamic availability check. Unavailable commands explain why in help/palette. */
  availability?: (ctx: CommandContext) => CommandAvailability;
  /** Deprecation lifecycle metadata. */
  deprecated?: CommandDeprecation;
  execute(ctx: CommandContext, args: string): Promise<CommandResult> | CommandResult;

  /** Registered descriptors populate these fields; raw extension definitions may omit them. */
  id?: string;
  source?: CommandSource;
  audience?: CommandAudience;
  sideEffects?: CommandSideEffect[];
  busyPolicy?: CommandBusyPolicy;
  defaultAction?: CommandDefaultAction;
  lifecycle?: CommandLifecycle;
  argumentSchema?: CommandArgumentSchema;
}

/** Fully validated command returned by the shared registry. */
export interface RegisteredSlashCommand extends SlashCommand {
  id: string;
  source: CommandSource;
  audience: CommandAudience;
  sideEffects: CommandSideEffect[];
  busyPolicy: CommandBusyPolicy;
  defaultAction: CommandDefaultAction;
  lifecycle: CommandLifecycle;
  argumentSchema: CommandArgumentSchema;
}

/** List of renderers that a command scope can apply to. */
export const ALL_RENDERER_SCOPES: CommandUiRenderer[] = ['tui', 'terminal', 'print', 'web'];

/** Default risk when no explicit metadata is present on a command. */
export const DEFAULT_COMMAND_RISK: CommandRisk = 'state-write';
