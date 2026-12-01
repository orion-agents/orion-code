import type { TurnCommitV1 } from '../turn-commit';
import type { RsiDiagnosticCode } from './contracts';

type Route = 'harness' | 'operator' | 'needs_feedback';

export const RSI_DIAGNOSES = {
  adaptive_no_progress: {
    route: 'harness',
    verify:
      'Replay the stopped loop with its tool-result sequence. Verify useful progress resumes and a genuinely stagnant loop still stops.',
  },
  request_safety_limit: {
    route: 'harness',
    verify:
      'Replay the trajectory against the same task and inspect how many requests show measurable progress before deciding if the safety limit is appropriate.',
  },
  automatic_compaction_paused: {
    route: 'harness',
    verify:
      'Reproduce the pause with an equivalent context-pressure fixture. Verify compaction plus durable suffix preservation and resume.',
  },
  capability_not_exposed: {
    route: 'harness',
    verify:
      'Replay tool selection and verify whether the tool was registered, permitted, and exposed in the corresponding Step Snapshot.',
  },
  provider_empty_output: {
    route: 'operator',
    verify:
      'Replay a provider response with no visible answer and compare provider/Runtime outcomes before attributing the failure.',
  },
  request_budget_reached: {
    route: 'operator',
    verify:
      'Check whether this task had an explicit request or time budget before treating the stop as a harness regression.',
  },
  tool_gate_denied: {
    route: 'operator',
    verify: 'Inspect the recorded policy, approval, or sandbox decision for this task.',
  },
  tool_execution_failed: {
    route: 'needs_feedback',
    verify:
      'Check whether the task recovered after the failed tool call; report the actual unmet outcome before proposing a change.',
  },
  completion_needs_verification: {
    route: 'needs_feedback',
    verify:
      'Confirm which completion criterion was unmet and whether a project Skill could have directed the agent to the missing check.',
  },
  unclassified_failure: {
    route: 'needs_feedback',
    verify:
      'Review the failed turn and record the expected outcome and independently reproduced cause.',
  },
} as const satisfies Record<RsiDiagnosticCode, { route: Route; verify: string }>;

const STOP_CODES: ReadonlyMap<string, RsiDiagnosticCode> = new Map([
  ['no_progress_after_recovery', 'adaptive_no_progress'],
  ['request_safety_limit', 'request_safety_limit'],
  ['budget_paused_compact_pending', 'automatic_compaction_paused'],
  ['empty_output', 'provider_empty_output'],
  ['no_visible_output', 'provider_empty_output'],
  ['llm_request_budget', 'request_budget_reached'],
  ['budget_exhausted_without_progress', 'request_budget_reached'],
  ['user_hard_budget_reached', 'request_budget_reached'],
]);

function parseObject(value: string | undefined): Record<string, unknown> | undefined {
  try {
    const parsed = value ? JSON.parse(value) : undefined;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    // Legacy TurnCommit outcomes may be plain text. Only typed facts drive diagnosis.
    return undefined;
  }
}

function reasonCode(decision: unknown): string | undefined {
  const reason = (decision as { reason?: { code?: unknown } } | undefined)?.reason;
  return typeof reason?.code === 'string' ? reason.code : undefined;
}

export function diagnoseRsiTurn(
  commit: Pick<TurnCommitV1, 'terminal' | 'outcome' | 'stopDecision'>,
  failures: ReadonlySet<string>
): RsiDiagnosticCode | undefined {
  const outcome = parseObject(commit.outcome);
  const reason = reasonCode(outcome?.stopDecision) ?? reasonCode(parseObject(commit.stopDecision));
  const known = reason === undefined ? undefined : STOP_CODES.get(reason);
  if (known) return known;
  if (outcome?.finishReason === 'compact_paused') return 'automatic_compaction_paused';
  if (outcome?.finishReason === 'budget_exceeded') return 'request_budget_reached';
  if (outcome?.finishReason === 'completion_gate' || reason === 'completion_gate') {
    return 'completion_needs_verification';
  }
  // A tool can be denied or fail during an otherwise successful turn that recovered.
  if (commit.terminal === 'completed' && outcome?.finishReason !== 'blocked') return undefined;
  if (failures.has('approval') || failures.has('policy') || failures.has('sandbox')) {
    return 'tool_gate_denied';
  }
  if (failures.has('capability')) return 'capability_not_exposed';
  if (failures.has('execute')) return 'tool_execution_failed';
  return 'unclassified_failure';
}
