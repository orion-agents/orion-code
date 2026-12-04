import { randomUUID } from 'crypto';

import { createStopDecision, type StopDecision } from '../framework/stop-decision';
import type { TaskPlanStop } from '../harness/types';
import type { TaskContextCompletionDecisionV1 } from './task-context-service';
import { digestRuntimeValue } from './protocol/canonical';
import { isRuntimeId } from './protocol/runtime-protocol-v1';

export type GoalLifecycleStatusV2 =
  | 'active'
  | 'paused'
  | 'blocked'
  | 'usage_limited'
  | 'budget_limited'
  | 'completed'
  | 'failed';

export interface GoalLifecycleBudgetV2 {
  readonly maxTokens?: number;
  readonly maxElapsedMs?: number;
}

export interface GoalLifecycleStateV2 {
  readonly version: 2;
  readonly goalId: string;
  readonly objective: string;
  readonly status: GoalLifecycleStatusV2;
  readonly generation: number;
  readonly continuationCount: number;
  readonly noProgressCount: number;
  readonly blockedCount: number;
  readonly tokensUsed: number;
  readonly elapsedMs: number;
  readonly budget: GoalLifecycleBudgetV2;
  readonly lastStopDecision?: StopDecision;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly digest: string;
}

export interface GoalTurnObservationV2 {
  readonly requestDecision?: StopDecision;
  readonly taskContextCompletion?: TaskContextCompletionDecisionV1;
  readonly madeProgress: boolean;
  readonly blocked?: string;
  readonly tokenDelta: number;
  readonly elapsedMs: number;
  readonly persistenceFailure?: string;
  readonly aborted?: boolean;
  readonly continuationMode?: 'agent' | 'manual';
  /** Present only at a per-turn resource boundary; these refs must be verified by TaskContext. */
  readonly checkpoint?: {
    readonly verificationRefs: readonly string[];
  };
}

export interface GoalTurnResolutionV2 {
  readonly state: GoalLifecycleStateV2;
  readonly scheduleContinuation: boolean;
  readonly decision?: StopDecision;
}

export interface GoalLifecycleOptionsV2 {
  readonly goalId?: string;
  readonly objective: string;
  readonly budget: GoalLifecycleBudgetV2;
  readonly clock?: () => number;
  readonly state?: GoalLifecycleStateV2;
}

const GOAL_BUDGET_RESOURCES = [
  { key: 'maxTokens', used: 'tokensUsed', flag: '--max-tokens', unit: 'tokens' },
  { key: 'maxElapsedMs', used: 'elapsedMs', flag: '--max-elapsed-ms', unit: 'ms' },
] as const;

export function isGoalBudgetStopReason(code: string | undefined): boolean {
  return code === 'goal_budget' || code === 'goal_token_budget' || code === 'goal_time_budget';
}

export function isTaskPlanStopDecision(
  decision: StopDecision | undefined
): decision is StopDecision & { reason: TaskPlanStop } {
  return (
    decision?.scope === 'request' &&
    (decision.status === 'stopped' || decision.status === 'blocked') &&
    (decision.reason.code === 'task_deferred' || decision.reason.code === 'task_step_blocked')
  );
}

/**
 * Long-lived Goal owner for lifecycle, budget and continuation only.
 * Task criteria, evidence and completion remain exclusively in TaskContext.
 */
export class GoalLifecycleServiceV2 {
  readonly serviceId = 'goal-lifecycle' as const;
  private stateValue: GoalLifecycleStateV2;
  private readonly clock: () => number;

  constructor(options: GoalLifecycleOptionsV2) {
    this.clock = options.clock ?? Date.now;
    if (options.state) {
      assertGoalLifecycleStateV2(options.state);
      const restored = options.state;
      const decision = restored.lastStopDecision;
      this.stateValue =
        restored.status === 'paused' && decision && isGoalBudgetStopReason(decision.reason.code)
          ? withDigest({
              ...withoutDigest(restored),
              status: 'budget_limited' as const,
              lastStopDecision: goalBudgetDecision(restored, decision.reason.code),
            })
          : deepFreeze(structuredClone(restored));
      return;
    }
    const objective = options.objective.trim();
    validateGoalBudget(options.budget);
    if (!objective) throw new Error('Goal objective must not be empty');
    const now = this.clock();
    this.stateValue = withDigest({
      version: 2 as const,
      goalId: options.goalId ?? randomUUID(),
      objective,
      status: 'active' as const,
      generation: 1,
      continuationCount: 0,
      noProgressCount: 0,
      blockedCount: 0,
      tokensUsed: 0,
      elapsedMs: 0,
      budget: structuredClone(options.budget),
      createdAt: now,
      updatedAt: now,
    });
    assertGoalLifecycleStateV2(this.stateValue);
  }

