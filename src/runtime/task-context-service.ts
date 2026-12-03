import { HarnessKernel } from '../harness/context-harness';
import type { PromptAssemblyOptions } from '../harness/assembler';
import type { CreateTurnSummaryInput } from '../harness/turn-summary';
import type {
  CapabilityProfileInput,
  CompletionGateResult,
  ContextCapsule,
  DriftCheckResult,
  HarnessConfig,
  HarnessProgressState,
  HarnessState,
  IntentUpdate,
  TaskContract,
  TaskTodoObservation,
  TaskWorkspaceAction,
  ToolResultObservation,
  TurnSummary,
} from '../harness/types';
import type { LLMResponse, Message } from '../services/llm';
import type { TodoWriteAdjustment } from '../framework/tool-state';

export type DeepReadonly<T> = T extends (...args: never[]) => unknown
  ? T
  : T extends readonly (infer U)[]
    ? readonly DeepReadonly<U>[]
    : T extends object
      ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
      : T;

export interface TaskContextServiceOptions {
  readonly cwd: string;
  readonly modelId: string;
  readonly state?: HarnessState;
  readonly config?: HarnessConfig;
  readonly revision?: number;
  readonly requireLocalVerificationReceipt?: boolean;
  readonly captureVerificationWorkspace?: () => string | null;
}

export interface TaskContextToolInput {
  readonly name: string;
  readonly args: Record<string, unknown>;
}

export type TaskContextToolResultInput = ToolResultObservation;

export interface TaskContextAppliedSkill {
  readonly name: string;
  readonly source?: string;
  readonly tools?: string[];
}

export interface TaskContextCriterionWaiver {
  readonly authorizedBy: 'user';
  readonly reason: string;
  readonly at?: number;
  readonly sourceRef?: string;
}

export type TaskContextTurnInput = Omit<CreateTurnSummaryInput, 'turn' | 'taskEpoch' | 'intent'> & {
  readonly intent?: IntentUpdate;
};

export type TaskContextCompletionDecisionV1 = DeepReadonly<
  CompletionGateResult & {
    version: 1;
    revision: number;
    auditedAt: number;
  }
>;

export interface TaskContextSnapshotV1 {
  readonly version: 1;
  readonly revision: number;
  readonly taskEpoch: number;
  readonly updatedAt: number;
  readonly state: DeepReadonly<HarnessState>;
}

export interface TaskContextExplanation {
  readonly contract: DeepReadonly<TaskContract> | undefined;
  readonly recentIntents: readonly DeepReadonly<IntentUpdate>[];
  readonly capsule: DeepReadonly<ContextCapsule> | undefined;
  readonly assemblyStats: DeepReadonly<HarnessState['promptAssemblyStats']>;
  readonly ledgerSize: number;
  readonly evidenceSize: number;
  readonly turnSummaryCount: number;
}

/**
 * The sole in-memory owner of task contract, evidence, progress and completion semantics.
 * Persistence and Goal lifecycle deliberately remain outside this contract.
 */
export interface TaskContextService {
  readonly serviceId: 'task-context';
  readonly revision: number;
  observeUserInput(input: string, goalTaskId?: string): DeepReadonly<IntentUpdate> | undefined;
  observeGoalSteering(input: string, goalId: string): void;
  classifyIntent(input: string): DeepReadonly<IntentUpdate>;
  observeCapability(input: CapabilityProfileInput): DeepReadonly<HarnessState['capabilityProfile']>;
  assembleMessages(messages: Message[], options?: PromptAssemblyOptions): Message[];
  observeAssistantResponse(response: LLMResponse): void;
  observeAppliedSkills(skills: TaskContextAppliedSkill[]): void;
  checkToolUse(input: TaskContextToolInput): DeepReadonly<DriftCheckResult>;
  observeToolResult(input: TaskContextToolResultInput): void;
  observeVerificationWorkspace(fingerprint: string | null): void;
  refreshVerificationWorkspace(capture?: () => string | null): void;
  noteIndeterminateWorkspaceChange(): void;
  observeTurn(input: TaskContextTurnInput): DeepReadonly<TurnSummary> | undefined;
  activeTaskTodo(): string | undefined;
  hasTaskTodos(): boolean;
  missingExecutionChecklist(action?: TaskWorkspaceAction): string | undefined;
  prepareTaskPlanStopCheck(): ReturnType<HarnessKernel['prepareTaskPlanStopCheck']>;
  requiresVerification(): boolean;
  recordTaskTodoReceipt(step: string, observation: TaskTodoObservation): void;
  updateTaskTodos(
    todos: NonNullable<HarnessState['taskTodos']>,
    blockedReason?: string
  ): TodoWriteAdjustment | string | undefined;
  progressState(): HarnessProgressState;
  recordProgress(baseline: HarnessProgressState, unconfirmedWorkspaceRevisions?: number): void;
  auditCompletion(
    enforceTaskTodos?: boolean,
    requireEveryCriterion?: boolean
  ): TaskContextCompletionDecisionV1;
  completionBlockedMessage(result: CompletionGateResult): Message;
  toolBlockedResult(result: DriftCheckResult): string;
  linkEvidence(criterionId: string, evidenceRef: string): boolean;
  authorizeCriterionWaiver(criterionId: string, waiver: TaskContextCriterionWaiver): boolean;
  getContract(): DeepReadonly<TaskContract> | undefined;
  getIntentHistory(): readonly DeepReadonly<IntentUpdate>[];
  getCapsule(): DeepReadonly<ContextCapsule> | undefined;
  explain(): TaskContextExplanation;
  snapshot(): DeepReadonly<TaskContextSnapshotV1>;
  restoreGoalCheckpoint(state: HarnessState, revision: number): void;
  /** Mutable clone intended for the future atomic TurnCommit owner. */
  exportState(): HarnessState;
}

