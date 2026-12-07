import { createHash } from 'crypto';
import { classifyDirectVerificationCommand } from '../framework/verification-command';
import type {
  ContextLedgerEntry,
  HarnessProgressState,
  ProgressCounts,
  ProgressDelta,
  ProgressReason,
  ProgressSnapshot,
  TaskContract,
  TaskCriterionStatus,
  TaskTodoItem,
} from './types';
import { isFreshVerification, isTrustedEvidence } from './verification';

function unique(values: Array<string | undefined>): string[] {
  return [
    ...new Set(
      values.filter((value): value is string => !!value?.trim()).map(value => value.trim())
    ),
  ].sort();
}

function metadataString(entry: ContextLedgerEntry, key: string): string | undefined {
  const value = entry.metadata?.[key];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function canonicalHash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
}

function criterionStates(contract: TaskContract | undefined): ProgressSnapshot['criterionStates'] {
  return (contract?.criteria ?? [])
    .map(criterion => ({
      id: criterion.id,
      status: (criterion.status ?? 'pending') as TaskCriterionStatus,
    }))
    .sort((left, right) => left.id.localeCompare(right.id));
}

function latestToolSignature(ledger: ContextLedgerEntry[]): string | undefined {
  const entry = [...ledger]
    .reverse()
    .find(item => item.type === 'tool_result' || item.type === 'verification');
  if (!entry) return undefined;
  return canonicalHash({
    toolName: metadataString(entry, 'toolName'),
    command: metadataString(entry, 'command'),
    path: metadataString(entry, 'path'),
    success: entry.metadata?.success,
    error: metadataString(entry, 'error'),
  });
}

interface ProgressInput {
  contract?: TaskContract;
  ledger: ContextLedgerEntry[];
  diagnostics?: string[];
  workspaceRevision?: number;
  unconfirmedWorkspaceRevisions?: number;
  taskTodos?: readonly TaskTodoItem[];
  now?: number;
}

function isVerificationObservation(entry: ContextLedgerEntry): boolean {
  if (entry.type !== 'verification' && entry.type !== 'test_result') return false;
  if (entry.metadata?.readOnly !== true && !metadataString(entry, 'readOnlyOutputHash'))
    return true;
  const command = metadataString(entry, 'command');
  return !!command && classifyDirectVerificationCommand(command) !== undefined;
}

function buildSnapshot(params: ProgressInput): ProgressSnapshot {
  const states = criterionStates(params.contract);
  const checks = params.ledger.filter(
    entry =>
      isVerificationObservation(entry) &&
      isFreshVerification(entry, params.workspaceRevision) &&
      isTrustedEvidence(entry)
  );
  const verificationByTarget = new Map<string, string>();
  for (const entry of checks) {
    const target = canonicalHash([
      metadataString(entry, 'verificationKind'),
      metadataString(entry, 'command') ?? entry.source.ref,
      metadataString(entry, 'cwd'),
    ]);
    verificationByTarget.set(target, canonicalHash([target, entry.metadata?.success]));
  }
  const reads = params.ledger.filter(
    entry => metadataString(entry, 'readOnlyOutputHash') && !isVerificationObservation(entry)
  );
  const explorationObservations = reads.map(entry =>
    canonicalHash([
      metadataString(entry, 'toolName'),
      metadataString(entry, 'command'),
      metadataString(entry, 'cwd'),
      metadataString(entry, 'path'),
      metadataString(entry, 'readOnlyOutputHash'),
    ])
  );
  const changedFiles = unique(params.ledger.map(entry => metadataString(entry, 'changedFile')));
  const decisionContents = params.ledger
    .filter(entry => entry.type === 'decision')
    .map(entry => entry.content);
  const blockers = unique(
    params.ledger
      .filter(entry => entry.type === 'blocker' || entry.type === 'risk')
      .map(entry => entry.content)
  ).slice(-20);
  const diagnostics = unique(params.diagnostics ?? []).slice(-20);
  const toolSignature = latestToolSignature(params.ledger);
  const workspaceStateHash = canonicalHash([params.workspaceRevision, changedFiles]);
  const material = {
    criterionStates: states,
    taskContractId: params.contract?.id,
    evidenceRefs: unique(checks.map(entry => entry.id)),
    changedFiles,
    workspaceRevision: params.workspaceRevision,
    verificationObservations: unique([...verificationByTarget.values()]),
    exploredPaths: unique(reads.map(entry => metadataString(entry, 'path'))),
    explorationObservations: unique(explorationObservations),
    todoStateHash: params.taskTodos?.length
      ? canonicalHash(params.taskTodos.map(todo => [todo.id, todo.status]).sort())
      : undefined,
    decisions: unique(decisionContents.slice(-20)),
    decisionObservations: unique(decisionContents.map(canonicalHash)),
    blockers,
    diagnostics,
    toolSignature,
    workspaceStateHash,
  };
  return { fingerprint: canonicalHash(material), ...material };
}

