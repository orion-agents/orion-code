import { createHash } from 'crypto';
import { basename, isAbsolute, relative, resolve, sep } from 'path';
import type { LLMResponse, Message } from '../services/llm';
import { redactTraceText } from '../services/redaction';
import type { TodoItem, TodoWriteAdjustment } from '../framework/tool-state';
import { parseToolResultEnvelope } from '../framework/tool-serializer';
import { createStopDecision } from '../framework/stop-decision';
import {
  classifyDirectVerificationCommand,
  isLocalVerificationKind,
  LOCAL_VERIFICATION_KINDS,
} from '../framework/verification-command';
import { buildHarnessContext, type PromptAssemblyOptions } from './assembler';
import { createCapabilityProfile } from './capability-profile';
import { createContextCapsule } from './capsule';
import { isReadOnlyQuestion } from './clarification';
import { createTaskContract, updateTaskContract } from './contract';
import { checkToolDrift, evaluateCompletionGate, hasExplicitVerificationNeed } from './drift-guard';
import { buildEvidenceIndex, bumpIncludedEvidence } from './evidence';
import { bindUnspecifiedVerification, goalVerificationCorrection } from './goal-verification';
import { classifyIntent, shouldReplaceActiveInstruction } from './intent';
import { ContextLedger } from './ledger';
import { ProgressController } from './progress-controller';
import { upgradeHarnessState } from './state';
import { StopController } from './stop-controller';
import {
  clarifiesTodoFileTarget,
  executionChecklistIssue,
  isImplementationTodo,
  todoFileTargets,
  TASK_RECOVERY_STRATEGY_HISTORY_LIMIT,
  requestedTaskDeferral,
  requestedWorkspaceChanges,
  workspaceChangeTargets,
} from './task-checklist';
import { createTurnSummary, type CreateTurnSummaryInput } from './turn-summary';
import {
  isTrustedEvidence,
  latestArtifactWrite,
  matchesRequestedCheck,
  replaceRequestedCheck,
  requestedFileArtifact,
  requestedLocalChecks,
  requiredVerificationKinds,
  verificationKindForEntry,
  workspaceArtifactPath,
} from './verification';
import type {
  CompletionGateResult,
  CapabilityProfileInput,
  ContextCapsule,
  DriftCheckResult,
  EvidenceRecord,
  HarnessConfig,
  HarnessProgressState,
  HarnessState,
  IntentUpdate,
  ProgressDelta,
  PromptAssemblyStats,
  TaskPlanStop,
  TaskTodoObservation,
  TaskTodoItem,
  TaskTodoReceipt,
  TaskWorkspaceAction,
  ToolResultObservation,
  TurnSummary,
} from './types';

const DEFAULT_CONFIG: Required<
  Pick<
    HarnessConfig,
    | 'enabled'
    | 'preCompactThreshold'
    | 'compactThreshold'
    | 'maxRecentTurns'
    | 'evidenceBudgetRatio'
    | 'driftGuard'
  >
> & {
  completionGate: HarnessConfig['completionGate'];
} = {
  enabled: true,
  preCompactThreshold: 0.8,
  compactThreshold: 0.95,
  maxRecentTurns: 8,
  evidenceBudgetRatio: 0.3,
  driftGuard: 'warn',
  completionGate: 'warn',
};

export interface ContextHarnessOptions {
  cwd: string;
  modelId: string;
  state?: HarnessState;
  config?: HarnessConfig;
  requireLocalVerificationReceipt?: boolean;
}

/** Canonical v0.1.9 task-state owner; ContextHarness remains a compatibility alias. */
export class HarnessKernel {
  private readonly cwd: string;
  private readonly modelId: string;
  private readonly config: HarnessConfig;
  private readonly requireLocalVerificationReceipt: boolean;
  private contract: HarnessState['contract'];
  private ledger: ContextLedger;
  private capsule?: ContextCapsule;
  private completionBlockCount: number;
  private taskEpoch: number;
  private taskChecklistRequired: boolean;
  private taskChecklistTargets: string[];
  private verificationWorkspace?: string;
  private goalTaskId?: string;
  private goalVerificationBlocker?: string;
  private taskTodos: TaskTodoItem[];
  private reportedTaskBlocker?: TaskPlanStop;
  private readonly taskTodoReceipts: TaskTodoReceipt[];
  private rootObjective?: string;
  private activeInstruction?: string;
  private intentHistory: IntentUpdate[];
  private activeConstraints: string[];
  private nonGoals: string[];
  private openQuestions: string[];
  private evidenceIndex: EvidenceRecord[];
  private turnSummaries: TurnSummary[];
  private promptAssemblyStats?: PromptAssemblyStats;
  private diagnostics: string[];
  private readonly progressController: ProgressController;
  private readonly stopController: StopController;
  private capabilityProfile: HarnessState['capabilityProfile'];
  private capabilityHistory: NonNullable<HarnessState['capabilityHistory']>;
  private reconciledAt?: number;
  private updatedAt: number;

  constructor(options: ContextHarnessOptions) {
    this.cwd = options.cwd;
    this.modelId = options.modelId;
    this.config = { ...DEFAULT_CONFIG, ...options.config };
    this.requireLocalVerificationReceipt = options.requireLocalVerificationReceipt === true;
    const state = upgradeHarnessState(options.state, { cwd: options.cwd });
    this.contract = state.contract;
    this.ledger = new ContextLedger(state.ledger, state.workspaceRevision);
    this.verificationWorkspace = state.verificationWorkspace;
    this.capsule = state.capsule;
    this.completionBlockCount = state.completionBlockCount ?? 0;
    this.taskEpoch = state.taskEpoch ?? 1;
    this.goalTaskId = state.goalTaskId;
    this.goalVerificationBlocker = state.goalVerificationBlocker;
    const restoredChanges = requestedWorkspaceChanges(
      state.activeInstruction ?? this.contract?.userIntent ?? ''
    );
    this.taskChecklistRequired = state.taskChecklistRequired ?? restoredChanges.checklistRequired;
    this.taskChecklistTargets =
      state.taskChecklistTargets ?? workspaceChangeTargets(this.cwd, restoredChanges.paths);
    const todos = (state.taskTodos ?? []).map(saved =>
      withTodoVerification(saved, saved.id ?? this.taskTodoId(saved.content), saved)
    );
    const byDescription = new Map(todos.map(todo => [todo.content, todo.id]));
    this.taskTodoReceipts = (state.taskTodoReceipts ?? []).map(([savedId, ...receipt]) => [
      byDescription.get(savedId) ?? savedId,
      ...receipt,
    ]);
    this.taskTodos = todos.map(todo => {
      return todo.status === 'completed' && this.missingTodoEvidence(todo)
        ? { ...todo, status: 'pending' }
        : todo;
    });
    this.rootObjective = state.rootObjective;
    this.activeInstruction = state.activeInstruction;
    this.intentHistory = state.intentHistory ?? [];
    this.activeConstraints = state.activeConstraints ?? [];
    this.nonGoals = state.nonGoals ?? [];
    this.openQuestions = state.openQuestions ?? [];
    this.evidenceIndex = state.evidenceIndex ?? [];
    const recentTurnLimit = this.resolveRecentTurnLimit();
    this.turnSummaries =
      recentTurnLimit > 0 ? (state.turnSummaries ?? []).slice(-recentTurnLimit) : [];
    this.promptAssemblyStats = state.promptAssemblyStats;
    this.diagnostics = state.diagnostics ?? [];
    this.progressController = new ProgressController(state.progressState);
    this.stopController = new StopController();
    this.capabilityProfile = state.capabilityProfile;
    this.capabilityHistory = state.capabilityHistory ?? [];
    this.reconciledAt = state.reconciledAt;
    this.updatedAt = state.updatedAt;
  }