  get state(): GoalLifecycleStateV2 {
    return deepFreeze(structuredClone(this.stateValue));
  }

  finalizeTurn(observation: GoalTurnObservationV2): GoalTurnResolutionV2 {
    if (this.stateValue.status !== 'active') {
      return {
        state: this.state,
        scheduleContinuation: false,
        decision: this.stateValue.lastStopDecision,
      };
    }
    validateObservation(observation);
    const tokensUsed = this.stateValue.tokensUsed + observation.tokenDelta;
    const elapsedMs = this.stateValue.elapsedMs + observation.elapsedMs;
    const continuationCount = this.stateValue.continuationCount + 1;
    const noProgressCount = observation.madeProgress ? 0 : this.stateValue.noProgressCount + 1;
    const blockedCount = observation.blocked ? this.stateValue.blockedCount + 1 : 0;
    const requestReason = observation.requestDecision?.reason;
    const usage = { tokensUsed, elapsedMs, budget: this.stateValue.budget };
    const exhausted = exhaustedGoalBudget(usage);
    const budgetCode = isGoalBudgetStopReason(requestReason?.code)
      ? requestReason?.code
      : exhausted?.key === 'maxTokens'
        ? 'goal_token_budget'
        : exhausted
          ? 'goal_time_budget'
          : undefined;
    const resourceSnapshot = {
      ...observation.requestDecision?.resources,
      turns: { used: continuationCount },
      ...goalResources(usage),
    };

    let status: GoalLifecycleStatusV2 = 'active';
    let decision: StopDecision | undefined;
    if (observation.persistenceFailure) {
      status = 'failed';
      decision = goalDecision(
        'failed',
        'pause_scope',
        'persistence_error',
        observation.persistenceFailure,
        resourceSnapshot
      );
    } else if (observation.aborted || observation.requestDecision?.status === 'cancelled') {
      status = 'paused';
      decision = goalDecision(
        'cancelled',
        'pause_scope',
        'user_abort',
        'Goal paused after an interrupt.',
        resourceSnapshot
      );
    } else if (
      observation.requestDecision?.status === 'failed' &&
      (observation.requestDecision.disposition === 'resume_allowed' ||
        isProviderFailure(observation.requestDecision))
    ) {
      const quota =
        observation.requestDecision.reason.code === 'provider_quota_or_credit_exhausted';
      status = quota ? 'usage_limited' : 'paused';
      decision = goalDecision(
        'failed',
        'pause_scope',
        quota || observation.requestDecision.disposition === 'resume_allowed'
          ? observation.requestDecision.reason.code
          : 'provider_failure',
        observation.requestDecision.reason.message,
        resourceSnapshot
      );
    } else if (budgetCode) {
      status = 'budget_limited';
      decision = goalBudgetDecision(usage, budgetCode, resourceSnapshot);
    } else if (isTaskPlanStopDecision(observation.requestDecision)) {
      const { code, message } = observation.requestDecision.reason;
      status = code === 'task_step_blocked' ? 'blocked' : 'paused';
      decision = goalDecision(
        code === 'task_step_blocked' ? 'blocked' : 'stopped',
        'pause_scope',
        code,
        message,
        resourceSnapshot
      );
    } else if (observation.blocked) {
      status = 'blocked';
      decision = goalDecision(
        'blocked',
        'pause_scope',
        requestReason?.code ?? 'blocked',
        observation.blocked,
        resourceSnapshot
      );
    } else if (hasVerifiedGoalCompletion(observation.taskContextCompletion)) {
      status = 'completed';
      decision = createStopDecision({
        scope: 'goal',
        status: 'completed',
        disposition: 'finish_scope',
        reason: { code: 'verified_completion', message: 'TaskContext verified every criterion.' },
        evidence: observation.taskContextCompletion.evidence.map(ref => ({
          kind: 'verification' as const,
          source: 'task-context',
          detail: ref,
        })),
        evidenceRefs: [
          ...new Set(
            observation.taskContextCompletion.criterionResults!.flatMap(
              criterion => criterion.evidenceRefs
            )
          ),
        ],
        criterionStates: observation.taskContextCompletion.criterionResults?.map(result => ({
          id: result.criterionId,
          status: result.status,
        })),
        nextActions: [{ kind: 'inspect', label: 'Inspect the durable completion receipt.' }],
        resources: resourceSnapshot,
      });
    } else if (
      observation.requestDecision?.status === 'completed' &&
      observation.taskContextCompletion
    ) {
      status = 'paused';
      decision = goalDecision(
        'stopped',
        'pause_scope',
        'goal_verification_pending',
        'The model ended the turn. Goal verification is still pending.',
        resourceSnapshot
      );
    } else if (observation.continuationMode === 'manual') {
      status = 'paused';
      decision = goalDecision(
        'stopped',
        'pause_scope',
        'goal_manual_continuation',
        'Goal checkpoint saved. Manual continuation is enabled; use /goal resume for the next turn.',
        resourceSnapshot
      );
    } else if (observation.checkpoint) {
      decision = createStopDecision({
        scope: 'goal',
        status: 'stopped',
        disposition: 'resume_allowed',
        reason: {
          code: 'goal_checkpoint',
          message: 'Goal checkpoint saved; continuing from the durable task state.',
        },
        evidence: observation.checkpoint.verificationRefs.map(ref => ({
          kind: 'verification' as const,
          source: 'task-context',
          detail: ref,
        })),
        evidenceRefs: [...observation.checkpoint.verificationRefs],
        nextActions: [
          { kind: 'inspect', label: 'Inspect the durable checkpoint and ongoing Goal.' },
        ],
        resources: resourceSnapshot,
      });
    }

    this.stateValue = withDigest({
      version: 2 as const,
      goalId: this.stateValue.goalId,
      objective: this.stateValue.objective,
      status,
      generation: this.stateValue.generation,
      continuationCount,
      noProgressCount,
      blockedCount,
      tokensUsed,
      elapsedMs,
      budget: structuredClone(this.stateValue.budget),
      ...(decision ? { lastStopDecision: decision } : {}),
      createdAt: this.stateValue.createdAt,
      updatedAt: Math.max(this.stateValue.updatedAt + 1, this.clock()),
    });
    return {
      state: this.state,
      scheduleContinuation: status === 'active',
      ...(decision ? { decision } : {}),
    };
  }

