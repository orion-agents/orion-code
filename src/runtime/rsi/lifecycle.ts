import { lstatSync, mkdirSync, realpathSync, unlinkSync } from 'fs';
import { dirname, join, resolve } from 'path';
import { atomicWriteFileSync } from '../../services/atomic-write';
import { withFileLockSync } from '../../services/file-lock';
import { loadGlobalConfig } from '../../services/global-config';
import { readRsiComparison } from './evaluation';
import {
  readRsiGitFile,
  resolveRsiBase,
  resolveRsiCandidate,
  rsiGit,
  type RsiSkillCandidate,
} from './proposal';
import { readRsiJson, readRsiReceipt, readRsiState, writeRsiState } from './receipt';
import { inspectRsiSkill, readWorktreeSkill } from './skill-state';
import { collectRsiEvidence, parseRsiSelection } from './trajectory';
import type { RsiCategory, RsiTurnEvidenceV1 } from './contracts';

type LifecyclePhase =
  | 'applying'
  | 'applied_to_review'
  | 'accepted'
  | 'observed'
  | 'rolling_back'
  | 'rollback_pending_commit'
  | 'rolled_back'
  | 'rollback_verified';

interface RsiObservation {
  readonly workspace: string;
  readonly commit: string;
  readonly turns: readonly RsiTurnEvidenceV1[];
}

interface RsiLifecycleState {
  readonly version: 1;
  readonly proposalDigest: string;
  readonly comparisonDigest: string;
  readonly candidateDigest: string;
  readonly worktree: string;
  readonly phase: LifecyclePhase;
  readonly accepted?: { readonly commit: string; readonly at: number };
  readonly rollback?: { readonly parent: string; readonly commit?: string; readonly at?: number };
  readonly observations: readonly RsiObservation[];
  readonly rollbackObservation?: RsiObservation;
}

export interface RsiLifecycleReceipt extends RsiLifecycleState {
  readonly digest: string;
}

type LifecycleAction =
  | { readonly action: 'apply'; readonly candidate: string; readonly worktree: string }
  | { readonly action: 'accept'; readonly commit: string }
  | { readonly action: 'observe'; readonly input: string }
  | { readonly action: 'rollback'; readonly worktree: string; readonly commit?: string };

export function readRsiLifecycle(
  output: string,
  proposalDigest: string,
  comparisonDigest?: string
) {
  const state = readRsiState<RsiLifecycleReceipt>(join(output, 'lifecycle.json'));
  if (
    state &&
    (state.proposalDigest !== proposalDigest || state.comparisonDigest !== comparisonDigest)
  ) {
    throw new Error('RSI lifecycle does not match the proposal and comparison receipts.');
  }
  return state;
}

export function summarizeRsiObservations(state: RsiLifecycleReceipt, category: RsiCategory) {
  const turns = state.observations
    .flatMap(item => item.turns)
    .filter(turn => turn.category === category);
  if (turns.length === 0) return undefined;
  return {
    turns: turns.length,
    recurrences: turns.filter(turn => turn.result !== 'accepted').length,
    toolCalls: turns.reduce((sum, turn) => sum + turn.toolReceipts.length, 0),
    elapsedMs: turns.reduce((sum, turn) => sum + (turn.skillProof?.elapsedMs ?? 0), 0),
  };
}