  updateContractFromUserInput(input: string, goalTaskId?: string): IntentUpdate | undefined {
    this.reportedTaskBlocker = undefined;
    if (this.config.enabled === false) return;
    if (goalTaskId && this.goalTaskId === goalTaskId && this.contract) return;
    const classified = classifyIntent(input, this.toJSON());
    if (!goalTaskId && classified.kind === 'clarification') {
      this.intentHistory = [...this.intentHistory, classified].slice(-40);
      this.touch();
      return classified;
    }
    const deferral = requestedTaskDeferral(input);
    if (
      deferral &&
      this.goalTaskId === goalTaskId &&
      this.taskTodos.some(todo => todo.status !== 'completed')
    ) {
      this.deferTaskTodos(deferral);
      return;
    }
    const ownerChanged = this.goalTaskId !== goalTaskId;
    const intent: IntentUpdate = ownerChanged
      ? {
          ...classified,
          kind: 'new_task',
          rootObjectiveChanged: true,
          reason: 'explicit Goal task boundary',
          confidence: 1,
          taskEpoch: this.contract ? this.taskEpoch + 1 : classified.taskEpoch,
        }
      : classified;
    this.contract = this.contract
      ? updateTaskContract(this.contract, input, this.cwd, intent)
      : createTaskContract(input, this.cwd);
    this.goalTaskId = goalTaskId;
    if (intent.taskEpoch !== this.taskEpoch) {
      this.taskChecklistRequired = false;
      this.taskChecklistTargets = [];
      this.taskTodos = [];
      this.taskTodoReceipts.length = 0;
      this.goalVerificationBlocker = undefined;
      this.completionBlockCount = 0;
      this.activeConstraints = [];
      this.nonGoals = [];
      this.openQuestions = [];
    } else if (
      intent.kind === 'continue_current_task' &&
      this.taskTodos.some(todo => todo.deferredReason)
    ) {
      this.taskTodos = this.taskTodos.map(todo => ({ ...todo, deferredReason: undefined }));
    }
    this.taskEpoch = intent.taskEpoch;
    const changes = requestedWorkspaceChanges(input);
    this.taskChecklistRequired ||= changes.checklistRequired;
    const previousTargets = this.taskChecklistTargets;
    this.taskChecklistTargets = workspaceChangeTargets(this.cwd, [
      ...previousTargets,
      ...changes.paths,
    ]);
    if (
      intent.kind !== 'new_task' &&
      this.taskChecklistTargets.some(target => !previousTargets.includes(target)) &&
      this.hasCurrentWorkspaceVerification(true)
    ) {
      this.invalidateUnboundVerification();
    }
    if (intent.rootObjectiveChanged || !this.rootObjective) {
      this.rootObjective = this.contract.objective;
    }
    if (shouldReplaceActiveInstruction(intent) || !this.activeInstruction) {
      this.activeInstruction = intent.activeInstruction;
    }
    this.activeConstraints = this.mergeList(this.activeConstraints, intent.constraints);
    this.nonGoals = this.mergeList(this.nonGoals, intent.nonGoals);
    this.openQuestions = this.mergeList(this.openQuestions, intent.openQuestions);
    this.intentHistory = [...this.intentHistory, intent].slice(-40);
    this.ledger.recordUserRequirement(input);
    this.refreshCapsule();
    this.touch();
    return intent;
  }

  classifyIntent(input: string): IntentUpdate {
    return classifyIntent(input, this.toJSON());
  }

  observeGoalSteering(input: string, goalId: string): void {
    const contract = this.contract;
    if (
      !contract ||
      this.goalTaskId !== goalId ||
      this.config.enabled === false ||
      isReadOnlyQuestion(input)
    )
      return;
    const bound = bindUnspecifiedVerification(contract, input);
    if (bound) {
      this.ledger.recordUserRequirement(input);
      this.contract = {
        ...bound,
        userIntent: input.trim(),
        updatedAt: Math.max(Date.now(), contract.updatedAt + 1),
      };
      this.activeInstruction = input.trim();
      this.goalVerificationBlocker = undefined;
      this.refreshCapsule();
      this.touch();
      return;
    }
    const correction = goalVerificationCorrection(contract, input);
    if (!correction) return;
    this.ledger.recordUserRequirement(input);
    if ('blocker' in correction) {
      this.goalVerificationBlocker = correction.blocker;
      this.touch();
      return;
    }
    const { previous, next } = correction;
    const rewrite = (statement: string) =>
      replaceRequestedCheck(statement, previous, next, contract.allowedScope.cwd);
    const priorEvidence = new Set(
      this.ledger
        .getEntries()
        .filter(entry => matchesRequestedCheck(entry, previous, contract.allowedScope.cwd))
        .flatMap(entry => [entry.id, `ledger:${entry.id}`])
    );
    this.contract = {
      ...contract,
      objective: rewrite(contract.objective),
      userIntent: input.trim(),
      requirements: contract.requirements.map(rewrite),
      successCriteria: contract.successCriteria.map(rewrite),
      criteria: contract.criteria?.map(item => {
        const statement = rewrite(item.statement);
        if (statement === item.statement) return item;
        return {
          ...item,
          statement,
          status: 'pending',
          waiver: undefined,
          evidenceRefs: item.evidenceRefs.filter(ref => !priorEvidence.has(ref)),
        };
      }),
      updatedAt: Math.max(Date.now(), contract.updatedAt + 1),
    };
    this.taskTodos = this.taskTodos.map(todo => {
      const content = rewrite(todo.content);
      if (content === todo.content) return todo;
      return {
        ...todo,
        content,
        status: todo.status === 'completed' ? 'pending' : todo.status,
      };
    });
    this.activeInstruction = input.trim();
    this.goalVerificationBlocker = undefined;
    this.refreshCapsule();
    this.touch();
  }

