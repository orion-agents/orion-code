import type { GoalRuntimeControlV2 } from '../runtime/goal-runtime-coordinator';
import type { GoalLifecycleBudgetV2 } from '../runtime/goal-lifecycle-v2';

const MAX_GOAL_OBJECTIVE_CHARS = 4_000;
const GOAL_USAGE = 'Usage: /goal [objective|status|pause|resume|budget|clear]';
const BUDGET_USAGE = 'Usage: /goal budget [--max-tokens N] [--max-elapsed-ms N]';

export type TargetGoalControlInputV2 = { readonly type: 'goal_control' } & GoalRuntimeControlV2;

export type TargetParseResult =
  | { readonly ok: true; readonly input: TargetGoalControlInputV2 }
  | { readonly ok: false; readonly error: string };

/** Parse the v0.2 Goal surface. `/target` and legacy mutations are breaking-cut removed. */
export function parseTargetCommand(rawInput: string): TargetParseResult {
  const input = rawInput.trim();
  if (!/^\/goal(?:\s|$)/u.test(input)) {
    return { ok: false, error: GOAL_USAGE };
  }
  const rest = input.slice('/goal'.length).trim();
  if (!rest || rest === 'status') {
    return { ok: true, input: { type: 'goal_control', action: 'status' } };
  }
  if (rest === 'pause' || rest === 'resume' || rest === 'clear') {
    return { ok: true, input: { type: 'goal_control', action: rest } };
  }

  if (/^budget(?:\s|$)/u.test(rest)) {
    const budget = parseBudgetFlags(rest.slice('budget'.length));
    return budget
      ? { ok: true, input: { type: 'goal_control', action: 'budget', budget } }
      : { ok: false, error: BUDGET_USAGE };
  }
  const removed = /^(?:exit|confirm|edit|replace)(?:\s|$)|^clear\s+/u.test(rest);
  if (removed) {
    return {
      ok: false,
      error: `Unsupported Goal command. ${GOAL_USAGE}`,
    };
  }
  const withBudget = /^(--(?:max-tokens|max-elapsed-ms)\b[\s\S]*?)\s+--\s+([\s\S]+)$/u.exec(rest);
  const budget = withBudget && parseBudgetFlags(withBudget[1]);
  if (/^--(?:max-tokens|max-elapsed-ms)\b/u.test(rest) && !budget) {
    return {
      ok: false,
      error: 'Usage: /goal [--max-tokens N] [--max-elapsed-ms N] -- <objective>',
    };
  }
  const objective = withBudget?.[2].trim() ?? rest;
  if (objective.length > MAX_GOAL_OBJECTIVE_CHARS) {
    return {
      ok: false,
      error: `Objective too long (${objective.length} chars, max ${MAX_GOAL_OBJECTIVE_CHARS}).`,
    };
  }
  return {
    ok: true,
    input: { type: 'goal_control', action: 'create', objective, ...(budget ? { budget } : {}) },
  };
}

function parseBudgetFlags(raw: string): GoalLifecycleBudgetV2 | undefined {
  const parts = raw.trim().split(/\s+/u);
  if (parts.length !== 2 && parts.length !== 4) return undefined;
  const budget: { maxTokens?: number; maxElapsedMs?: number } = {};
  for (let i = 0; i < parts.length; i += 2) {
    const flag = parts[i];
    const key =
      flag === '--max-tokens'
        ? 'maxTokens'
        : flag === '--max-elapsed-ms'
          ? 'maxElapsedMs'
          : undefined;
    const amount = Number(parts[i + 1]);
    if (
      !key ||
      budget[key] !== undefined ||
      !/^[0-9]+$/u.test(parts[i + 1]) ||
      !Number.isSafeInteger(amount) ||
      amount < 1
    )
      return undefined;
    budget[key] = amount;
  }
  return budget;
}

export function isTargetCommand(input: string): boolean {
  return /^\/goal(?:\s|$)/u.test(input.trimStart());
}