function deepFreeze<T>(value: T): DeepReadonly<T> {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) {
    return value as DeepReadonly<T>;
  }
  for (const nested of Object.values(value as Record<string, unknown>)) {
    deepFreeze(nested);
  }
  return Object.freeze(value) as DeepReadonly<T>;
}

function immutableClone<T>(value: T): DeepReadonly<T> {
  return deepFreeze(structuredClone(value));
}

class HarnessKernelTaskContextService implements TaskContextService {
  readonly serviceId = 'task-context' as const;

  private kernel: HarnessKernel;
  private readonly captureVerificationWorkspace?: () => string | null;
  private revisionValue: number;

  constructor(private readonly options: TaskContextServiceOptions) {
    if (!Number.isSafeInteger(options.revision ?? 0) || (options.revision ?? 0) < 0) {
      throw new RangeError('TaskContext revision must be a non-negative safe integer.');
    }
    this.revisionValue = options.revision ?? 0;
    this.captureVerificationWorkspace = options.captureVerificationWorkspace;
    this.kernel = this.createKernel(options.state);
  }

  private createKernel(state: HarnessState | undefined): HarnessKernel {
    return new HarnessKernel({
      cwd: this.options.cwd,
      modelId: this.options.modelId,
      state: state ? structuredClone(state) : undefined,
      config: { completionGate: 'block', ...this.options.config },
      requireLocalVerificationReceipt: this.options.requireLocalVerificationReceipt,
    });
  }

  get revision(): number {
    return this.revisionValue;
  }

  observeUserInput(input: string, goalTaskId?: string): DeepReadonly<IntentUpdate> | undefined {
    const result = this.mutate(() => this.kernel.updateContractFromUserInput(input, goalTaskId));
    this.refreshVerificationWorkspace();
    return result ? immutableClone(result) : undefined;
  }

  observeGoalSteering(input: string, goalId: string): void {
    this.mutate(() => this.kernel.observeGoalSteering(input, goalId));
  }

  classifyIntent(input: string): DeepReadonly<IntentUpdate> {
    return immutableClone(this.kernel.classifyIntent(input));
  }

  observeCapability(
    input: CapabilityProfileInput
  ): DeepReadonly<HarnessState['capabilityProfile']> {
    return immutableClone(this.mutate(() => this.kernel.updateCapabilityProfile(input)));
  }

  assembleMessages(messages: Message[], options: PromptAssemblyOptions = {}): Message[] {
    return this.mutate(() => this.kernel.assembleMessages(messages, options));
  }

  observeAssistantResponse(response: LLMResponse): void {
    this.mutate(() => this.kernel.recordAssistantResponse(response));
  }

  observeAppliedSkills(skills: TaskContextAppliedSkill[]): void {
    this.mutate(() => this.kernel.recordAppliedSkills(skills));
  }

  checkToolUse(input: TaskContextToolInput): DeepReadonly<DriftCheckResult> {
    return immutableClone(this.mutate(() => this.kernel.beforeToolUse(input)));
  }

  observeToolResult(input: TaskContextToolResultInput): void {
    this.mutate(() => this.kernel.recordToolResult(input));
  }

  observeVerificationWorkspace(fingerprint: string | null): void {
    this.mutate(() => this.kernel.observeVerificationWorkspace(fingerprint));
  }

  refreshVerificationWorkspace(capture = this.captureVerificationWorkspace): void {
    if (capture && this.kernel.hasCurrentWorkspaceVerification(true)) {
      this.observeVerificationWorkspace(capture());
    }
  }