  activeTaskTodo(): string | undefined {
    return this.taskTodos.find(todo => todo.status === 'in_progress' && !todo.deferredReason)?.id;
  }

  hasTaskTodos(): boolean {
    return this.taskTodos.length > 0;
  }

  missingExecutionChecklist(action?: TaskWorkspaceAction): string | undefined {
    if (this.hasOnlyDeferredWork()) {
      return 'The user deferred the remaining steps. Wait for explicit continuation.';
    }
    if (action && this.taskTodos.some(todo => todo.deferredReason)) {
      const scoped = this.checkDeferredWorkspaceAction(action);
      if (scoped) return scoped;
    }
    if (!this.taskChecklistRequired) return undefined;
    return executionChecklistIssue(this.taskTodos, this.taskChecklistTargets, this.cwd);
  }

  private checkDeferredWorkspaceAction(action: TaskWorkspaceAction): string | undefined {
    const target = action.path ? workspaceArtifactPath(this.cwd, action.path) : undefined;
    if (target) {
      const covering = this.taskTodos.filter(todo =>
        todoFileTargets(todo.content, this.cwd, this.taskChecklistTargets).some(
          scope =>
            scope.candidates.includes(target) ||
            (scope.unscopedBasename && basename(target) === scope.declared)
        )
      );
      return covering.length > 0 && covering.every(todo => todo.deferredReason)
        ? `The user deferred the checklist step that changes ${target}.`
        : undefined;
    }
    const active = this.taskTodos.find(todo => todo.status === 'in_progress');
    const kind = action.command ? classifyDirectVerificationCommand(action.command) : undefined;
    if (active && isLocalVerificationKind(kind) && active.verification?.includes(kind)) {
      const expected = todoChecks(active.content).filter(check => check.kind === kind);
      if (
        !expected.length ||
        expected.some(check => matchesTodoCheck({ ...action, kind }, check, this.cwd))
      )
        return;
    }
    return 'The user deferred part of the checklist. Use a file tool for the active step or run its required check before making other workspace changes.';
  }

  prepareTaskPlanStopCheck(): () => TaskPlanStop | undefined {
    return () => {
      if (this.hasOnlyDeferredWork()) {
        return {
          code: 'task_deferred',
          message:
            'The remaining checklist steps are deferred at your request. Say “continue” to resume them.',
        };
      }
      const blocker = this.reportedTaskBlocker;
      this.reportedTaskBlocker = undefined;
      return blocker;
    };
  }

  private hasOnlyDeferredWork(): boolean {
    return (
      this.taskTodos.some(todo => todo.deferredReason) &&
      this.taskTodos.every(todo => todo.deferredReason || todo.status === 'completed')
    );
  }

  private deferTaskTodos(scope: NonNullable<ReturnType<typeof requestedTaskDeferral>>): void {
    const selected =
      scope === 'first'
        ? this.taskTodos[0]
        : scope === 'current'
          ? (this.taskTodos.find(todo => todo.status === 'in_progress') ??
            this.taskTodos.find(todo => todo.status !== 'completed'))
          : undefined;
    this.taskTodos = this.taskTodos.map(todo => {
      if (todo.status === 'completed') return todo;
      return todo === selected
        ? { ...todo, status: 'in_progress', deferredReason: undefined }
        : { ...todo, status: 'pending', deferredReason: 'Deferred by user request' };
    });
    this.refreshCapsule();
    this.touch();
  }

  requiresVerification(): boolean {
    if (
      this.config.enabled === false ||
      (this.config.completionGate !== 'block' && this.config.completionGate !== true)
    )
      return false;
    return (
      this.contract?.criteria?.some(item => requiredVerificationKinds(item.statement).length > 0) ||
      hasExplicitVerificationNeed(this.contract)
    );
  }

  recordTaskTodoReceipt(step: string, observation: TaskTodoObservation): void {
    const todo = this.taskTodos.find(item => item.status === 'in_progress');
    if (todo?.id !== step) return;
    const { digest, kind, passed, changedFile, command, cwd } = observation;
    if (this.taskTodoReceipts.some(([, recordedDigest]) => recordedDigest === digest)) return;
    const required = todo.verification ?? [];
    const implementation = isImplementationTodo(todo);
    let evidence: TaskTodoReceipt[2];
    if (kind && required.includes(kind)) {
      const requested = todoChecks(todo.content).filter(check => check.kind === kind);
      if (
        requested.length &&
        !requested.some(check => matchesTodoCheck(observation, check, this.cwd))
      )
        return;
      evidence = {
        kind,
        passed,
        workspaceRevision: this.ledger.workspaceRevision,
        ...(requested.length ? { command, cwd: resolve(this.cwd, cwd ?? '.') } : {}),
      };
    } else if (passed && changedFile && implementation) {
      const path = workspaceArtifactPath(this.cwd, changedFile);
      const targets = todoFileTargets(todo.content, this.cwd, this.taskChecklistTargets);
      if (
        !path ||
        (targets.length &&
          !targets.some(
            target =>
              target.candidates.includes(path) ||
              (target.unscopedBasename && basename(path) === target.declared)
          ))
      )
        return;
      evidence = { changedFile: path };
    } else if (required.length || implementation || !passed) {
      return;
    }
    const index = this.taskTodoReceipts.findIndex(
      ([name, , previous]) => name === step && sameTodoEvidenceTarget(previous, evidence)
    );
    if (index < 0) {
      this.taskTodoReceipts.push(evidence ? [step, digest, evidence] : [step, digest]);
    } else if (evidence && 'kind' in evidence) {
      this.taskTodoReceipts[index] = [step, digest, evidence];
    } else {
      return;
    }
    this.touch();
  }

