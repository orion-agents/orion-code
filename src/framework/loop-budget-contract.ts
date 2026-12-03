export type LoopBudgetBaseProfile = 'default' | 'complex' | 'release';
export type LoopBudgetSource = LoopBudgetBaseProfile | 'config';

export interface LoopBudget {
  /** Shared compression allowance; each result retains up to 2 KiB recovery visibility after exhaustion. */
  maxModelVisibleToolBytes: number;
  /** Budget source after config overrides are applied. */
  profile?: LoopBudgetSource;
  /** Profile selected before config overrides, when applicable. */
  baseProfile?: LoopBudgetBaseProfile;
  /** Whether user/global/env config changed one or more numeric budget fields. */
  configOverride?: boolean;
}

export const DEFAULT_LOOP_BUDGET: Readonly<LoopBudget> = Object.freeze({
  maxModelVisibleToolBytes: 64 * 1024,
  profile: 'default',
  baseProfile: 'default',
  configOverride: false,
});
