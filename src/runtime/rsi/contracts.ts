export const RSI_CATEGORIES = [
  'cross_module_callers',
  'local_edit_cost',
  'missing_verification',
  'missing_tool',
] as const;

export type RsiCategory = (typeof RSI_CATEGORIES)[number];
export type RsiFeedbackResult = 'corrected' | 'failed' | 'accepted';

export type RsiDiagnosticCode =
  | 'adaptive_no_progress'
  | 'request_safety_limit'
  | 'automatic_compaction_paused'
  | 'provider_empty_output'
  | 'request_budget_reached'
  | 'capability_not_exposed'
  | 'tool_gate_denied'
  | 'tool_execution_failed'
  | 'completion_needs_verification'
  | 'unclassified_failure';

export interface RsiSelectedTurnV1 {
  readonly sessionId: string;
  readonly turnId: string;
  readonly category: RsiCategory;
  readonly result: RsiFeedbackResult;
  readonly skill?: string;
}

export interface RsiSelectionV1 {
  readonly version: 1;
  readonly repository: string;
  readonly baseCommit: string;
  readonly turns: readonly RsiSelectedTurnV1[];
}

/** Shareable metadata. Prompt text, tool arguments, and raw outputs are excluded. */
export interface RsiTurnEvidenceV1 extends RsiSelectedTurnV1 {
  readonly threadId: string;
  readonly turnCommitDigest: string;
  readonly terminal: 'completed' | 'failed' | 'interrupted';
  readonly toolReceipts: readonly {
    readonly digest: string;
    readonly name: string;
    readonly success: boolean;
  }[];
  readonly loadedSkillDigests: readonly string[];
  /** Fixture-relative aliases of whole-file reads verified against durable tool receipts. */
  readonly verifiedReads?: readonly string[];
  readonly diagnosis?: {
    readonly code: RsiDiagnosticCode;
    readonly at: number;
  };
  readonly skillProof?: {
    readonly verified: boolean;
    readonly startedAt: number;
    readonly elapsedMs: number;
    readonly descriptorDigest: string | null;
    readonly capabilityReceiptDigests: readonly string[];
    readonly promptDigests: readonly string[];
  };
}

export const RSI_POLICY_PATH = '.orion-code/rsi-policy.json';

export interface RsiPolicyV1 {
  readonly version: 1;
  readonly callerScope: 'public-interface' | 'all-edits';
  readonly priority: readonly RsiCategory[];
  readonly minimumRepeat: number;
}

export const DEFAULT_RSI_POLICY: RsiPolicyV1 = Object.freeze({
  version: 1,
  callerScope: 'public-interface',
  priority: Object.freeze([...RSI_CATEGORIES]),
  minimumRepeat: 2,
});
