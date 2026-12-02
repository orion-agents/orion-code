import type { ContextCapsule, HarnessState } from '../../harness';
import type { CompactSummaryTransport, LLMService, Message } from '../llm';
import { resolveContextBudget } from '../model-context';
import { AutoCompact, type AutoCompactConfig } from './auto-compact';
import type { CompactResult } from './compact';
import { canonicalMessagesFingerprint } from './fingerprint';
import { DEFAULT_COMPACT_TARGET_RATIO } from './planner';

export interface CompactCoordinatorConfig {
  modelId: string;
  llm?: LLMService | null;
  outputReserveTokens?: number;
  targetRatio?: number;
  maxConsecutiveNoProgressAttempts?: number;
  /** Project-level summary guidance; semantic invariants always take precedence. */
  compactInstructions?: string;
  getContextCapsule?: () => ContextCapsule | undefined | null;
  getHarnessState?: () => HarnessState | undefined | null;
  backgroundSummaryTransport?: () => CompactSummaryTransport | undefined;
  onBackgroundStatus?: AutoCompactConfig['onBackgroundStatus'];
}

/**
 * Owns compact policy and provider calibration for one runtime. Manual
 * compaction deliberately bypasses the automatic policy instance so a
 * `/compact N` command cannot change the automatic 20-message retention.
 */
export class CompactCoordinator {
  private readonly automatic: AutoCompact;
  private config: CompactCoordinatorConfig;

  constructor(config: CompactCoordinatorConfig) {
    this.config = { ...config };
    this.automatic = new AutoCompact(this.toAutoConfig(config));
  }

  configure(config: Partial<CompactCoordinatorConfig>): void {
    this.config = { ...this.config, ...config };
    this.automatic.configure(this.toAutoConfig(this.config));
  }

  getAutomatic(): AutoCompact {
    return this.automatic;
  }

  cancelBackground(reason: string): void {
    this.automatic.cancelBackground(reason);
  }

  async compactManual(
    messages: Message[],
    maxMessages: number,
    focus?: string,
    budget?: { readonly safeInputBudget: number; readonly targetTokens: number },
    abortSignal?: AbortSignal
  ): Promise<CompactResult> {
    const { result } = await this.automatic.compactAtCheckpoint(
      messages,
      canonicalMessagesFingerprint(messages),
      {
        maxMessages,
        summaryOptions: { focus, instructions: this.config.compactInstructions },
        contextCapsule: this.config.getContextCapsule?.() ?? undefined,
        harnessState: this.config.getHarnessState?.() ?? undefined,
        llm: this.config.llm ?? undefined,
        compactMode: 'manual',
        abortSignal,
        safeInputBudget:
          budget?.safeInputBudget ??
          resolveContextBudget(
            this.config.modelId,
            this.config.outputReserveTokens,
            this.config.llm?.getContextWindow?.()
          ).safeInputBudget,
        targetRatio: budget
          ? budget.targetTokens / budget.safeInputBudget
          : (this.config.targetRatio ?? DEFAULT_COMPACT_TARGET_RATIO),
      },
      undefined,
      !focus && !budget
    );
    return result;
  }

  private toAutoConfig(config: CompactCoordinatorConfig): AutoCompactConfig {
    return {
      modelId: config.modelId,
      llm: config.llm,
      outputReserveTokens: config.outputReserveTokens,
      targetRatio: config.targetRatio,
      maxConsecutiveNoProgressAttempts: config.maxConsecutiveNoProgressAttempts,
      compactInstructions: config.compactInstructions,
      maxMessages: 20,
      ...(config.backgroundSummaryTransport ? { preCompactThreshold: 0.68 } : {}),
      backgroundSummaryTransport: config.backgroundSummaryTransport,
      onBackgroundStatus: config.onBackgroundStatus,
      getContextCapsule: config.getContextCapsule,
      getHarnessState: config.getHarnessState,
    };
  }
}