  pause(message = 'Goal paused by user.', reason = 'user_pause'): GoalLifecycleStateV2 {
    if (this.stateValue.status !== 'active') return this.state;
    return this.transition('paused', reason, message);
  }

  resume(): GoalLifecycleStateV2 {
    if (!['paused', 'blocked', 'usage_limited'].includes(this.stateValue.status)) return this.state;
    const exhausted = exhaustedGoalBudget(this.stateValue);
    if (exhausted) {
      this.stateValue = withDigest({
        ...withoutDigest(this.stateValue),
        status: 'budget_limited' as const,
        lastStopDecision: goalBudgetDecision(this.stateValue),
        updatedAt: Math.max(this.stateValue.updatedAt + 1, this.clock()),
      });
      return this.state;
    }
    const content = {
      ...withoutDigest(this.stateValue),
      status: 'active' as const,
      generation: this.stateValue.generation + 1,
      noProgressCount: 0,
      blockedCount: 0,
      updatedAt: Math.max(this.stateValue.updatedAt + 1, this.clock()),
    };
    delete (content as { lastStopDecision?: StopDecision }).lastStopDecision;
    this.stateValue = withDigest(content);
    return this.state;
  }

  updateBudget(
    update: GoalLifecycleBudgetV2,
    ceilings: GoalLifecycleBudgetV2
  ): GoalLifecycleStateV2 {
    const state = this.stateValue;
    if (!['paused', 'blocked', 'usage_limited', 'budget_limited'].includes(state.status)) {
      throw new Error(`Goal budget cannot change while the Goal is ${state.status}.`);
    }
    validateGoalBudget(update);
    if (update.maxTokens === undefined && update.maxElapsedMs === undefined) {
      throw new Error('Specify a new total token or elapsed-time limit.');
    }
    for (const { key, used, flag, unit } of GOAL_BUDGET_RESOURCES) {
      const next = update[key];
      if (next === undefined) continue;
      const ceiling = ceilings[key];
      if (ceiling !== undefined && next > ceiling) {
        throw new Error(`${flag} exceeds the configured ceiling of ${ceiling} ${unit}.`);
      }
      if (next <= Math.max(state.budget[key] ?? 0, state[used])) {
        throw new Error(
          `${flag} must exceed the saved limit and the ${state[used]} ${unit} already used.`
        );
      }
    }
    const budget = { ...state.budget, ...update };
    const usage = { ...state, budget };
    const exhausted = exhaustedGoalBudget(usage);
    const status = state.status === 'budget_limited' && !exhausted ? 'paused' : state.status;
    const resources = { turns: { used: state.continuationCount }, ...goalResources(usage) };
    const decision =
      status === 'budget_limited'
        ? goalBudgetDecision(usage, undefined, resources)
        : state.status === 'budget_limited'
          ? goalDecision(
              'stopped',
              'pause_scope',
              'goal_budget_updated',
              'Goal budget updated. Use /goal resume to continue from the saved checkpoint.',
              resources
            )
          : state.lastStopDecision && createStopDecision({ ...state.lastStopDecision, resources });
    this.stateValue = withDigest({
      ...withoutDigest(state),
      budget,
      status,
      ...(decision ? { lastStopDecision: decision } : {}),
      updatedAt: Math.max(state.updatedAt + 1, this.clock()),
    });
    return this.state;
  }

