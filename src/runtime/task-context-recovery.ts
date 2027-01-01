import { randomUUID } from 'crypto';
import { resolve } from 'path';

import { serializeToolResult } from '../framework/tool-serializer';
import type { TodoItem } from '../framework/tool-state';
import {
  classifyDirectVerificationCommand,
  classifyVerificationSelector,
  hasNonzeroShellExitCode,
  isLocalVerificationKind,
  isEmptyCargoTestFeedback,
  type LocalVerificationReceipt,
} from '../framework/verification-command';
import { classifyIntent } from '../harness/intent';
import type { HarnessProgressState, HarnessState } from '../harness/types';
import {
  isFreshVerification,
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
import type { ThreadProjectionV1 } from './thread-projection';
import {
  createTurnCommitV1,
  parseTurnCommitV1,
  turnCommitEventV1,
  type InterruptedTurnRecoveryV1,
  type TurnCommitV1,
} from './turn-commit';

const interrupted = 'runtime_restarted_before_terminal_commit';
const maxRecoveryEffects = 6;

function isRecoveryContinuation(input: string): boolean {
  const text = input.trim();
  return (
    classifyIntent(text).kind === 'continue_current_task' ||
    /^(?:please\s+)?(?:continue|resume|keep working on)\s+(?:the\s+)?(?:same|previous|interrupted|current|last)\s+(?:(?:repository|coding|development)\s+)?(?:task|work|session|turn)\b/iu.test(
      text
    ) ||
    /^(?:please\s+)?(?:continue|resume)\s+where (?:we|you) left off[.!]?$/iu.test(text) ||
    /^(?:请\s*)?(?:继续|接着做|恢复)\s*(?:(?:处理|完成|修复|推进)\s*)?(?:当前|刚才|刚刚|之前|上次|未完成|中断)(?:的)?(?:任务|工作|会话|回合)(?:$|[\s，。！、,.!?])/u.test(
      text
    )
  );
}

function boundedRecoveryText(text: string, maxBytes: number): string {
  const redacted = redactTraceText(text).trim();
  const bytes = Buffer.from(redacted);
  if (bytes.length <= maxBytes) return redacted;
  return (
    bytes
      .subarray(0, maxBytes)
      .toString('utf8')
      .replace(/\uFFFD$/u, '') + '…'
  );
}

function selectRecoveryEffects(
  effects: InterruptedTurnRecoveryV1['effects']
): InterruptedTurnRecoveryV1['effects'] {
  const priority = (effect: InterruptedTurnRecoveryV1['effects'][number]) =>
    effect.kind === 'verification'
      ? 2
      : effect.kind === 'write' || effect.outcome === 'unknown'
        ? 1
        : 0;
  return [...effects]
    .reverse()
    .sort((left, right) => priority(right) - priority(left))
    .slice(0, maxRecoveryEffects)
    .reverse();
}

/** A single historical hand-off, for the first explicitly continued ordinary turn. */
export function interruptedTurnRecoveryPrompt(
  projection: ThreadProjectionV1,
  input: string,
  taskContext: TaskContextService
): string | undefined {
  if (!isRecoveryContinuation(input)) return;
  let latest;
  for (const turn of Object.values(projection.turns)) {
    if (turn.mode !== 'maintenance' && turn.commit && (!latest || turn.commit.seq > latest.seq)) {
      latest = turn.commit;
    }
  }
  if (latest?.terminal !== 'interrupted') return;
  const commit = parseTurnCommitV1(latest.receipt);
  const recovery = commit.recovery;
  if (!recovery) return;

  const state = taskContext.exportState();
  let hasCurrentPassedVerification = false;
  const effects = recovery.effects.map(effect => {
    let outcome: string = effect.outcome;
    if (effect.kind === 'verification' && effect.outcome !== 'unknown') {
      const current = state.ledger.some(
        entry =>
          (entry.type === 'verification' || entry.type === 'test_result') &&
          entry.metadata?.toolReceiptDigest === effect.receiptDigest &&
          isFreshVerification(entry, state.workspaceRevision)
      );
      outcome = current ? (effect.outcome === 'completed' ? 'passed' : 'failed') : 'stale';
      hasCurrentPassedVerification ||= outcome === 'passed';
    }
    const label =
      effect.kind === 'write'
        ? 'Workspace write'
        : effect.kind === 'verification'
          ? 'Verification'
          : 'Tool outcome';
    return `- ${label}: ${outcome} — ${JSON.stringify(effect.label)}`;
  });

  return [
    '[Interrupted turn recovery]',
    'Historical session data for this continuation. The current user request takes precedence. ' +
      'Completed effects were already applied. Observe unknown outcomes before retrying a side effect.',
    ...(hasCurrentPassedVerification
      ? [
          'A passed verification below has already been checked against the current workspace. ' +
            'It satisfies that check and may be reported as already run. ' +
            'Do not rerun it merely because the process restarted or the user said to continue. ' +
            'Run it again when the workspace changes, the evidence is insufficient for the current task, ' +
            'or the current user specifically asks for a fresh verification. ' +
            'If no work is outstanding, respond using the recorded result without another tool call.',
        ]
      : []),
    `Original user instruction: ${JSON.stringify(recovery.instruction)}`,
    ...(recovery.correction
      ? [`Last user correction: ${JSON.stringify(recovery.correction)}`]
      : []),
    ...effects,
    ...(!recovery.effects.some(effect => effect.kind === 'verification')
      ? ['No persisted verification result for this interrupted turn.']
      : []),
  ].join('\n');
}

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
    !isEmptyCargoTestFeedback(receipt.result.metadata?.verification) &&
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
  // Ordinary turns have a durable user input even if no tool seed was written.
  // Keep Goal recovery on its existing pause and task-checkpoint path.
  if (turn.mode === 'goal' && !checkpoint?.binding.seed && !goalInterruptedBeforeTools) return;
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
      if (event.payload.type === 'turn.steered') {
        if (interruptedGoal) {
          taskContext.observeGoalSteering(event.payload.data.input, interruptedGoal.goalId);
        } else {
          taskContext.observeUserInput(event.payload.data.input);
        }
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
  } else if (turn.mode !== 'goal') {
    const taskContext = createTaskContextService(taskOptions);
    taskContext.observeUserInput(turn.input);
    for (const event of events) {
      if (event.payload.type === 'turn.steered') {
        taskContext.observeUserInput(event.payload.data.input);
      }
    }
    if (
      turn.itemIds.some(id => {
        const item = projection.items[id];
        return item.kind === 'command' && item.status === 'started' && !receipts.has(id);
      })
    ) {
      taskContext.noteIndeterminateWorkspaceChange();
    }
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
  const inherited = isRecoveryContinuation(turn.input) ? previousCommit?.recovery : undefined;
  const acceptedCorrection = [...events]
    .reverse()
    .find(event => event.payload.type === 'turn.steered');
  const correction =
    acceptedCorrection?.payload.type === 'turn.steered'
      ? boundedRecoveryText(acceptedCorrection.payload.data.input, 480)
      : inherited?.correction;
  const recoveredEffects: InterruptedTurnRecoveryV1['effects'][number][] = [];
  for (const id of turn.itemIds) {
    const item = projection.items[id];
    if (item.kind !== 'command' || !item.name || ['read_file', 'todo_write'].includes(item.name)) {
      continue;
    }
    const receipt = receipts.get(id)?.value;
    const bound = intents.get(id);
    if (!receipt) {
      if (item.status === 'started') {
        recoveredEffects.push({
          kind: bound?.binding.workspaceWrite ? 'write' : 'tool',
          label: boundedRecoveryText(bound?.binding.args.path ?? item.name, 120),
          outcome: 'unknown',
        });
      }
      continue;
    }
    if (receipt.terminalPhase !== 'execute') continue;
    if (
      receipt.toolName === 'process_session' ||
      (receipt.toolName === 'exec_command' && receipt.result.metadata?.processId !== undefined)
    ) {
      recoveredEffects.push({ kind: 'tool', label: receipt.toolName, outcome: 'unknown' });
      continue;
    }
    const { changedFile, verification } = projectTaskToolEvidence(
      receipt,
      bound?.binding.args ?? {},
      taskOptions.cwd
    );
    recoveredEffects.push({
      kind: verification ? 'verification' : changedFile ? 'write' : 'tool',
      label: boundedRecoveryText(verification?.command ?? changedFile ?? receipt.toolName, 120),
      outcome: receipt.success ? 'completed' : verification ? 'failed' : 'unknown',
      receiptDigest: receipt.digest,
    });
  }
  const recovery =
    turn.mode === 'goal'
      ? undefined
      : {
          instruction: inherited?.instruction ?? boundedRecoveryText(turn.input, 720),
          ...(correction ? { correction } : {}),
          effects: selectRecoveryEffects([...(inherited?.effects ?? []), ...recoveredEffects]),
        };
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
    recovery,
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