  updateTaskTodos(
    todos: TodoItem[],
    blockedReason?: string
  ): TodoWriteAdjustment | string | undefined {
    const requested = new Map(todos.map(todo => [todo.content, todo]));
    const originalNames = new Set(this.taskTodos.map(todo => todo.content));
    const previousByRequest = new Map<string, TaskTodoItem>();
    if (requested.size !== todos.length) return 'Todo descriptions must be unique.';
    if (this.taskTodos.some(todo => todo.deferredReason) && todos.length > this.taskTodos.length) {
      return 'The user deferred part of the checklist. Wait for their continuation before adding steps.';
    }
    for (const previous of this.taskTodos) {
      let replacement = requested.get(previous.content);
      if (!replacement && previous.status !== 'completed' && !previous.deferredReason) {
        const refinements = todos.filter(
          todo =>
            !originalNames.has(todo.content) &&
            !previousByRequest.has(todo.content) &&
            clarifiesTodoFileTarget(previous, todo, this.cwd, this.taskChecklistTargets)
        );
        if (refinements.length === 1) replacement = refinements[0];
      }
      if (!replacement) return `Keep the existing todo "${previous.content}" in the checklist.`;
      if (previous.deferredReason && replacement.status !== 'pending') {
        return `The user deferred "${previous.content}". Keep it pending until they explicitly continue.`;
      }
      if (
        previous.status === 'completed' &&
        replacement.status !== 'completed' &&
        !this.missingTodoEvidence(previous)
      ) {
        return `Add a new todo for further work on "${previous.content}".`;
      }
      previousByRequest.set(replacement.content, previous);
    }
    const warnings: string[] = [];
    let hasIndependentUpdate = false;
    let triedToAdvanceActiveTodo = false;
    const next = todos.map(input => {
      const previous = previousByRequest.get(input.content);
      const todo = withTodoVerification(
        input,
        previous?.id ?? this.taskTodoId(input.content),
        previous
      );
      const missing = todo.status === 'completed' ? this.missingTodoEvidence(todo) : undefined;
      if (missing) {
        warnings.push(missing);
        triedToAdvanceActiveTodo ||= previous?.status === 'in_progress';
        return { ...todo, status: 'pending' as const };
      }
      hasIndependentUpdate ||=
        !previous ||
        previous.status !== todo.status ||
        previous.content !== todo.content ||
        previous.verification?.length !== todo.verification?.length;
      return todo;
    });
    // Keep the active step if it still needs evidence so its next tool call
    // can supply it. Repeated stale claims on inactive steps can stay pending.
    if (warnings.length && (triedToAdvanceActiveTodo || !hasIndependentUpdate)) {
      return warnings.join('\n');
    }
    if (blockedReason !== undefined) {
      const active = next.find(todo => todo.status === 'in_progress');
      if (!active || !blockedReason.trim()) return 'Report the blocker on an active todo.';
      this.reportedTaskBlocker = {
        code: 'task_step_blocked',
        message: `Blocked at “${active.content}”. ${redactTraceText(blockedReason.trim())}`,
      };
    }
    this.taskTodos = next;
    this.touch();
    if (warnings.length) {
      const applied = next.map(({ content, activeForm, status, verification }) => ({
        content,
        activeForm,
        status,
        ...(verification ? { verification } : {}),
      }));
      return { todos: applied, warnings };
    }
  }

  private taskTodoId(content: string): string {
    return createHash('sha256')
      .update(JSON.stringify([this.contract?.id, this.taskEpoch, content]))
      .digest('hex')
      .slice(0, 24);
  }

  private missingTodoEvidence(todo: TaskTodoItem): string | undefined {
    const receipts = this.taskTodoReceipts.filter(([step]) => step === todo.id);
    const description = redactTraceText(todo.content);
    const problems: string[] = [];
    let missingChecks: string[] = [];
    const implementation = isImplementationTodo(todo);
    if (todo.verification?.length) {
      const expected = todoChecks(todo.content);
      const verified = receipts.flatMap(([, , result]) =>
        result &&
        'kind' in result &&
        result.passed &&
        result.workspaceRevision === this.ledger.workspaceRevision
          ? [result]
          : []
      );
      missingChecks = todo.verification.flatMap(kind => {
        const selectors = expected.filter(check => check.kind === kind);
        if (selectors.length) {
          return selectors
            .filter(check => !verified.some(result => matchesTodoCheck(result, check, this.cwd)))
            .map(check => this.formatTodoCheck(check.command, check.cwd));
        }
        if (verified.some(result => result.kind === kind)) return [];
        return [kind === 'diff' ? this.diffTodoCheckHint() : kind];
      });
      if (missingChecks.length) {
        problems.push('Run each check directly with exec_command while this todo is in progress.');
        if (missingChecks.some(item => item.includes('git diff'))) {
          problems.push(
            'A patch display only shows the changes. A compound shell call reports its overall result. A direct diff check records the verification receipt.'
          );
        }
      }
    }
    if (implementation) {
      const changedFiles = new Set(
        receipts.flatMap(([, , result]) =>
          result && 'changedFile' in result ? [result.changedFile] : []
        )
      );
      const targets = todoFileTargets(todo.content, this.cwd, this.taskChecklistTargets);
      const needsClarification = targets.filter(
        target =>
          target.candidates.length > 1 ||
          (target.unscopedBasename &&
            !changedFiles.has(target.candidates[0]) &&
            [...changedFiles].some(path => basename(path) === target.declared))
      );
      if (needsClarification.length) {
        problems.push(
          `Clarify the exact workspace-relative path for ${needsClarification.map(target => target.declared).join(', ')} in this todo.`
        );
      }
      const remaining = targets.filter(
        target =>
          !needsClarification.includes(target) &&
          (target.candidates.length !== 1 || !changedFiles.has(target.candidates[0]))
      );
      if (remaining.length) {
        const paths = remaining.map(target => target.candidates[0] ?? target.declared).join(', ');
        problems.push(`Wait for verified file changes for: ${redactTraceText(paths)}.`);
      } else if (!targets.length && !changedFiles.size) {
        problems.push('Record a successful workspace change for this step.');
      }
    }
    if (problems.length) {
      const required = missingChecks.length
        ? ` until its required checks pass: ${missingChecks.join(', ')}`
        : '';
      return `Keep "${description}" open${required}. ${problems.join(' ')}`;
    }
    if (implementation || todo.verification?.length) return undefined;
    if (receipts.some(([, , result]) => !result)) return undefined;
    return `Keep "${description}" open until a successful tool receipt is recorded for that step.`;
  }

