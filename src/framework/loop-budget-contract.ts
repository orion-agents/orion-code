export type LoopBudgetBaseProfile = 'default' | 'complex' | 'release';
export type LoopBudgetSource = LoopBudgetBaseProfile | 'config';
export type RequestBudgetPolicy = 'adaptive' | 'fixed';

/** A last-resort foreground guard, independent of normal request checkpoints. */
export const ADAPTIVE_REQUEST_SAFETY_LIMIT = 256;

export interface LoopBudget {
  /** Strict maximum in fixed mode, initial review checkpoint in adaptive mode. */
  maxLlmRequestsPerUserTurn: number;
  /** Fixed for explicitly configured request caps and non-foreground owners. */
  requestPolicy?: RequestBudgetPolicy;
  /** Maximum tool calls allowed for one user turn before stopping. */
  maxToolCallsPerUserTurn: number;
  /** Consecutive single read-only tool turns before injecting a batch_read hint. */
  maxReadOnlyFragmentation: number;
  /** Shared compression allowance; each result retains up to 2 KiB recovery visibility after exhaustion. */
  maxModelVisibleToolBytes: number;
  /** Budget source after config overrides are applied. */
  profile?: LoopBudgetSource;
  /** Adaptive profile selected before config overrides, when applicable. */
  baseProfile?: LoopBudgetBaseProfile;
  /** Whether user/global/env config changed one or more numeric budget fields. */
  configOverride?: boolean;
}

export const DEFAULT_LOOP_BUDGET: Readonly<LoopBudget> = Object.freeze({
  maxLlmRequestsPerUserTurn: 24,
  requestPolicy: 'adaptive',
  maxToolCallsPerUserTurn: 120,
  maxReadOnlyFragmentation: 3,
  maxModelVisibleToolBytes: 64 * 1024,
  profile: 'default',
  baseProfile: 'default',
  configOverride: false,
});