function difference(current: string[], previous: string[]): string[] {
  const before = new Set(previous);
  return current.filter(item => !before.has(item));
}

const PROGRESS_REASONS: ReadonlyArray<keyof ProgressCounts> = [
  'workspace_change',
  'verification_change',
  'explicit_task_state',
  'readonly_exploration',
  'agent_output',
];

function measureProgress(
  snapshot: ProgressSnapshot,
  previous: ProgressSnapshot | undefined,
  unconfirmedWorkspaceRevisions = 0
) {
  const previousStates = new Map(previous?.criterionStates.map(item => [item.id, item.status]));
  const criterionChanges = snapshot.criterionStates
    .filter(item => previousStates.get(item.id) !== item.status)
    .map(item => ({ id: item.id, from: previousStates.get(item.id), to: item.status }));
  const newChangedFiles = difference(snapshot.changedFiles, previous?.changedFiles ?? []);
  const newDecisions = difference(snapshot.decisions, previous?.decisions ?? []);
  const revisionChange = (snapshot.workspaceRevision ?? 0) - (previous?.workspaceRevision ?? 0);
  const previousChecks = revisionChange === 0 ? previous?.verificationObservations : undefined;
  const counts: ProgressCounts = {
    workspace_change: Math.max(
      newChangedFiles.length,
      revisionChange - unconfirmedWorkspaceRevisions
    ),
    verification_change: difference(snapshot.verificationObservations ?? [], previousChecks ?? [])
      .length,
    explicit_task_state: Number(
      criterionChanges.length > 0 ||
        snapshot.taskContractId !== previous?.taskContractId ||
        snapshot.todoStateHash !== previous?.todoStateHash
    ),
    readonly_exploration: difference(
      snapshot.explorationObservations ?? [],
      previous?.explorationObservations ?? []
    ).length,
    agent_output: difference(
      snapshot.decisionObservations ?? [],
      previous?.decisionObservations ?? previous?.decisions.map(canonicalHash) ?? []
    ).length,
  };
  return { counts, criterionChanges, newChangedFiles, newDecisions };
}

/** Harness-owned deterministic progress tracker used by all completion adapters. */
export class ProgressController {
  private state: HarnessProgressState;

  constructor(state?: HarnessProgressState) {
    this.state = state?.schemaVersion === 1 ? structuredClone(state) : { schemaVersion: 1 };
  }

  observe(params: ProgressInput, baseline = this.state): ProgressDelta {
    const snapshot = buildSnapshot(params);
    const previous = baseline.snapshot;
    const progress = measureProgress(snapshot, previous, params.unconfirmedWorkspaceRevisions);
    const reason: ProgressReason =
      PROGRESS_REASONS.find(kind => progress.counts[kind] > 0) ?? 'no_effect';
    // The caller may need a turn-wide delta for lifecycle decisions. Counters
    // still start at the last observation, so the final audit cannot recount
    // changes that were already seen by an intermediate completion audit.
    const counted =
      baseline === this.state
        ? progress
        : measureProgress(snapshot, this.state.snapshot, params.unconfirmedWorkspaceRevisions);
    const progressCountedByReason = { ...counted.counts };
    for (const kind of PROGRESS_REASONS) {
      progressCountedByReason[kind] += this.state.progressCountedByReason?.[kind] ?? 0;
    }
    const changed = reason !== 'no_effect';
    const repeatedSignatureCount =
      previous && !changed ? (baseline.lastDelta?.repeatedSignatureCount ?? 0) + 1 : 0;
    const delta: ProgressDelta = {
      schemaVersion: 1,
      changed,
      reason,
      criterionChanges: progress.criterionChanges,
      newEvidenceRefs: difference(snapshot.evidenceRefs, previous?.evidenceRefs ?? []),
      newChangedFiles: progress.newChangedFiles,
      newExploredPaths: difference(snapshot.exploredPaths ?? [], previous?.exploredPaths ?? []),
      newDecisions: progress.newDecisions,
      newBlockers: difference(snapshot.blockers, previous?.blockers ?? []),
      newDiagnostics: difference(snapshot.diagnostics, previous?.diagnostics ?? []),
      toolSignature: snapshot.toolSignature,
      workspaceStateHash: snapshot.workspaceStateHash,
      repeatedSignatureCount,
      recordedAt: params.now ?? Date.now(),
    };
    this.state = { schemaVersion: 1, snapshot, lastDelta: delta, progressCountedByReason };
    return structuredClone(delta);
  }

  toJSON(): HarnessProgressState {
    return structuredClone(this.state);
  }
}
