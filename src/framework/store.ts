/**
 * orion code - Centralized State Store
 *
 * Simple publish-subscribe state management.
 * No React dependency — just state + listeners.
 */

import type { Message } from '../services/llm';
import type { OrionCodeTool } from './tool';
import type { OrionCodeCLIConfig } from '../services/config';
import type { AgentMode } from '../commands/types';
import { CostTracker } from '../core/cost-tracker';
import type { TodoItem } from './tool-state';
import type { HarnessState } from '../harness';
import type { LoopStats } from './query';
import type { ContextUsageSnapshot } from '../services/model-context';
import type { BackgroundCompactStatus } from '../services/compact/background-candidate';
import type { EffortPreference, ResolvedEffort } from '../services/effort';

// ============================================================================
// 状态结构
// ============================================================================

export interface AppState {
  config: OrionCodeCLIConfig;
  tools: OrionCodeTool[];
  conversationHistory: Message[];
  isProcessing: boolean;
  currentModel: string;
  tokenUsage: { promptTokens: number; completionTokens: number } | null;
  /** Current request context pressure. This is not cumulative session usage. */
  contextUsage: ContextUsageSnapshot | null;
  /** Ephemeral status of session-owned compaction work. */
  backgroundCompact?: BackgroundCompactStatus;
  /** Agent working mode. */
  agentMode: AgentMode;
  effortPreference: EffortPreference;
  resolvedEffort: ResolvedEffort | null;
  costTracker: CostTracker;
  /** Project memory content loaded at startup */
  memoryContent: string;
  /** Pre-rendered skills section for the system prompt */
  skillsContent: string;
  /** Repository guidance such as AGENTS.md / CLAUDE.md */
  projectInstructionsContent: string;
  /** Active todo list (mirrored from tool-state) */
  todos: TodoItem[];
  /** Whether the agent is in plan mode (mirrored from tool-state) */
  planMode: boolean;
  /** Mode restored only after a durable PlanReceipt commits. */
  planReturnMode: Exclude<AgentMode, 'plan'>;
  /** Latest plan projected from the durable PlanReceipt. */
  currentPlan: string | null;
  /** Context Harness serializable state */
  harnessState?: HarnessState;
  /** Last completed agent-loop stats for diagnostics. */
  lastLoopStats?: LoopStats;
}

// ============================================================================
// Store 类
// ============================================================================

type Listener = (state: AppState) => void;

export class Store {
  private state: AppState;
  private listeners: Set<Listener> = new Set();

  constructor(
    initial: Omit<
      AppState,
      | 'conversationHistory'
      | 'isProcessing'
      | 'tokenUsage'
      | 'contextUsage'
      | 'agentMode'
      | 'effortPreference'
      | 'resolvedEffort'
      | 'costTracker'
      | 'memoryContent'
      | 'skillsContent'
      | 'projectInstructionsContent'
      | 'todos'
      | 'planMode'
      | 'planReturnMode'
      | 'currentPlan'
    > &
      Partial<AppState>
  ) {
    this.state = {
      conversationHistory: [],
      isProcessing: false,
      tokenUsage: null,
      contextUsage: null,
      backgroundCompact: undefined,
      agentMode: 'interactive',
      effortPreference: initial.config.defaultEffort ?? 'auto',
      resolvedEffort: null,
      costTracker: new CostTracker({
        pricing: initial.config.cost?.modelPricing,
        defaultPricing: initial.config.cost?.defaultPricing,
      }),
      memoryContent: '',
      skillsContent: '',
      projectInstructionsContent: '',
      todos: [],
      planMode: false,
      planReturnMode: 'interactive',
      currentPlan: null,
      ...initial,
    } as AppState;
  }

  /** Get the current state snapshot */
  getSnapshot(): AppState {
    return this.state;
  }

  /** Subscribe to state changes. Returns an unsubscribe function. */
  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Update state with a partial object and notify listeners */
  setState(partial: Partial<AppState>): void {
    this.state = { ...this.state, ...partial };
    for (const listener of this.listeners) {
      listener(this.state);
    }
  }

  /** Convenience: reset conversation history */
  resetConversation(): void {
    this.setState({
      conversationHistory: [],
      tokenUsage: null,
      contextUsage: null,
      backgroundCompact: undefined,
    });
  }

  /** Convenience: set processing state */
  setProcessing(val: boolean): void {
    this.setState({ isProcessing: val });
  }

  /** Convenience: append a message to conversation history */
  addMessage(msg: Message): void {
    this.setState({
      conversationHistory: [...this.state.conversationHistory, msg],
    });
  }

  /** Convenience: update token usage */
  setTokenUsage(usage: { promptTokens: number; completionTokens: number }): void {
    this.setState({ tokenUsage: usage });
  }

  /** Update the latest runtime-owned context pressure snapshot. */
  setContextUsage(usage: ContextUsageSnapshot): void {
    this.setState({ contextUsage: usage });
  }

  /** Convenience: update the latest agent-loop stats */
  setLastLoopStats(stats: LoopStats): void {
    this.setState({ lastLoopStats: stats });
  }

  setAgentMode(mode: AgentMode): void {
    this.setState({ agentMode: mode });
  }

  setEffort(preference: EffortPreference, resolved: ResolvedEffort): void {
    this.setState({ effortPreference: preference, resolvedEffort: resolved });
  }
}