  private transition(
    status: GoalLifecycleStatusV2,
    code: string,
    message: string
  ): GoalLifecycleStateV2 {
    const decision = goalDecision(
      status === 'failed' ? 'failed' : 'stopped',
      'pause_scope',
      code,
      message,
      {
        turns: { used: this.stateValue.continuationCount },
        ...goalResources(this.stateValue),
      }
    );
    this.stateValue = withDigest({
      ...withoutDigest(this.stateValue),
      status,
      lastStopDecision: decision,
      updatedAt: Math.max(this.stateValue.updatedAt + 1, this.clock()),
    });
    return this.state;
  }
}

function hasVerifiedGoalCompletion(
  completion: TaskContextCompletionDecisionV1 | undefined
): completion is TaskContextCompletionDecisionV1 {
  const criteria = completion?.criterionResults;
  return (
    completion?.canComplete === true &&
    completion.missing.length === 0 &&
    !!criteria?.length &&
    criteria.every(
      criterion =>
        criterion.status === 'waived' ||
        (criterion.status === 'passed' && criterion.evidenceRefs.length > 0)
    )
  );
}

export function assertGoalLifecycleStateV2(state: GoalLifecycleStateV2): void {
  const { digest, ...content } = state;
  if (
    state.version !== 2 ||
    !isRuntimeId(state.goalId) ||
    !state.objective.trim() ||
    digestRuntimeValue(content) !== digest
  ) {
    throw new Error('GoalLifecycleStateV2 failed integrity validation');
  }
  validateGoalBudget(state.budget);
  for (const value of [
    state.generation,
    state.continuationCount,
    state.noProgressCount,
    state.blockedCount,
    state.tokensUsed,
    state.elapsedMs,
  ]) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error('Goal lifecycle counters must be non-negative safe integers');
    }
  }
}

type GoalUsage = Pick<GoalLifecycleStateV2, 'budget' | 'tokensUsed' | 'elapsedMs'>;

function exhaustedGoalBudget(usage: GoalUsage): (typeof GOAL_BUDGET_RESOURCES)[number] | undefined {
  return GOAL_BUDGET_RESOURCES.find(({ key, used }) => {
    const limit = usage.budget[key];
    return limit !== undefined && usage[used] >= limit;
  });
}

