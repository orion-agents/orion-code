import { randomUUID } from 'crypto';

import { createStopDecision, type StopDecision } from '../framework/stop-decision';
import type { TaskPlanStop } from '../harness/types';
import type { TaskContextCompletionDecisionV1 } from './task-context-service';
import { digestRuntimeValue } from './protocol/canonical';
import { isRuntimeId } from './protocol/runtime-protocol-v1';

export type GoalLifecycleStatusV2 = 'active' | 'paused' | 'completed' | 'failed';

export interface GoalLifecycleBudgetV2 {
  readonly maxTokens: number;
  readonly maxElapsedMs: number;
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
    readonly unfinishedPlan: boolean;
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

const MAX_NO_PROGRESS_TURNS = 3;
const MAX_BLOCKED_CONTINUATIONS = 2;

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
      this.stateValue = deepFreeze(structuredClone(options.state));
      return;
    }
    const objective = options.objective.trim();
    validateBudget(options.budget);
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
    const budgetReason =
      requestReason && isGoalBudgetStopReason(requestReason.code) ? requestReason : undefined;
    const tokenBudgetReached = tokensUsed >= this.stateValue.budget.maxTokens;
    const timeBudgetReached = elapsedMs >= this.stateValue.budget.maxElapsedMs;
    const resourceSnapshot = {
      ...observation.requestDecision?.resources,
      turns: { used: continuationCount },
      tokens: { used: tokensUsed, limit: this.stateValue.budget.maxTokens },
      elapsedMs: { used: elapsedMs, limit: this.stateValue.budget.maxElapsedMs },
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
      status = 'paused';
      decision = goalDecision(
        'failed',
        'pause_scope',
        observation.requestDecision.disposition === 'resume_allowed'
          ? observation.requestDecision.reason.code
          : 'provider_failure',
        observation.requestDecision.reason.message,
        resourceSnapshot
      );
    } else if (budgetReason || tokenBudgetReached || timeBudgetReached) {
      status = 'paused';
      const code =
        budgetReason?.code ?? (tokenBudgetReached ? 'goal_token_budget' : 'goal_time_budget');
      const message =
        budgetReason?.message ??
        (tokenBudgetReached
          ? 'Goal token allowance reached.'
          : 'Goal elapsed time allowance reached.');
      decision = goalDecision(
        'stopped',
        'pause_scope',
        code,
        `${message} The saved budget cannot be reset by resume. Inspect the receipts, then clear and explicitly create a new Goal with an appropriate budget.`,
        resourceSnapshot
      );
    } else if (isTaskPlanStopDecision(observation.requestDecision)) {
      const { code, message } = observation.requestDecision.reason;
      status = 'paused';
      decision = goalDecision(
        code === 'task_step_blocked' ? 'blocked' : 'stopped',
        'pause_scope',
        code,
        message,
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
    } else if (blockedCount >= MAX_BLOCKED_CONTINUATIONS) {
      status = 'paused';
      decision = goalDecision(
        'blocked',
        'pause_scope',
        'blocked',
        observation.blocked ?? 'Goal remained blocked.',
        resourceSnapshot
      );
    } else if (noProgressCount >= MAX_NO_PROGRESS_TURNS) {
      status = 'paused';
      decision = goalDecision(
        'stopped',
        'pause_scope',
        'no_progress',
        `Goal made no observable progress for ${MAX_NO_PROGRESS_TURNS} turns.`,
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
      const verified =
        observation.checkpoint.unfinishedPlan && observation.checkpoint.verificationRefs.length > 0;
      status = verified ? 'active' : 'paused';
      decision = createStopDecision({
        scope: 'goal',
        status: 'stopped',
        disposition: verified ? 'resume_allowed' : 'pause_scope',
        reason: {
          code: verified ? 'goal_checkpoint' : 'goal_checkpoint_unverified',
          message: verified
            ? 'Goal checkpoint saved with fresh successful verification and an unfinished plan; continuing automatically.'
            : 'Goal checkpoint saved. Automatic continuation requires an unfinished plan and fresh successful verification from this turn; inspect the evidence, then use /goal resume.',
        },
        evidence: observation.checkpoint.verificationRefs.map(ref => ({
          kind: 'verification' as const,
          source: 'task-context',
          detail: ref,
        })),
        evidenceRefs: [...observation.checkpoint.verificationRefs],
        nextActions: verified
          ? [{ kind: 'inspect', label: 'Inspect the durable checkpoint and ongoing Goal.' }]
          : [
              {
                kind: 'resume',
                label: 'Resume after inspecting the checkpoint.',
                command: '/goal resume',
              },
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
    if (this.stateValue.status !== 'paused') return this.state;
    if (
      isGoalBudgetStopReason(this.stateValue.lastStopDecision?.reason.code) ||
      this.stateValue.tokensUsed >= this.stateValue.budget.maxTokens ||
      this.stateValue.elapsedMs >= this.stateValue.budget.maxElapsedMs
    )
      return this.state;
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
        tokens: { used: this.stateValue.tokensUsed, limit: this.stateValue.budget.maxTokens },
        elapsedMs: { used: this.stateValue.elapsedMs, limit: this.stateValue.budget.maxElapsedMs },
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
  validateBudget(state.budget);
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

function goalDecision(
  status: StopDecision['status'],
  disposition: StopDecision['disposition'],
  code: string,
  message: string,
  resources: StopDecision['resources']
): StopDecision {
  const exhaustedBudget = isGoalBudgetStopReason(code);
  return createStopDecision({
    scope: 'goal',
    status,
    disposition,
    reason: { code, message },
    evidence: [{ kind: 'runtime', source: 'goal-lifecycle-v2', detail: message }],
    nextActions: exhaustedBudget
      ? [
          { kind: 'inspect', label: 'Inspect the saved Goal usage and receipts.' },
          {
            kind: 'change_input',
            label: 'Explicitly clear and create a new Goal after configuring its total budget.',
          },
        ]
      : [
          { kind: 'inspect', label: 'Inspect the durable Goal state.' },
          {
            kind: 'resume',
            label: 'Resume after resolving the stop condition.',
            command: '/goal resume',
          },
        ],
    ...(exhaustedBudget ? { resumable: false } : {}),
    resources,
  });
}

function isProviderFailure(decision: StopDecision): boolean {
  return (
    decision.evidence.some(item => item.kind === 'provider') ||
    /provider|network|auth|rate.?limit/iu.test(decision.reason.code)
  );
}

function validateBudget(budget: GoalLifecycleBudgetV2): void {
  if (
    !Number.isSafeInteger(budget.maxTokens) ||
    budget.maxTokens <= 0 ||
    !Number.isSafeInteger(budget.maxElapsedMs) ||
    budget.maxElapsedMs <= 0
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
