import { randomUUID } from 'crypto';
import { resolve } from 'path';

import { serializeToolResult } from '../framework/tool-serializer';
import type { TodoItem } from '../framework/tool-state';
import {
  classifyDirectVerificationCommand,
  classifyVerificationSelector,
  hasNonzeroShellExitCode,
  isLocalVerificationKind,
  type LocalVerificationReceipt,
} from '../framework/verification-command';
import type { HarnessProgressState, HarnessState } from '../harness/types';
import {
  matchesRequestedCheckInvocation,
  requestedLocalChecks,
  requiredVerificationKinds,
  workspaceArtifactPath,
} from '../harness/verification';
import type { Message } from '../services/llm';
import { redactTraceText } from '../services/redaction';
import { normalizeToolPath } from '../tools/core/common';
import type { GoalRuntimePersistedStateV2 } from './goal-runtime-coordinator';
import { digestRuntimeValue } from './protocol/canonical';
import type { RuntimeEventEnvelopeV1 } from './protocol/runtime-protocol-v1';
import type { ToolBindingDescriptorV1 } from './step-snapshot';
import {
  createTaskContextService,
  type TaskContextService,
  type TaskContextServiceOptions,
} from './task-context-service';
import type { AppendRuntimeEventV1, ThreadEventStore } from './thread-event-store';
import { parseToolInvocationIntentV1 } from './thread-tool-journal';
import type { ToolInvocationIntentV1, ToolInvocationReceiptV1 } from './tool-gateway';
import {
  DurableToolReceiptValidationError,
  validateDurableToolInvocationReceiptV1,
} from './tool-receipt-validator';
import { createTurnCommitV1, turnCommitEventV1, type TurnCommitV1 } from './turn-commit';

const interrupted = 'runtime_restarted_before_terminal_commit';

interface TaskRecoverySeedV1 {
  readonly priorCommitDigest: string | null;
  readonly cwd: string;
  readonly revision: number;
  readonly state: HarnessState;
  readonly progressAtAdmission: HarnessProgressState;
}

/** Runtime-supplied intent data. Never stores the write body or arbitrary tool arguments. */
export interface TaskToolRecoveryBindingV1 {
  readonly version: 1;
  readonly seedDigest: string;
  readonly seed?: TaskRecoverySeedV1;
  readonly taskContractId: string | null;
  readonly taskEpoch: number;
  readonly activeTodoId?: string;
  readonly readOnly: boolean;
  readonly workspaceWrite?: true;
  readonly args: Readonly<{ path?: string; command?: string; cwd?: string }>;
}