  noteIndeterminateWorkspaceChange(): void {
    this.mutate(() => this.kernel.noteIndeterminateWorkspaceChange());
  }

  observeTurn(input: TaskContextTurnInput): DeepReadonly<TurnSummary> | undefined {
    const result = this.mutate(() => this.kernel.ingestTurn(input));
    return result ? immutableClone(result) : undefined;
  }

  activeTaskTodo(): string | undefined {
    return this.kernel.activeTaskTodo();
  }

  hasTaskTodos(): boolean {
    return this.kernel.hasTaskTodos();
  }

  missingExecutionChecklist(action?: TaskWorkspaceAction): string | undefined {
    return this.kernel.missingExecutionChecklist(action);
  }

  prepareTaskPlanStopCheck(): ReturnType<HarnessKernel['prepareTaskPlanStopCheck']> {
    return this.kernel.prepareTaskPlanStopCheck();
  }

  requiresVerification(): boolean {
    return this.kernel.requiresVerification();
  }

  recordTaskTodoReceipt(step: string, observation: TaskTodoObservation): void {
    this.mutate(() => this.kernel.recordTaskTodoReceipt(step, observation));
  }

  updateTaskTodos(
    todos: NonNullable<HarnessState['taskTodos']>,
    blockedReason?: string
  ): TodoWriteAdjustment | string | undefined {
    if (todos.some(todo => todo.status === 'completed')) this.refreshVerificationWorkspace();
    return this.mutate(() => this.kernel.updateTaskTodos(todos, blockedReason));
  }

  progressState(): HarnessProgressState {
    return this.kernel.progressState();
  }

  recordProgress(baseline: HarnessProgressState, unconfirmedWorkspaceRevisions?: number): void {
    this.mutate(() => this.kernel.recordProgress(baseline, unconfirmedWorkspaceRevisions));
  }

  auditCompletion(
    enforceTaskTodos = false,
    requireEveryCriterion = false
  ): TaskContextCompletionDecisionV1 {
    this.refreshVerificationWorkspace();
    const result = this.mutate(() =>
      this.kernel.beforeComplete(enforceTaskTodos, requireEveryCriterion)
    );
    return immutableClone({
      ...result,
      version: 1 as const,
      revision: this.revisionValue,
      auditedAt: Date.now(),
    });
  }

  completionBlockedMessage(result: CompletionGateResult): Message {
    return this.kernel.asCompletionBlockedMessage(result);
  }

  toolBlockedResult(result: DriftCheckResult): string {
    return this.kernel.asToolBlockedResult(result);
  }

  linkEvidence(criterionId: string, evidenceRef: string): boolean {
    return this.mutate(() => this.kernel.linkEvidenceToCriterion(criterionId, evidenceRef));
  }

  authorizeCriterionWaiver(criterionId: string, waiver: TaskContextCriterionWaiver): boolean {
    return this.mutate(() => this.kernel.authorizeCriterionWaiver(criterionId, waiver));
  }

  getContract(): DeepReadonly<TaskContract> | undefined {
    const contract = this.kernel.getContract();
    return contract ? immutableClone(contract) : undefined;
  }

  getIntentHistory(): readonly DeepReadonly<IntentUpdate>[] {
    return immutableClone(this.kernel.getIntentHistory());
  }

  getCapsule(): DeepReadonly<ContextCapsule> | undefined {
    const capsule = this.kernel.getCapsule();
    return capsule ? immutableClone(capsule) : undefined;
  }

  explain(): TaskContextExplanation {
    return immutableClone(this.kernel.explain());
  }

  snapshot(): DeepReadonly<TaskContextSnapshotV1> {
    const state = this.kernel.toJSON();
    return immutableClone({
      version: 1 as const,
      revision: this.revisionValue,
      taskEpoch: state.taskEpoch ?? 1,
      updatedAt: state.updatedAt,
      state,
    });
  }

  exportState(): HarnessState {
    return structuredClone(this.kernel.toJSON());
  }

  restoreGoalCheckpoint(state: HarnessState, revision: number): void {
    const counts = this.kernel.progressState().progressCountedByReason;
    this.kernel = this.createKernel({
      ...state,
      progressState: {
        schemaVersion: 1,
        ...state.progressState,
        ...(counts ? { progressCountedByReason: counts } : {}),
      },
    });
    this.revisionValue = Math.max(this.revisionValue, revision) + 1;
  }

  private mutate<T>(operation: () => T): T {
    const before = this.kernel.toJSON().updatedAt;
    const result = operation();
    if (this.kernel.toJSON().updatedAt !== before) this.revisionValue++;
    return result;
  }
}

export function createTaskContextService(options: TaskContextServiceOptions): TaskContextService {
  return new HarnessKernelTaskContextService(options);
}