  private formatTodoCheck(command: string, cwd?: string): string {
    const path = relative(this.cwd, resolve(this.cwd, cwd ?? '.'));
    const inWorkspace = path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path);
    const safeCommand = redactTraceText(command);
    return inWorkspace
      ? `exec_command(${JSON.stringify({ cwd: redactTraceText(path || '.'), command: safeCommand })})`
      : `${safeCommand} in the required working directory`;
  }

  private diffTodoCheckHint(): string {
    for (const { metadata } of this.ledger.getEntries().reverse()) {
      if (metadata?.taskContractId !== this.contract?.id) continue;
      if (metadata?.toolName !== 'exec_command' || typeof metadata.command !== 'string') continue;
      const selector = diffCheckSelector(metadata.command);
      if (!selector) continue;
      const cwd = typeof metadata.cwd === 'string' ? metadata.cwd : '.';
      return this.formatTodoCheck(selector.command, resolve(this.cwd, cwd, selector.cwd ?? '.'));
    }
    return this.formatTodoCheck('git diff --check');
  }

  updateCapabilityProfile(input: CapabilityProfileInput): HarnessState['capabilityProfile'] {
    if (this.config.enabled === false) return this.capabilityProfile;
    const next = createCapabilityProfile(this.cwd, input, this.capabilityProfile);
    if (next.fingerprint === this.capabilityProfile?.fingerprint) return this.capabilityProfile;
    this.capabilityProfile = next;
    this.capabilityHistory = [...this.capabilityHistory, next].slice(-10);
    this.touch();
    return structuredClone(next);
  }

  assembleMessages(messages: Message[], options: PromptAssemblyOptions = {}): Message[] {
    if (this.config.enabled === false) return messages;

    const built = buildHarnessContext(this.toJSON(), this.modelId, this.config, options);
    this.promptAssemblyStats = built.stats;
    this.touch();

    // Bump includedCount for evidence that was selected — learning signal
    if (built.stats.includedEvidence.length > 0) {
      const includedIds = built.stats.includedEvidence.map(e => e.id);
      this.evidenceIndex = bumpIncludedEvidence(this.evidenceIndex, includedIds);
    }

    if (!built.text.trim()) return messages;

    const cloned = messages.map(message => ({ ...message }));

    // Inject dynamic harness context after the stable system prefix. Keeping
    // the first system message stable allows provider-side prompt caching
    // without polluting the durable user/assistant transcript.
    const firstNonSystemIndex = cloned.findIndex(message => message.role !== 'system');
    const insertIndex = firstNonSystemIndex >= 0 ? firstNonSystemIndex : cloned.length;

    cloned.splice(insertIndex, 0, {
      role: 'system',
      content: built.text,
    });

    return cloned;
  }

  recordAssistantResponse(response: LLMResponse): void {
    if (this.config.enabled === false) return;
    if (response.content?.trim()) {
      this.ledger.recordAssistantDecision(response.content);
    }
    this.refreshCapsule();
    this.touch();
  }

  recordAppliedSkills(skills: Array<{ name: string; source?: string; tools?: string[] }>): void {
    if (this.config.enabled === false || skills.length === 0) return;
    this.ledger.add({
      type: 'skill',
      content: `Applied skills: ${skills.map(skill => skill.name).join(', ')}`,
      source: { kind: 'system', ref: 'skills' },
      importance: 4,
      ttl: 'turn',
      metadata: {
        skills: skills.map(skill => ({
          name: skill.name,
          source: skill.source,
          tools: skill.tools,
        })),
      },
    });
    this.refreshCapsule();
    this.touch();
  }

  beforeToolUse(params: { name: string; args: Record<string, unknown> }): DriftCheckResult {
    const mode = this.config.driftGuard ?? 'warn';
    const result = checkToolDrift({
      contract: this.contract,
      capabilityProfile: this.capabilityProfile,
      toolName: params.name,
      args: params.args,
      mode,
    });
    if (result.status !== 'ok') {
      this.ledger.add({
        type: result.status === 'block' ? 'blocker' : 'risk',
        content: result.reason || `Tool ${params.name} may drift from the current task.`,
        source: { kind: 'system', ref: params.name },
        importance: result.status === 'block' ? 5 : 4,
        ttl: 'task',
        metadata: { toolName: params.name, status: result.status },
      });
      this.refreshCapsule();
      this.touch();
    }
    return result;
  }

  recordToolResult(params: ToolResultObservation): void {
    if (this.config.enabled === false) return;
    const entry = this.ledger.recordToolResult(
      params,
      this.requireLocalVerificationReceipt,
      this.contract?.id
    );
    if (entry.metadata?.changedFile) this.invalidateVerificationAfterWrite();
    this.recordTaskStepAttempt(params);
    this.autoLinkVerificationEvidence(entry);
    this.autoLinkArtifactReadback(entry, params);
    this.refreshCapsule();
    this.touch();
  }

  private recordTaskStepAttempt(params: ToolResultObservation): void {
    if (!params.toolReceiptDigest) return;
    const index = this.taskTodos.findIndex(
      todo => todo.status === 'in_progress' && !todo.deferredReason
    );
    if (index < 0) return;
    const step = this.taskTodos[index];
    const previous = step.recovery;
    if (params.success) {
      if (
        previous?.consecutiveFailures &&
        this.taskTodoReceipts.some(
          ([id, receipt]) => id === step.id && receipt === params.toolReceiptDigest
        )
      ) {
        this.taskTodos[index] = {
          ...step,
          recovery: { ...previous, consecutiveFailures: 0, strategies: [] },
        };
      }
      return;
    }
    // Track actual attempted work. Read-only probes have their own loop progress policy.
    if (
      !params.verification &&
      params.name !== 'edit_file' &&
      params.name !== 'write_file' &&
      (params.name !== 'exec_command' || params.readOnly !== false)
    )
      return;
    const args = Object.entries(params.args).sort(([left], [right]) => left.localeCompare(right));
    const strategy = createHash('sha256')
      .update(JSON.stringify([params.name, args]))
      .digest('hex')
      .slice(0, 16);
    this.taskTodos[index] = {
      ...step,
      recovery: {
        failures: (previous?.failures ?? 0) + 1,
        consecutiveFailures: (previous?.consecutiveFailures ?? 0) + 1,
        strategies: [...new Set([...(previous?.strategies ?? []), strategy])].slice(
          -TASK_RECOVERY_STRATEGY_HISTORY_LIMIT
        ),
        lastFailure: params.verification
          ? `${params.verification.kind} verification failed`
          : `${params.name} failed`,
      },
    };
  }

  /** A crash left a write intent without enough evidence to prove its effect. */
  noteIndeterminateWorkspaceChange(): void {
    if (this.config.enabled === false) return;
    this.ledger.advanceWorkspaceRevision();
    this.invalidateVerificationAfterWrite();
    this.refreshCapsule();
    this.touch();
  }

  hasCurrentWorkspaceVerification(activeTaskOnly = false): boolean {
    const revision = this.ledger.workspaceRevision;
    return (
      this.ledger
        .getEntries()
        .some(
          entry =>
            entry.type === 'verification' &&
            typeof entry.metadata?.toolReceiptDigest === 'string' &&
            entry.metadata.workspaceRevision === revision &&
            (!activeTaskOnly || entry.metadata.taskContractId === this.contract?.id)
        ) ||
      this.taskTodoReceipts.some(([, , evidence]) =>
        evidence && 'kind' in evidence ? evidence.workspaceRevision === revision : false
      )
    );
  }

  observeVerificationWorkspace(fingerprint: string | null): void {
    if (this.config.enabled === false || fingerprint === this.verificationWorkspace) return;
    const previous = this.verificationWorkspace;
    this.verificationWorkspace = fingerprint ?? undefined;
    if (this.hasCurrentWorkspaceVerification()) {
      if (previous && fingerprint) {
        this.ledger.advanceWorkspaceRevision();
        this.invalidateVerificationAfterWrite();
      } else {
        this.invalidateUnboundVerification();
      }
      this.refreshCapsule();
    }
    this.touch();
  }

  ingestTurn(
    params: Omit<CreateTurnSummaryInput, 'turn' | 'taskEpoch' | 'intent'> & {
      intent?: IntentUpdate;
    }
  ): TurnSummary | undefined {
    if (this.config.enabled === false) return undefined;
    const intent =
      params.intent ??
      this.intentHistory[this.intentHistory.length - 1] ??
      classifyIntent(params.userInput, this.toJSON());
    const previousTurn = this.turnSummaries[this.turnSummaries.length - 1]?.turn ?? 0;
    const summary = createTurnSummary({
      ...params,
      turn: previousTurn + 1,
      taskEpoch: this.taskEpoch,
      intent,
    });
    const recentTurnLimit = this.resolveRecentTurnLimit();
    this.turnSummaries =
      recentTurnLimit > 0 ? [...this.turnSummaries, summary].slice(-recentTurnLimit) : [];
    this.refreshEvidenceIndex();
    this.refreshCapsule();
    this.touch();
    return summary;
  }

  progressState(): HarnessProgressState {
    return this.progressController.toJSON();
  }

  recordProgress(
    baseline?: HarnessProgressState,
    unconfirmedWorkspaceRevisions = 0
  ): ProgressDelta {
    const delta = this.progressController.observe(
      {
        contract: this.contract,
        ledger: this.ledger.getEntries(),
        diagnostics: this.diagnostics,
        workspaceRevision: this.ledger.workspaceRevision,
        unconfirmedWorkspaceRevisions,
        taskTodos: this.taskTodos,
      },
      baseline
    );
    this.touch();
    return delta;
  }

  beforeComplete(enforceTaskTodos = false, requireEveryCriterion = false): CompletionGateResult {
    const result = evaluateCompletionGate({
      contract: this.contract,
      ledger: this.ledger.getEntries(),
      workspaceRevision: this.ledger.workspaceRevision,
      requireLocalReceipt: this.requireLocalVerificationReceipt,
      requireEveryCriterion,
    });
    if (requireEveryCriterion && this.contract?.criteria) {
      const statuses = new Map(
        result.criterionResults?.map(criterion => [criterion.criterionId, criterion.status])
      );
      this.contract = {
        ...this.contract,
        criteria: this.contract.criteria.map(criterion => ({
          ...criterion,
          status: statuses.get(criterion.id) ?? criterion.status,
        })),
      };
    }
    if (enforceTaskTodos) {
      const checklist = this.missingExecutionChecklist();
      if (checklist) result.missing.push(checklist);
      for (const todo of this.taskTodos) {
        if (todo.status !== 'completed') result.missing.push(`Unfinished todo: ${todo.content}`);
      }
      if (result.missing.length > 0) result.canComplete = false;
    }
    const goalBlocker = requireEveryCriterion ? this.goalVerificationBlocker : undefined;
    if (goalBlocker) {
      result.missing.push(goalBlocker);
      result.canComplete = false;
    }
    const progressDelta = this.recordProgress();
    result.progressDelta = progressDelta;
    const completion = this.stopController.decideCompletion(result, progressDelta);
    result.stopDecision = goalBlocker
      ? createStopDecision({
          ...completion,
          status: 'blocked',
          reason: { code: 'task_step_blocked', message: goalBlocker },
          nextActions: [
            {
              kind: 'resume',
              label: 'Resume and send the exact replacement check.',
              command: '/goal resume',
            },
          ],
        })
      : completion;

    const mode =
      this.config.completionGate === true
        ? 'block'
        : this.config.completionGate === false
          ? 'off'
          : (this.config.completionGate ?? 'warn');

    if (!result.canComplete && mode !== 'off') {
      this.ledger.add({
        type: mode === 'block' ? 'blocker' : 'risk',
        content: `Completion gate missing: ${result.missing.join('; ')}`,
        source: { kind: 'system', ref: 'completion_gate' },
        importance: 5,
        ttl: 'task',
        metadata: { missing: result.missing, mode },
      });
      this.refreshCapsule();
      this.touch();
    }

    // Block completion until evidence is provided. Track consecutive blocks
    // so callers can detect a stalled loop, but never silently pass the gate
    // without evidence.
    if (!result.canComplete && (mode === 'block' || requireEveryCriterion)) {
      this.completionBlockCount++;
      this.touch();
      return result;
    }

    if (result.canComplete) {
      const changed = this.completionBlockCount !== 0;
      this.completionBlockCount = 0;
      if (changed) this.touch();
    }

    return { ...result, canComplete: true };
  }

  asCompletionBlockedMessage(result: CompletionGateResult): Message {
    return {
      role: 'user',
      content: `[Harness Completion Gate]\nThe task is not ready to finish.\nMissing:\n${result.missing.map(item => `- ${item}`).join('\n')}\nContinue working or explicitly explain why verification cannot be run.`,
    };
  }

  asToolBlockedResult(result: DriftCheckResult): string {
    return JSON.stringify({
      success: false,
      error: result.reason || 'Blocked by Context Harness',
      suggestion: result.correction,
    });
  }

  getCapsule(): ContextCapsule | undefined {
    return this.capsule;
  }

  linkEvidenceToCriterion(criterionId: string, evidenceRef: string): boolean {
    if (!this.contract?.criteria || !criterionId.trim() || !evidenceRef.trim()) return false;
    const entry = this.ledger
      .getEntries()
      .find(item => item.id === evidenceRef || `ledger:${item.id}` === evidenceRef);
    if (!entry || !isTrustedEvidence(entry)) return false;
    const criterion = this.contract.criteria.find(item => item.id === criterionId);
    if (!criterion) return false;
    if (criterion.evidenceRefs.includes(evidenceRef)) return true;
    this.updateCriterionEvidence(criterionId, evidenceRef);
    this.refreshCapsule();
    this.touch();
    return true;
  }

  authorizeCriterionWaiver(
    criterionId: string,
    waiver: { authorizedBy: 'user'; reason: string; at?: number; sourceRef?: string }
  ): boolean {
    if (
      !this.contract?.criteria ||
      waiver.authorizedBy !== 'user' ||
      !waiver.reason.trim() ||
      !this.contract.criteria.some(item => item.id === criterionId)
    ) {
      return false;
    }
    const at = waiver.at ?? Date.now();
    if (!Number.isFinite(at)) return false;
    this.contract = {
      ...this.contract,
      updatedAt: Math.max(Date.now(), this.contract.updatedAt + 1),
      criteria: this.contract.criteria.map(item =>
        item.id === criterionId
          ? {
              ...item,
              status: 'waived',
              waiver: {
                authorizedBy: 'user',
                reason: waiver.reason.trim(),
                at,
                sourceRef: waiver.sourceRef,
              },
            }
          : item
      ),
    };
    this.refreshCapsule();
    this.touch();
    return true;
  }

  getContract(): HarnessState['contract'] {
    return this.contract;
  }

  getIntentHistory(): IntentUpdate[] {
    return this.intentHistory;
  }

  /**
   * Generate a structured diagnostic summary for /context explain
   */
  explain(): {
    contract: HarnessState['contract'];
    recentIntents: IntentUpdate[];
    capsule: ContextCapsule | undefined;
    assemblyStats: HarnessState['promptAssemblyStats'];
    ledgerSize: number;
    evidenceSize: number;
    turnSummaryCount: number;
  } {
    this.refreshEvidenceIndex();
    return {
      contract: this.contract,
      recentIntents: this.intentHistory.slice(-5),
      capsule: this.getCapsule(),
      assemblyStats: this.promptAssemblyStats,
      ledgerSize: this.ledger.getEntries().length,
      evidenceSize: this.evidenceIndex.length,
      turnSummaryCount: this.turnSummaries.length,
    };
  }

  toJSON(): HarnessState {
    this.refreshEvidenceIndex();
    return {
      version: 2,
      contract: this.contract,
      ledger: this.ledger.toJSON(),
      workspaceRevision: this.ledger.workspaceRevision,
      ...(this.verificationWorkspace ? { verificationWorkspace: this.verificationWorkspace } : {}),
      capsule: this.capsule,
      completionBlockCount: this.completionBlockCount,
      taskEpoch: this.taskEpoch,
      ...(this.taskChecklistRequired ? { taskChecklistRequired: true } : {}),
      ...(this.taskChecklistTargets.length
        ? { taskChecklistTargets: this.taskChecklistTargets }
        : {}),
      ...(this.goalTaskId ? { goalTaskId: this.goalTaskId } : {}),
      ...(this.goalVerificationBlocker
        ? { goalVerificationBlocker: this.goalVerificationBlocker }
        : {}),
      ...(this.taskTodos.length ? { taskTodos: this.taskTodos } : {}),
      ...(this.taskTodoReceipts.length ? { taskTodoReceipts: [...this.taskTodoReceipts] } : {}),
      rootObjective: this.rootObjective,
      activeInstruction: this.activeInstruction,
      intentHistory: this.intentHistory,
      activeConstraints: this.activeConstraints,
      nonGoals: this.nonGoals,
      openQuestions: this.openQuestions,
      evidenceIndex: this.evidenceIndex,
      turnSummaries: this.turnSummaries,
      promptAssemblyStats: this.promptAssemblyStats,
      diagnostics: this.diagnostics,
      progressState: this.progressController.toJSON(),
      capabilityProfile: this.capabilityProfile,
      capabilityHistory: this.capabilityHistory,
      reconciledAt: this.reconciledAt,
      updatedAt: this.updatedAt,
    };
  }

  private refreshCapsule(): void {
    if (!this.contract && this.ledger.getEntries().length === 0) return;
    this.capsule = createContextCapsule(
      this.contract,
      this.ledger.getEntries(),
      this.ledger.workspaceRevision
    );
    this.refreshEvidenceIndex();
  }

  private refreshEvidenceIndex(): void {
    this.evidenceIndex = buildEvidenceIndex({
      ledger: this.ledger.getEntries(),
      turnSummaries: this.turnSummaries,
      existing: this.evidenceIndex,
    });
  }

  private mergeList(existing: string[], incoming: string[]): string[] {
    return [...new Set([...existing, ...incoming].map(item => item.trim()).filter(Boolean))].slice(
      -30
    );
  }

  private resolveRecentTurnLimit(): number {
    const configured = Number(this.config.maxRecentTurns ?? DEFAULT_CONFIG.maxRecentTurns);
    if (!Number.isFinite(configured)) return DEFAULT_CONFIG.maxRecentTurns;
    return Math.max(0, Math.min(80, Math.floor(configured)));
  }

  /** An unbound result must be rerun without recording a filesystem mutation. */
  private invalidateUnboundVerification(): void {
    this.ledger.forgetVerificationBindings();
    for (const [index, [step, receipt, evidence]] of this.taskTodoReceipts.entries()) {
      if (
        evidence &&
        'kind' in evidence &&
        evidence.workspaceRevision === this.ledger.workspaceRevision
      ) {
        this.taskTodoReceipts[index] = [
          step,
          receipt,
          { ...evidence, workspaceRevision: undefined },
        ];
      }
    }
    this.invalidateVerificationAfterWrite();
  }

  private invalidateVerificationAfterWrite(): void {
    if (this.contract?.criteria) {
      this.contract = {
        ...this.contract,
        criteria: this.contract.criteria.map(criterion =>
          (criterion.status === 'passed' || criterion.status === 'failed') &&
          requiredVerificationKinds(criterion.statement).length > 0
            ? { ...criterion, status: 'pending' }
            : criterion
        ),
      };
    }
    this.taskTodos = this.taskTodos.map(todo =>
      todo.status === 'completed' && todo.verification?.length && this.missingTodoEvidence(todo)
        ? { ...todo, status: 'pending' }
        : todo
    );
  }

  private autoLinkVerificationEvidence(entry: ReturnType<ContextLedger['recordToolResult']>): void {
    if (!this.contract?.criteria || !isTrustedEvidence(entry)) return;
    const kind = verificationKindForEntry(entry, this.requireLocalVerificationReceipt);
    if (
      kind === 'generic' &&
      (entry.type !== 'verification' ||
        (this.requireLocalVerificationReceipt &&
          typeof entry.metadata?.toolReceiptDigest !== 'string'))
    ) {
      return;
    }
    const workspace = this.contract.allowedScope.cwd;
    for (const criterion of this.contract.criteria) {
      if (!requiredVerificationKinds(criterion.statement).includes(kind)) continue;
      const checks = requestedLocalChecks(criterion.statement).filter(check => check.kind === kind);
      if (
        (kind === 'generic' || checks.length) &&
        !checks.some(check => matchesRequestedCheck(entry, check, workspace))
      )
        continue;
      this.updateCriterionEvidence(criterion.id, entry.id);
    }
  }

  private autoLinkArtifactReadback(
    entry: ReturnType<ContextLedger['recordToolResult']>,
    input: ToolResultObservation
  ): void {
    const contract = this.contract;
    const metadata = entry.metadata;
    if (
      !contract?.criteria ||
      !metadata ||
      input.name !== 'read_file' ||
      !input.toolReceiptDigest ||
      !isTrustedEvidence(entry) ||
      typeof metadata.path !== 'string'
    )
      return;
    const cwd = contract.allowedScope.cwd;
    const path = workspaceArtifactPath(cwd, metadata.path);
    if (!path) return;
    const output = parseToolResultEnvelope(input.result).output;
    for (const criterion of contract.criteria) {
      const artifact = requestedFileArtifact(criterion.statement);
      if (!artifact || workspaceArtifactPath(cwd, artifact.path) !== path) continue;
      const write = latestArtifactWrite(this.ledger.getEntries(), contract.id, cwd, artifact.path);
      if (!write) continue;
      metadata.artifactMatches = {
        ...(metadata.artifactMatches as Record<string, boolean> | undefined),
        [criterion.id]:
          metadata.success === true && (!artifact.contains || output.includes(artifact.contains)),
      };
      this.updateCriterionEvidence(criterion.id, write.id);
      this.updateCriterionEvidence(criterion.id, entry.id);
    }
  }

  private updateCriterionEvidence(criterionId: string, evidenceRef: string): void {
    if (!this.contract?.criteria) return;
    const nextCriteria = this.contract.criteria.map(item => {
      if (item.id !== criterionId) return item;
      const evidenceRefs = item.evidenceRefs.includes(evidenceRef)
        ? item.evidenceRefs
        : [...item.evidenceRefs, evidenceRef];
      const singleResult = evaluateCompletionGate({
        contract: {
          ...this.contract!,
          successCriteria: [item.statement],
          criteria: [{ ...item, evidenceRefs }],
        },
        ledger: this.ledger.getEntries(),
        workspaceRevision: this.ledger.workspaceRevision,
        requireLocalReceipt: this.requireLocalVerificationReceipt,
        requireEveryCriterion: !!requestedFileArtifact(item.statement),
      }).criterionResults?.[0];
      return {
        ...item,
        evidenceRefs,
        status: singleResult?.status ?? item.status,
      };
    });
    this.contract = {
      ...this.contract,
      criteria: nextCriteria,
      updatedAt: Math.max(Date.now(), this.contract.updatedAt + 1),
    };
  }

  private touch(): void {
    this.updatedAt = Math.max(Date.now(), this.updatedAt + 1);
  }
}