export function createTaskRecoveryBinder(
  taskContext: TaskContextService,
  previousCommitDigest: () => string | undefined,
  progressAtAdmission: HarnessProgressState
) {
  let checkpoint: { digest: string; epoch: number } | undefined;
  return (input: {
    readonly descriptor?: ToolBindingDescriptorV1;
    readonly name: string;
    readonly args: Record<string, unknown>;
    readonly cwd: string;
    readonly activeTodoId?: string;
  }): TaskToolRecoveryBindingV1 | undefined => {
    const { descriptor, name, args, cwd, activeTodoId } = input;
    if (descriptor?.executorId !== `builtin:${name}:v1`) return undefined;
    if (name === 'process_session' || (name === 'exec_command' && args.interactive === true)) {
      return undefined;
    }
    if (
      !activeTodoId &&
      !['write_file', 'edit_file', 'read_file', 'todo_write', 'exec_command'].includes(name)
    ) {
      return undefined;
    }

    let seed: TaskRecoverySeedV1 | undefined;
    if (!checkpoint) {
      const state = taskContext.exportState();
      seed = {
        priorCommitDigest: previousCommitDigest() ?? null,
        cwd: resolve(cwd),
        revision: taskContext.revision,
        state,
        progressAtAdmission,
      };
      checkpoint = { digest: digestRuntimeValue(seed), epoch: state.taskEpoch ?? 1 };
    }
    const invocation =
      name === 'exec_command' && typeof args.command === 'string' ? args.command : undefined;
    const commandCwd = typeof args.cwd === 'string' ? normalizeToolPath(args.cwd) : '.';
    const contract = taskContext.getContract();
    const command =
      invocation &&
      redactTraceText(invocation) === invocation &&
      (classifyDirectVerificationCommand(invocation) ||
        (classifyVerificationSelector(invocation) === 'generic' &&
          contract?.criteria?.some(
            criterion =>
              requiredVerificationKinds(criterion.statement).includes('generic') &&
              requestedLocalChecks(criterion.statement).some(
                check =>
                  check.kind === 'generic' &&
                  matchesRequestedCheckInvocation(
                    invocation,
                    resolve(cwd, commandCwd),
                    check,
                    contract.allowedScope.cwd
                  )
              )
          )))
        ? invocation
        : undefined;
    const path =
      typeof args.path === 'string'
        ? workspaceArtifactPath(cwd, normalizeToolPath(args.path))
        : undefined;
    return {
      version: 1,
      seedDigest: checkpoint.digest,
      ...(seed ? { seed } : {}),
      taskContractId: taskContext.getContract()?.id ?? null,
      taskEpoch: checkpoint.epoch,
      activeTodoId,
      readOnly: descriptor.risk.readOnly,
      ...((name === 'write_file' || name === 'edit_file') && path && args.preview !== true
        ? { workspaceWrite: true as const }
        : {}),
      args: {
        path,
        command,
        cwd: command && typeof args.cwd === 'string' ? commandCwd : undefined,
      },
    };
  };
}

/** Derive evidence from the executor's committed outcome, not its display text. */
export function projectTaskToolEvidence(
  receipt: ToolInvocationReceiptV1,
  args: Readonly<Record<string, unknown>>,
  cwd: string
): { changedFile?: string; verification?: LocalVerificationReceipt } {
  if (receipt.terminalPhase !== 'execute') return {};
  const reportedWritePath = receipt.result.metadata?.workspaceWritePath;
  const changedFile =
    receipt.success &&
    (receipt.toolName === 'write_file' || receipt.toolName === 'edit_file') &&
    typeof reportedWritePath === 'string'
      ? workspaceArtifactPath(cwd, reportedWritePath)
      : undefined;
  const command =
    receipt.toolName === 'exec_command' &&
    args.interactive !== true &&
    (receipt.terminal === 'completed' ||
      (receipt.terminal === 'failed' && hasNonzeroShellExitCode(receipt.result.metadata))) &&
    receipt.verificationWorkspace !== null &&
    typeof args.command === 'string'
      ? args.command
      : undefined;
  const kind =
    command &&
    (classifyDirectVerificationCommand(command) ??
      (receipt.verificationWorkspace !== undefined && classifyVerificationSelector(command)));
  const verification =
    command && kind
      ? {
          kind,
          toolReceiptDigest: receipt.digest,
          command,
          cwd: resolve(cwd, typeof args.cwd === 'string' ? normalizeToolPath(args.cwd) : '.'),
          passed: receipt.success,
        }
      : undefined;
  return { changedFile, verification };
}

export function recordTaskTodoToolReceipt(
  taskContext: TaskContextService,
  todo: string | undefined,
  receipt: ToolInvocationReceiptV1,
  { changedFile, verification }: ReturnType<typeof projectTaskToolEvidence>
): void {
  if (
    receipt.toolName === 'process_session' ||
    (receipt.toolName === 'exec_command' && receipt.result.metadata?.processId !== undefined)
  )
    return;
  if (receipt.verificationWorkspace !== undefined) {
    taskContext.observeVerificationWorkspace(receipt.verificationWorkspace);
  }
  if (!todo || receipt.terminalPhase !== 'execute' || (!receipt.success && !verification)) return;
  taskContext.recordTaskTodoReceipt(todo, {
    digest: receipt.digest,
    passed: verification?.passed ?? receipt.success,
    kind: isLocalVerificationKind(verification?.kind) ? verification.kind : undefined,
    changedFile,
    command: verification?.command,
    cwd: verification?.cwd,
  });
}

