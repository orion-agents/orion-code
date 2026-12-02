import { createHash } from 'crypto';
import type {
  ContextLedgerEntry,
  HarnessProgressState,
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

function buildSnapshot(params: ProgressInput): ProgressSnapshot {
  const states = criterionStates(params.contract);
  const checks = params.ledger.filter(
    entry =>
      (entry.type === 'verification' || entry.type === 'test_result') &&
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
  const reads = params.ledger.filter(entry => metadataString(entry, 'readOnlyOutputHash'));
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
  const decisions = unique(
    params.ledger.filter(entry => entry.type === 'decision').map(entry => entry.content)
  ).slice(-20);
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
    evidenceRefs: unique(checks.map(entry => entry.id)),
    changedFiles,
    workspaceRevision: params.workspaceRevision,
    verificationObservations: unique([...verificationByTarget.values()]),
    exploredPaths: unique(reads.map(entry => metadataString(entry, 'path'))),
    explorationObservations: unique(explorationObservations),
    todoStateHash: params.taskTodos?.length
      ? canonicalHash(params.taskTodos.map(todo => [todo.id, todo.status]).sort())
      : undefined,
    decisions,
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

function classifyProgress(
  snapshot: ProgressSnapshot,
  previous: ProgressSnapshot | undefined,
  changes: Pick<ProgressDelta, 'newChangedFiles' | 'criterionChanges' | 'newDecisions'>,
  unconfirmedWorkspaceRevisions = 0
): ProgressReason {
  if (
    changes.newChangedFiles.length ||
    (snapshot.workspaceRevision ?? 0) - (previous?.workspaceRevision ?? 0) >
      unconfirmedWorkspaceRevisions
  ) {
    return 'workspace_change';
  }
  if (
    difference(snapshot.verificationObservations ?? [], previous?.verificationObservations ?? [])
      .length
  ) {
    return 'verification_change';
  }
  if (changes.criterionChanges.length || snapshot.todoStateHash !== previous?.todoStateHash) {
    return 'explicit_task_state';
  }
  if (
    difference(snapshot.explorationObservations ?? [], previous?.explorationObservations ?? [])
      .length
  ) {
    return 'readonly_exploration';
  }
  if (changes.newDecisions.length) return 'agent_output';
  return 'no_effect';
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
    const previousStates = new Map(previous?.criterionStates.map(item => [item.id, item.status]));
    const criterionChanges = snapshot.criterionStates
      .filter(item => previousStates?.get(item.id) !== item.status)
      .map(item => ({ id: item.id, from: previousStates?.get(item.id), to: item.status }));
    const newChangedFiles = difference(snapshot.changedFiles, previous?.changedFiles ?? []);
    const newDecisions = difference(snapshot.decisions, previous?.decisions ?? []);
    const reason = classifyProgress(
      snapshot,
      previous,
      { newChangedFiles, criterionChanges, newDecisions },
      params.unconfirmedWorkspaceRevisions
    );
    const changed = reason !== 'no_effect';
    const repeatedSignatureCount =
      previous && !changed ? (baseline.lastDelta?.repeatedSignatureCount ?? 0) + 1 : 0;
    const delta: ProgressDelta = {
      schemaVersion: 1,
      changed,
      reason,
      criterionChanges,
      newEvidenceRefs: difference(snapshot.evidenceRefs, previous?.evidenceRefs ?? []),
      newChangedFiles,
      newExploredPaths: difference(snapshot.exploredPaths ?? [], previous?.exploredPaths ?? []),
      newDecisions,
      newBlockers: difference(snapshot.blockers, previous?.blockers ?? []),
      newDiagnostics: difference(snapshot.diagnostics, previous?.diagnostics ?? []),
      toolSignature: snapshot.toolSignature,
      workspaceStateHash: snapshot.workspaceStateHash,
      repeatedSignatureCount,
      recordedAt: params.now ?? Date.now(),
    };
    this.state = { schemaVersion: 1, snapshot, lastDelta: delta };
    return structuredClone(delta);
  }

  toJSON(): HarnessProgressState {
    return structuredClone(this.state);
  }
}