function withTodoVerification(
  todo: TodoItem,
  id: string,
  previous?: Omit<TaskTodoItem, 'id'>
): TaskTodoItem {
  const required = new Set([...(previous?.verification ?? []), ...(todo.verification ?? [])]);
  for (const check of todoChecks(todo.content)) {
    if (isLocalVerificationKind(check.kind)) required.add(check.kind);
  }
  const command = classifyDirectVerificationCommand(todo.content);
  if (isLocalVerificationKind(command)) required.add(command);
  if (/^(?:(?:run|execute)\b|运行|执行)/iu.test(todo.content)) {
    const inferred = requiredVerificationKinds(todo.content);
    for (const kind of LOCAL_VERIFICATION_KINDS) {
      if (inferred.includes(kind)) required.add(kind);
    }
    if (
      /^(?:(?:run|execute)\s+(?:the\s+)?build\b|(?:运行|执行)(?:项目)?(?:构建|编译))/iu.test(
        todo.content
      )
    ) {
      required.add('build');
    }
  }
  const verification = LOCAL_VERIFICATION_KINDS.filter(kind => required.has(kind));
  return {
    content: todo.content,
    activeForm: todo.activeForm,
    status: todo.status,
    id,
    ...(verification.length ? { verification } : {}),
    ...(previous?.deferredReason ? { deferredReason: previous.deferredReason } : {}),
    ...(previous?.recovery ? { recovery: previous.recovery } : {}),
  };
}