interface BoundIntent {
  readonly event: RuntimeEventEnvelopeV1;
  readonly intent: ToolInvocationIntentV1;
  readonly binding: TaskToolRecoveryBindingV1;
}

/** Restore already-made effects. This never dispatches a model request or reexecutes a tool. */
export function recoverInterruptedTaskContext(input: {
  readonly store: ThreadEventStore;
  readonly previousCommit?: TurnCommitV1;
  readonly taskOptions: TaskContextServiceOptions;
  readonly loadImportedHistory?: () => readonly Message[];
  readonly restoreGoalState: () => GoalRuntimePersistedStateV2 | undefined;
}): TurnCommitV1 | undefined {
  const { store, previousCommit, taskOptions, restoreGoalState } = input;
  const projection = store.loadProjection();
  const turnId = projection.activeTurnId;
  if (!turnId) return;
  const turn = projection.turns[turnId];
  if (turn.commit || turn.mode === 'maintenance') return;

  const events: RuntimeEventEnvelopeV1[] = [];
  let cursor = turn.startedSeq;
  while (cursor < projection.cursor) {
    const page = store.replay(cursor, undefined, 'task_context_recovery');
    events.push(
      ...page.events.filter(event => event.turnId === turnId && event.seq <= projection.cursor)
    );
    cursor = page.nextCursor;
  }
  const steps = new Map<string, RuntimeEventEnvelopeV1>();
  const intents = new Map<string, BoundIntent>();
  let checkpoint: BoundIntent | undefined;
  for (const event of events) {
    if (event.payload.type === 'step.snapshot' && event.stepId) {
      steps.set(event.stepId, event);
    }
    const entry = readBoundIntent(event, steps);
    if (!entry) continue;
    intents.set(entry.intent.invocationId, entry);
    if (
      !checkpoint &&
      entry.binding.seed &&
      validSeed(entry.binding, previousCommit, taskOptions.cwd)
    ) {
      checkpoint = entry;
    }
  }
  const goalState = restoreGoalState();
  const interruptedGoal =
    turn.mode === 'goal' && goalState && 'status' in goalState ? goalState : undefined;
  const goalInterruptedBeforeTools =
    interruptedGoal?.status === 'paused' &&
    turn.itemIds.every(itemId => projection.items[itemId].kind !== 'command');
  // A Goal can crash on its first provider request, before a task seed is
  // bound to any tool. Persist its pause or a later reopen will see only the
  // older active Goal state and start another request.
  if (!checkpoint?.binding.seed && !goalInterruptedBeforeTools) return;
  const receipts = new Map<
    string,
    { readonly seq: number; readonly value: ToolInvocationReceiptV1 }
  >();
  for (const [index, fact] of events.entries()) {
    if (fact.payload.type !== 'tool.receipt' || !fact.itemId) continue;
    const item = projection.items[fact.itemId];
    const terminal = events[index + 1];
    if (!item?.name || !item.intent || !terminal || receipts.has(item.itemId)) continue;
    const receipt = linkedReceipt(fact, terminal, item.itemId, item.name, item.intent);
    if (!receipt) continue;
    receipts.set(item.itemId, { seq: fact.seq, value: receipt });
  }
  let taskContextState = taskOptions.state;
  let taskContextRevision = taskOptions.revision;
  if (checkpoint?.binding.seed) {
    const { seed, seedDigest, taskContractId, taskEpoch } = checkpoint.binding;
    const taskContext = createTaskContextService({
      ...taskOptions,
      state: seed.state,
      revision: seed.revision,
      requireLocalVerificationReceipt: true,
      captureVerificationWorkspace: undefined,
    });
    let unconfirmedWorkspaceRevisions = 0;
    for (const event of events) {
      if (event.seq < checkpoint.event.seq) continue;
      if (interruptedGoal && event.payload.type === 'turn.steered') {
        taskContext.observeGoalSteering(event.payload.data.input, interruptedGoal.goalId);
        continue;
      }
      if (!event.itemId) continue;
      const bound = intents.get(event.itemId);
      if (
        !bound ||
        bound.binding.seedDigest !== seedDigest ||
        bound.binding.taskContractId !== taskContractId ||
        bound.binding.taskEpoch !== taskEpoch
      ) {
        continue;
      }
      const receipt = receipts.get(event.itemId);
      if (receipt?.seq === event.seq && receipt.value.terminalPhase === 'execute') {
        restoreToolObservation(taskContext, receipt.value, bound.binding, seed.cwd);
      } else if (
        event.payload.type === 'item.started' &&
        !receipt &&
        bound.binding.workspaceWrite
      ) {
        // The filesystem effect is unknown. Invalidate earlier test results
        // without adding file-change evidence for this invocation.
        taskContext.noteIndeterminateWorkspaceChange();
        unconfirmedWorkspaceRevisions++;
      }
    }
    if (taskOptions.captureVerificationWorkspace) {
      taskContext.refreshVerificationWorkspace(taskOptions.captureVerificationWorkspace);
    }
    taskContext.recordProgress(seed.progressAtAdmission, unconfirmedWorkspaceRevisions);
    taskContextState = taskContext.exportState();
    taskContextRevision = taskContext.revision;
  } else if (interruptedGoal && events.some(event => event.payload.type === 'turn.steered')) {
    // A user correction is durable independently of the first tool in a turn.
    const taskContext = createTaskContextService(taskOptions);
    taskContext.observeUserInput(interruptedGoal.objective, interruptedGoal.goalId);
    for (const event of events) {
      if (event.payload.type === 'turn.steered') {
        taskContext.observeGoalSteering(event.payload.data.input, interruptedGoal.goalId);
      }
    }
    taskContextState = taskContext.exportState();
    taskContextRevision = taskContext.revision;
  }
  if (!taskContextState || taskContextRevision === undefined) return;

  const openItems: AppendRuntimeEventV1[] = turn.itemIds
    .map(itemId => projection.items[itemId])
    .filter(item => item.status === 'started')
    .map(item => ({
      turnId,
      itemId: item.itemId,
      stepId: item.stepId,
      payload: { type: 'item.indeterminate', data: { reason: interrupted } },
    }));
  // On a newly cut-over Session the provider still uses its imported transcript
  // until the first TurnCommit. Preserve that same base on recovery.
  const history = (store.loadAuthoritativeModelHistory() ??
    input.loadImportedHistory?.() ??
    []) as readonly Message[];
  const commit = createTurnCommitV1({
    commitId: randomUUID(),
    threadId: store.threadId,
    turnId,
    sourceCursor: projection.cursor + openItems.length,
    createdAt: Date.now(),
    history,
    taskContextState,
    taskContextRevision,
    terminal: { status: 'interrupted', reason: interrupted },
    goalState,
    stepSnapshotDigests: events.flatMap(event =>
      event.payload.type === 'step.snapshot' ? [event.payload.data.digest] : []
    ),
    capabilityReceiptDigests: events.flatMap(event =>
      event.payload.type === 'capability.receipt' ? [event.payload.data.digest] : []
    ),
    toolReceiptDigests: [...receipts.values()].map(receipt => receipt.value.digest),
  });
  store.appendDurableBatch(
    [
      ...openItems,
      turnCommitEventV1(commit),
      { turnId, payload: { type: 'turn.interrupted', data: { reason: interrupted } } },
    ],
    projection.cursor
  );
  return commit;
}