function commonGitDir(cwd: string): string {
  return realpathSync(
    rsiGit(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim()
  );
}

function reviewGitDir(repository: string, worktree: string, baseCommit: string): string {
  resolveRsiBase({ repository: worktree, baseCommit });
  const common = commonGitDir(worktree);
  const gitDir = realpathSync(rsiGit(worktree, ['rev-parse', '--absolute-git-dir']).trim());
  if (worktree === repository || common !== commonGitDir(repository) || gitDir === common) {
    throw new Error('RSI apply needs a separate linked Git worktree of the selected repository.');
  }
  return gitDir;
}

function head(cwd: string) {
  return rsiGit(cwd, ['rev-parse', 'HEAD']).trim();
}

function assertDescends(cwd: string, ancestor: string, commit: string) {
  try {
    rsiGit(cwd, ['merge-base', '--is-ancestor', ancestor, commit]);
  } catch {
    throw new Error('The review worktree HEAD does not descend from the accepted RSI commit.');
  }
}

function assertTargetUnstaged(cwd: string, candidate: RsiSkillCandidate) {
  if (rsiGit(cwd, ['diff', '--cached', '--name-only', '-z', '--', candidate.path])) {
    throw new Error('Unstage the target Skill before running RSI.');
  }
}

function otherSkillPath(candidate: RsiSkillCandidate) {
  const root = candidate.path.startsWith('.agents/') ? '.orion-code/skills' : '.agents/skills';
  return `${root}/${candidate.skill}/SKILL.md`;
}

function replaceSkill(
  worktree: string,
  candidate: RsiSkillCandidate,
  before: string | undefined,
  after: string | undefined
) {
  const current = readWorktreeSkill(worktree, candidate.path);
  if (
    readWorktreeSkill(worktree, otherSkillPath(candidate)) !== undefined ||
    (current !== before && current !== after)
  )
    throw new Error('The target Skill changed or has a conflicting project copy.');
  if (current === after) return;
  const path = join(worktree, candidate.path);
  if (after === undefined) {
    unlinkSync(path);
  } else {
    mkdirSync(dirname(path), { recursive: true, mode: 0o755 });
    const mode = current === undefined ? 0o644 : lstatSync(path).mode & 0o777;
    atomicWriteFileSync(path, after, { mode, fsync: true });
  }
  if (readWorktreeSkill(worktree, candidate.path) !== after)
    throw new Error('RSI Skill readback differs after writing.');
}

function verifyReviewCommit(
  worktree: string,
  commit: string,
  parent: string,
  candidate: RsiSkillCandidate,
  expected: string | undefined
) {
  resolveRsiBase({ repository: worktree, baseCommit: commit });
  const [actualParent, ...otherParents] = rsiGit(worktree, ['show', '-s', '--format=%P', commit])
    .trim()
    .split(' ');
  const changed = rsiGit(worktree, [
    'diff-tree',
    '--no-commit-id',
    '--name-only',
    '-r',
    '-z',
    parent,
    commit,
    '--',
  ]);
  const mode = (ref: string) =>
    rsiGit(worktree, ['ls-tree', '-z', ref, '--', candidate.path]).split(' ')[0];
  if (
    head(worktree) !== commit ||
    actualParent !== parent ||
    otherParents.length !== 0 ||
    changed !== `${candidate.path}\0` ||
    (expected !== undefined && mode(commit) !== (mode(parent) || '100644')) ||
    readRsiGitFile(worktree, commit, candidate.path) !== expected ||
    readWorktreeSkill(worktree, candidate.path) !== expected ||
    readWorktreeSkill(worktree, otherSkillPath(candidate)) !== undefined
  )
    throw new Error(
      'The review commit must be at HEAD, descend directly from the recorded parent, and change only the exact RSI Skill.'
    );
  assertTargetUnstaged(worktree, candidate);
}

export async function advanceRsi(
  output: string,
  request: LifecycleAction
): Promise<RsiLifecycleReceipt> {
  const directory = realpathSync(resolve(output));
  const proposal = readRsiReceipt(directory);
  const comparison = readRsiComparison(directory, proposal.digest);
  const candidate = proposal.proposal;
  if (
    !('patch' in candidate) ||
    comparison?.phase !== 'awaiting_review' ||
    comparison.verdict !== 'improved' ||
    comparison.candidateDigest !== candidate.candidateContentDigest
  )
    throw new Error('RSI apply requires a paired evaluation that reached awaiting_review.');

  const { before, after } = await resolveRsiCandidate(proposal.repository, candidate);
  const path = join(directory, 'lifecycle.json');
  const read = () => readRsiLifecycle(directory, proposal.digest, comparison.digest);
  const initial = read();
  const worktree =
    'worktree' in request ? realpathSync(resolve(request.worktree)) : initial?.worktree;
  if (!worktree) throw new Error('Apply the candidate to a review worktree first.');
  const gitDir = reviewGitDir(proposal.repository, worktree, candidate.baseCommit);
  const save = (state: RsiLifecycleState, update: Partial<RsiLifecycleState>) => {
    const {
      version,
      proposalDigest,
      comparisonDigest,
      candidateDigest,
      worktree,
      phase,
      accepted,
      rollback,
      observations,
      rollbackObservation,
    } = { ...state, ...update };
    return writeRsiState(path, {
      version,
      proposalDigest,
      comparisonDigest,
      candidateDigest,
      worktree,
      phase,
      observations,
      ...(accepted ? { accepted } : {}),
      ...(rollback ? { rollback } : {}),
      ...(rollbackObservation ? { rollbackObservation } : {}),
    });
  };
  const lock = <T>(fn: () => T) =>
    withFileLockSync(path, () => withFileLockSync(join(gitDir, 'orion-rsi'), fn));

  if (request.action === 'observe') {
    if (
      !initial?.accepted ||
      (initial.phase !== 'accepted' &&
        initial.phase !== 'observed' &&
        initial.phase !== 'rolled_back' &&
        initial.phase !== 'rollback_verified')
    )
      throw new Error(
        'Record the verified adoption or rollback commit before observing its effect.'
      );
    const isRollback = initial.phase === 'rolled_back' || initial.phase === 'rollback_verified';
    const requiredCommit = isRollback ? initial.rollback!.commit! : initial.accepted.commit;
    const since = isRollback ? initial.rollback!.at! : initial.accepted.at;
    const expected = isRollback ? before : after;
    const input = parseRsiSelection(readRsiJson(request.input));
    const workspace = resolveRsiBase(input);
    const selection = { ...input, repository: workspace };
    if (
      commonGitDir(workspace) !== commonGitDir(worktree) ||
      selection.baseCommit !== head(workspace)
    ) {
      throw new Error(
        'Observation must name a checkout of the same repository and its current HEAD.'
      );
    }
    assertDescends(workspace, requiredCommit, selection.baseCommit);
    if (readRsiGitFile(workspace, selection.baseCommit, candidate.path) !== expected) {
      throw new Error('The observed commit does not contain the expected Skill revision.');
    }
    const skill = await inspectRsiSkill(
      workspace,
      candidate,
      expected,
      loadGlobalConfig().skills?.paths
    );
    const evidence = collectRsiEvidence(selection, skill);
    if (evidence.some(turn => !turn.skillProof?.verified || turn.skillProof.startedAt < since)) {
      throw new Error(
        'Each follow-up must be a new durable turn with verified use of the expected Skill revision.'
      );
    }
    return lock(() => {
      if (
        read()?.digest !== initial.digest ||
        head(workspace) !== selection.baseCommit ||
        readWorktreeSkill(workspace, candidate.path) !== expected ||
        readWorktreeSkill(workspace, otherSkillPath(candidate)) !== undefined
      )
        throw new Error('The observed workspace or RSI state has changed. Retry the observation.');
      const observation = { workspace, commit: selection.baseCommit, turns: evidence };
      if (initial.phase === 'rollback_verified') {
        const saved = initial.rollbackObservation!;
        if (
          saved.workspace !== workspace ||
          saved.commit !== observation.commit ||
          JSON.stringify(saved.turns.map(turn => turn.turnCommitDigest)) !==
            JSON.stringify(evidence.map(turn => turn.turnCommitDigest))
        )
          throw new Error('The rollback already has a different verified observation.');
        return initial;
      }
      if (isRollback)
        return save(initial, { phase: 'rollback_verified', rollbackObservation: observation });
      const seen = new Set(
        initial.observations.flatMap(item => item.turns.map(turn => turn.turnCommitDigest))
      );
      const fresh = evidence.filter(turn => !seen.has(turn.turnCommitDigest));
      if (fresh.length === 0) return initial;
      if (seen.size + fresh.length > 64)
        throw new Error('This RSI run already has its maximum 64 observations.');
      return save(initial, {
        phase: 'observed',
        observations: [...initial.observations, { ...observation, turns: fresh }],
      });
    });
  }

  return lock(() => {
    let state = read();
    if (state && state.worktree !== worktree)
      throw new Error('The run is bound to a different review worktree.');
    if (request.action === 'apply') {
      if (request.candidate !== candidate.candidateContentDigest)
        throw new Error('Explicit candidate digest approval is required.');
      if (state && state.phase !== 'applying') return state;
      if (head(worktree) !== candidate.baseCommit)
        throw new Error('The review worktree HEAD must match the proposal base.');
      assertTargetUnstaged(worktree, candidate);
      if (!state) {
        if (
          readWorktreeSkill(worktree, candidate.path) !== before ||
          readWorktreeSkill(worktree, otherSkillPath(candidate)) !== undefined
        )
          throw new Error('The target Skill has local changes or another project copy.');
        state = writeRsiState(path, {
          version: 1,
          proposalDigest: proposal.digest,
          comparisonDigest: comparison.digest,
          candidateDigest: candidate.candidateContentDigest,
          worktree,
          phase: 'applying',
          observations: [],
        } satisfies RsiLifecycleState);
      }
      replaceSkill(worktree, candidate, before, after);
      return save(state, { phase: 'applied_to_review' });
    }
    if (request.action === 'accept') {
      if (state?.accepted?.commit === request.commit) return state;
      if (!state || state.phase !== 'applied_to_review')
        throw new Error('Apply the candidate before recording its review commit.');
      verifyReviewCommit(worktree, request.commit, candidate.baseCommit, candidate, after);
      return save(state, {
        phase: 'accepted',
        accepted: { commit: request.commit, at: Date.now() },
      });
    }
    if (!state?.accepted) throw new Error('Accept the candidate before rolling it back.');
    if (request.commit !== undefined) {
      if (state.rollback?.commit === request.commit) return state;
      if (state.phase !== 'rollback_pending_commit' || !state.rollback) {
        throw new Error('Prepare the rollback before recording its separate commit.');
      }
      verifyReviewCommit(worktree, request.commit, state.rollback.parent, candidate, before);
      return save(state, {
        phase: 'rolled_back',
        rollback: { ...state.rollback, commit: request.commit, at: Date.now() },
      });
    }
    if (
      state.phase === 'rollback_pending_commit' ||
      state.phase === 'rolled_back' ||
      state.phase === 'rollback_verified'
    )
      return state;
    const parent = state.rollback?.parent ?? head(worktree);
    if (head(worktree) !== parent || readRsiGitFile(worktree, parent, candidate.path) !== after)
      throw new Error('The current HEAD no longer has the accepted RSI Skill.');
    assertDescends(worktree, state.accepted.commit, parent);
    assertTargetUnstaged(worktree, candidate);
    if (state.phase !== 'rolling_back') {
      if (
        readWorktreeSkill(worktree, candidate.path) !== after ||
        readWorktreeSkill(worktree, otherSkillPath(candidate)) !== undefined
      )
        throw new Error('The accepted Skill has local changes or another project copy.');
      state = save(state, { phase: 'rolling_back', rollback: { parent } });
    }
    replaceSkill(worktree, candidate, after, before);
    return save(state, { phase: 'rollback_pending_commit' });
  });
}