function todoChecks(content: string) {
  const requested = requestedLocalChecks(content);
  const command = content.trim();
  const direct = classifyDirectVerificationCommand(command);
  if (isLocalVerificationKind(direct)) requested.push({ kind: direct, command });
  return requested;
}

/** Reuse a recognizable diff selector only as a hint. No inspection call becomes evidence here. */
function diffCheckSelector(command: string): { command: string; cwd?: string } | undefined {
  if (classifyDirectVerificationCommand(command) === 'diff') return { command: command.trim() };
  const match =
    /^(?:cd\s+([\w./-]+)\s+&&\s+)?git\s+diff(?:\s+(--cached|--staged))?(?:\s+--check)?(?:\s+--(?:\s+([\w./-]+(?:\s+[\w./-]+)*))?)?$/u.exec(
      command.trim()
    );
  if (!match) return undefined;
  const [, cwd, staged, paths] = match;
  return {
    cwd,
    command: ['git diff', staged, '--check', paths ? '-- ' + paths : undefined]
      .filter(Boolean)
      .join(' '),
  };
}

function matchesTodoCheck(
  observed: { kind?: TaskTodoObservation['kind']; command?: string; cwd?: string },
  check: ReturnType<typeof todoChecks>[number],
  workspace: string
): boolean {
  return (
    observed.kind === check.kind &&
    observed.command === check.command &&
    (!check.cwd || resolve(workspace, observed.cwd ?? '.') === resolve(workspace, check.cwd))
  );
}

function sameTodoEvidenceTarget(previous: TaskTodoReceipt[2], next: TaskTodoReceipt[2]): boolean {
  if (!previous || !next) return !previous && !next;
  if ('kind' in previous && 'kind' in next) {
    return (
      previous.kind === next.kind && previous.command === next.command && previous.cwd === next.cwd
    );
  }
  return (
    'changedFile' in previous && 'changedFile' in next && previous.changedFile === next.changedFile
  );
}

export function createHarnessKernel(options: ContextHarnessOptions): HarnessKernel {
  return new HarnessKernel(options);
}

export function createContextHarness(options: ContextHarnessOptions): HarnessKernel {
  return createHarnessKernel(options);
}

export { HarnessKernel as ContextHarness };