function readBoundIntent(
  event: RuntimeEventEnvelopeV1,
  steps: ReadonlyMap<string, RuntimeEventEnvelopeV1>
): BoundIntent | undefined {
  if (
    event.payload.type !== 'item.started' ||
    event.payload.data.kind !== 'command' ||
    !event.payload.data.intent ||
    !event.stepId
  )
    return;
  const step = steps.get(event.stepId);
  if (step?.payload.type !== 'step.snapshot') return;
  const intent = tryParseIntent(event.payload.data.intent);
  const binding = intent?.taskRecovery;
  if (
    !intent ||
    !binding ||
    binding.version !== 1 ||
    !binding.args ||
    intent.parentInvocationId ||
    intent.invocationId !== event.itemId ||
    intent.threadId !== event.threadId ||
    intent.turnId !== event.turnId ||
    intent.stepId !== event.stepId ||
    intent.toolName !== event.payload.data.name ||
    intent.requestDigest !== event.payload.data.inputDigest ||
    intent.snapshotDigest !== step.payload.data.digest
  )
    return;
  return { event, intent, binding };
}

function validSeed(
  binding: TaskToolRecoveryBindingV1,
  previousCommit: TurnCommitV1 | undefined,
  workspace: string
): boolean {
  const seed = binding.seed;
  return Boolean(
    seed &&
    seed.cwd === resolve(workspace) &&
    Array.isArray(seed.state?.ledger) &&
    seed.progressAtAdmission &&
    Number.isSafeInteger(seed.revision) &&
    seed.revision >= (previousCommit?.taskContextRevision ?? 0) &&
    seed.priorCommitDigest === (previousCommit?.digest ?? null) &&
    (seed.state.contract?.id ?? null) === binding.taskContractId &&
    (seed.state.taskEpoch ?? 1) === binding.taskEpoch &&
    digestRuntimeValue(seed) === binding.seedDigest
  );
}