function goalResources({ budget, tokensUsed, elapsedMs }: GoalUsage): StopDecision['resources'] {
  return {
    tokens: {
      used: tokensUsed,
      ...(budget.maxTokens === undefined ? {} : { limit: budget.maxTokens }),
    },
    elapsedMs: {
      used: elapsedMs,
      ...(budget.maxElapsedMs === undefined ? {} : { limit: budget.maxElapsedMs }),
    },
  };
}

function goalBudgetDecision(
  usage: GoalUsage,
  code?: string,
  resources = goalResources(usage)
): StopDecision {
  const exhausted = GOAL_BUDGET_RESOURCES.filter(({ key, used }) => {
    const limit = usage.budget[key];
    return limit !== undefined && usage[used] >= limit;
  });
  const affected = exhausted.length
    ? exhausted
    : GOAL_BUDGET_RESOURCES.filter(({ key }) =>
        code === 'goal_token_budget' ? key === 'maxTokens' : key === 'maxElapsedMs'
      );
  const command = `/goal budget ${affected.map(({ flag }) => `${flag} <new-total>`).join(' ')}`;
  const limits = affected
    .map(({ key, used, unit }) => `${usage[used]}/${usage.budget[key] ?? 'unlimited'} ${unit}`)
    .join(', ');
  const message = `Goal budget reached (${limits}). Progress saved. Use ${command}, then /goal resume.`;
  return createStopDecision({
    scope: 'goal',
    status: 'stopped',
    disposition: 'pause_scope',
    reason: {
      code: code ?? (affected[0]?.key === 'maxTokens' ? 'goal_token_budget' : 'goal_time_budget'),
      message,
    },
    evidence: [{ kind: 'resource_limit', source: 'goal-lifecycle-v2', detail: limits }],
    nextActions: [
      {
        kind: 'inspect',
        label: 'Inspect the saved Goal usage and checkpoint.',
        command: '/goal status',
      },
      { kind: 'raise_budget', label: 'Authorize a higher total, then resume.', command },
    ],
    resumable: false,
    resources,
  });
}

function goalDecision(
  status: StopDecision['status'],
  disposition: StopDecision['disposition'],
  code: string,
  message: string,
  resources: StopDecision['resources']
): StopDecision {
  return createStopDecision({
    scope: 'goal',
    status,
    disposition,
    reason: { code, message },
    evidence: [{ kind: 'runtime', source: 'goal-lifecycle-v2', detail: message }],
    nextActions:
      code === 'persistence_error'
        ? [{ kind: 'inspect', label: 'Inspect the saved Goal state.' }]
        : [
            { kind: 'inspect', label: 'Inspect the durable Goal state.' },
            {
              kind: 'resume',
              label: 'Resume after resolving the stop condition.',
              command: '/goal resume',
            },
          ],
    resumable: code !== 'persistence_error',
    resources,
  });
}

function isProviderFailure(decision: StopDecision): boolean {
  return (
    decision.evidence.some(item => item.kind === 'provider') ||
    /provider|network|auth|rate.?limit/iu.test(decision.reason.code)
  );
}

export function validateGoalBudget(budget: GoalLifecycleBudgetV2): void {
  if (
    !budget ||
    typeof budget !== 'object' ||
    Array.isArray(budget) ||
    GOAL_BUDGET_RESOURCES.some(({ key }) => {
      const value = budget[key];
      return value !== undefined && (!Number.isSafeInteger(value) || value <= 0);
    })
  ) {
    throw new Error('Goal budget values must be positive safe integers');
  }
}

function validateObservation(observation: GoalTurnObservationV2): void {
  for (const [name, value] of [
    ['tokenDelta', observation.tokenDelta],
    ['elapsedMs', observation.elapsedMs],
  ] as const) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error(`${name} must be a non-negative safe integer`);
    }
  }
}

function withDigest<T extends Record<string, unknown>>(
  content: T
): T & { readonly digest: string } {
  return deepFreeze({ ...content, digest: digestRuntimeValue(content) });
}

function withoutDigest(state: GoalLifecycleStateV2): Omit<GoalLifecycleStateV2, 'digest'> {
  const { digest: _digest, ...content } = state;
  void _digest;
  return structuredClone(content);
}

function deepFreeze<T>(value: T): T {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const entry of Object.values(value as Record<string, unknown>)) deepFreeze(entry);
  return value;
}