function linkedReceipt(
  factEvent: RuntimeEventEnvelopeV1,
  terminalEvent: RuntimeEventEnvelopeV1,
  itemId: string,
  toolName: string,
  storedIntent: string
): ToolInvocationReceiptV1 | undefined {
  const intent = tryParseIntent(storedIntent);
  if (!intent) return;
  try {
    const receipt = validateDurableToolInvocationReceiptV1({
      factEvent,
      terminalEvent,
      item: { itemId, toolName },
    });
    return receipt.intentDigest === intent.digest &&
      receipt.invocationId === intent.invocationId &&
      receipt.threadId === intent.threadId &&
      receipt.turnId === intent.turnId &&
      receipt.stepId === intent.stepId &&
      receipt.parentInvocationId === intent.parentInvocationId &&
      receipt.snapshotDigest === intent.snapshotDigest &&
      receipt.toolName === intent.toolName
      ? receipt
      : undefined;
  } catch (error) {
    if (!(error instanceof DurableToolReceiptValidationError)) throw error;
    return undefined;
  }
}

function tryParseIntent(value: string): ToolInvocationIntentV1 | undefined {
  try {
    return parseToolInvocationIntentV1(value);
  } catch {
    return undefined;
  }
}

function restoreToolObservation(
  taskContext: TaskContextService,
  receipt: ToolInvocationReceiptV1,
  binding: TaskToolRecoveryBindingV1,
  cwd: string
): void {
  if (receipt.toolName === 'todo_write') {
    const todos = receipt.result.metadata?.taskTodos;
    if (
      receipt.success &&
      Array.isArray(todos) &&
      todos.length > 0 &&
      todos.every(
        todo =>
          typeof todo?.content === 'string' &&
          typeof todo.activeForm === 'string' &&
          ['pending', 'in_progress', 'completed'].includes(todo.status)
      )
    )
      taskContext.updateTaskTodos(todos as TodoItem[]);
    return;
  }
  const evidence = projectTaskToolEvidence(receipt, binding.args, cwd);
  recordTaskTodoToolReceipt(taskContext, binding.activeTodoId, receipt, evidence);
  taskContext.observeToolResult({
    name: receipt.toolName,
    args: { ...binding.args },
    result: serializeToolResult(receipt.result),
    duration: receipt.durationMs,
    success: receipt.success,
    error: receipt.result.error,
    summary: receipt.result.summary,
    toolReceiptDigest: receipt.digest,
    readOnly: binding.readOnly,
    ...evidence,
  });
}
