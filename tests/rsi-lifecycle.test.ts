import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import type { RsiTurnEvidenceV1 } from '../src/runtime/rsi/contracts';
import type { RsiComparisonReceiptV1 } from '../src/runtime/rsi/evaluation';
import {
  advanceRsi,
  readRsiLifecycle,
  summarizeRsiObservations,
  type RsiLifecycleReceipt,
} from '../src/runtime/rsi/lifecycle';
import {
  proposeRsiSkill,
  resolveRsiCandidate,
  rsiGit,
  type RsiSkillCandidate,
} from '../src/runtime/rsi/proposal';
import { buildRsiReceipt, writeRsiReceipt, writeRsiState } from '../src/runtime/rsi/receipt';
import * as trajectory from '../src/runtime/rsi/trajectory';

const target = '.agents/skills/caller-check/SKILL.md';
const other = '.orion-code/skills/caller-check/SKILL.md';
const skill = [
  '---',
  'name: caller-check',
  'description: Check changes before review.',
  'capabilities: [read_file]',
  '---',
  '',
  'Check the modified module.',
  '',
].join('\n');

const turn: RsiTurnEvidenceV1 = {
  sessionId: '318b6b44-095f-4aa1-a220-a20c1db7c09d',
  threadId: 'thread-one',
  turnId: '41e04cac-9139-472d-8b92-1d751f471e0a',
  category: 'cross_module_callers',
  result: 'corrected',
  skill: 'caller-check',
  turnCommitDigest: 'a'.repeat(64),
  terminal: 'completed',
  toolReceipts: [],
  loadedSkillDigests: [],
};

function write(root: string, path: string, text: string) {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

function commit(root: string, message: string, ...files: string[]) {
  if (files.length) rsiGit(root, ['add', '-A', '--', ...files]);
  rsiGit(root, [
    '-c',
    'user.name=Orion fixture',
    '-c',
    'user.email=orion-fixture@example.invalid',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-qm',
    message,
  ]);
  return rsiGit(root, ['rev-parse', 'HEAD']).trim();
}

describe('RSI Git adoption lifecycle', () => {
  let dir: string;
  let root: string;
  let review: string;
  let run: string;
  let base: string;
  let candidate: RsiSkillCandidate;
  let comparison: RsiComparisonReceiptV1;

  async function prepare(evidence: readonly RsiTurnEvidenceV1[]) {
    const proposal = await proposeRsiSkill(root, base, evidence);
    if (!('patch' in proposal)) throw new Error('Expected a Skill proposal');
    candidate = proposal;
    const receipt = buildRsiReceipt(root, 'b'.repeat(64), evidence, proposal);
    writeRsiReceipt(run, receipt);
    comparison = writeRsiState(join(run, 'comparison.json'), {
      version: 1,
      proposalDigest: receipt.digest,
      candidateDigest: candidate.candidateContentDigest,
      suitePath: join(dir, 'suite.json'),
      suiteDigest: 'c'.repeat(64),
      executionProfileDigest: 'd'.repeat(64),
      pairs: [],
      phase: 'awaiting_review',
      verdict: 'improved',
    });
  }

  function state() {
    return readRsiLifecycle(run, comparison.proposalDigest, comparison.digest);
  }

  function apply(path = review, digest = candidate.candidateContentDigest) {
    return advanceRsi(run, { action: 'apply', candidate: digest, worktree: path });
  }

  function accept(hash: string) {
    return advanceRsi(run, { action: 'accept', commit: hash });
  }

  function rollback(hash?: string) {
    return advanceRsi(run, {
      action: 'rollback',
      worktree: review,
      ...(hash ? { commit: hash } : {}),
    });
  }

  async function adopt() {
    await apply();
    const hash = commit(review, 'Adopt exact Skill change', candidate.path);
    const receipt = await accept(hash);
    return { hash, receipt };
  }

  function observe(workspace: string, head: string) {
    const input = join(dir, 'follow-up.json');
    writeFileSync(
      input,
      JSON.stringify({
        version: 1,
        repository: workspace,
        baseCommit: head,
        turns: [
          {
            sessionId: turn.sessionId,
            turnId: turn.turnId,
            category: turn.category,
            result: turn.result,
            skill: candidate.skill,
          },
        ],
      })
    );
    return advanceRsi(run, { action: 'observe', input });
  }

  function observeProof(when: number, properties: Partial<RsiTurnEvidenceV1> = {}) {
    return {
      ...turn,
      skill: candidate.skill,
      skillProof: {
        verified: true,
        startedAt: when,
        elapsedMs: 40,
        descriptorDigest: 'e'.repeat(64),
        capabilityReceiptDigests: ['f'.repeat(64)],
        promptDigests: ['0'.repeat(64)],
      },
      ...properties,
    };
  }

  function seedState(
    receipt: RsiLifecycleReceipt,
    changes: Partial<Omit<RsiLifecycleReceipt, 'digest'>>
  ) {
    const { digest, ...body } = receipt;
    expect(digest).toEqual(expect.any(String));
    return writeRsiState(join(run, 'lifecycle.json'), { ...body, ...changes });
  }

  beforeEach(async () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'orion-rsi-lifecycle-')));
    root = join(dir, 'repo');
    review = join(dir, 'review');
    run = join(dir, 'run');
    mkdirSync(root);
    rsiGit(root, ['init', '-q']);
    write(root, target, skill);
    write(root, 'notes.md', 'Original notes\n');
    base = commit(root, 'Baseline', target, 'notes.md');
    rsiGit(root, ['worktree', 'add', '--detach', review, base]);
    await prepare([turn]);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  test('applies only in the linked worktree, verifies a human commit, and rolls back only that change', async () => {
    const applied = await apply();
    expect(applied.phase).toBe('applied_to_review');
    expect(readFileSync(join(root, target), 'utf8')).toBe(skill);
    expect(readFileSync(join(review, target), 'utf8')).toContain('When a public interface changes');
    expect(rsiGit(review, ['diff', '--cached', '--name-only'])).toBe('');
    expect(await apply()).toEqual(applied);
    await expect(accept(base)).rejects.toThrow('review commit must be at HEAD');
    await expect(observe(review, base)).rejects.toThrow('Record the verified adoption');

    const acceptedCommit = commit(review, 'Approve Skill', target);
    const accepted = await accept(acceptedCommit);
    expect(accepted).toMatchObject({ phase: 'accepted', accepted: { commit: acceptedCommit } });
    expect(await accept(acceptedCommit)).toEqual(accepted);
    await expect(rollback(acceptedCommit)).rejects.toThrow('Prepare the rollback');

    write(review, 'notes.md', 'Independent change\n');
    const parent = commit(review, 'Independent work after approval', 'notes.md');
    const pending = await rollback();
    expect(pending).toMatchObject({ phase: 'rollback_pending_commit', rollback: { parent } });
    expect(readFileSync(join(review, target), 'utf8')).toBe(skill);
    expect(readFileSync(join(review, 'notes.md'), 'utf8')).toBe('Independent change\n');
    expect(await rollback()).toEqual(pending);
    await expect(observe(review, parent)).rejects.toThrow('Record the verified adoption');

    const rollbackCommit = commit(review, 'Restore original Skill', target);
    const rolledBack = await rollback(rollbackCommit);
    expect(rolledBack).toMatchObject({
      phase: 'rolled_back',
      rollback: { parent, commit: rollbackCommit },
    });
    expect(await rollback(rollbackCommit)).toEqual(rolledBack);
    expect(rsiGit(review, ['status', '--porcelain'])).toBe('');
    expect(() => readRsiLifecycle(run, comparison.proposalDigest, 'e'.repeat(64))).toThrow(
      'does not match the proposal and comparison receipts'
    );
  });

  test('requires an improved comparison, an explicit candidate digest, and the pinned checkout', async () => {
    const { digest, ...comparisonBody } = comparison;
    expect(digest).toEqual(expect.any(String));
    rmSync(join(run, 'comparison.json'));
    await expect(apply()).rejects.toThrow('awaiting_review');
    writeRsiState(join(run, 'comparison.json'), {
      ...comparisonBody,
      phase: 'evaluated',
      verdict: 'unchanged',
    });
    await expect(apply()).rejects.toThrow('awaiting_review');
    writeRsiState(join(run, 'comparison.json'), { ...comparisonBody, verdict: 'regressed' });
    await expect(apply()).rejects.toThrow('awaiting_review');
    writeRsiState(join(run, 'comparison.json'), {
      ...comparisonBody,
      candidateDigest: 'e'.repeat(64),
    });
    await expect(apply()).rejects.toThrow('awaiting_review');
    writeRsiState(join(run, 'comparison.json'), comparisonBody);
    await expect(apply(root)).rejects.toThrow('separate linked Git worktree');
    await expect(apply(review, 'e'.repeat(64))).rejects.toThrow('Explicit candidate digest');
    await expect(accept(base)).rejects.toThrow('Apply the candidate to a review worktree first');
    await expect(rollback()).rejects.toThrow('Accept the candidate');

    const unrelated = join(dir, 'unrelated');
    rsiGit(root, ['clone', '-q', root, unrelated]);
    await expect(apply(unrelated)).rejects.toThrow('separate linked Git worktree');

    write(review, 'notes.md', 'Diverged\n');
    commit(review, 'Advance checkout', 'notes.md');
    await expect(apply()).rejects.toThrow('HEAD must match the proposal base');
    expect(state()).toBeUndefined();
  });

  test('preserves staged changes, unstaged edits, duplicate Skills and symlinked paths', async () => {
    write(review, target, 'Staged change');
    rsiGit(review, ['add', '--', target]);
    await expect(apply()).rejects.toThrow('Unstage the target Skill');
    expect(rsiGit(review, ['show', `:${target}`])).toBe('Staged change');
    rsiGit(review, ['restore', '--source=HEAD', '--staged', '--worktree', '--', target]);
    write(review, target, 'Unstaged change');
    await expect(apply()).rejects.toThrow('local changes');
    expect(readFileSync(join(review, target), 'utf8')).toBe('Unstaged change');
    write(review, target, skill);
    write(review, other, skill);
    await expect(apply()).rejects.toThrow('another project copy');
    rmSync(join(review, '.orion-code'), { recursive: true });
    const file = join(review, target);
    rmSync(dirname(file), { recursive: true });
    symlinkSync(dirname(join(root, target)), dirname(file));
    await expect(apply()).rejects.toThrow('Non-directory Skill parent');
    expect(readFileSync(join(root, target), 'utf8')).toBe(skill);
    expect(state()).toBeUndefined();
  });

  test('rejects an adoption commit that mixes unrelated edits, changes mode, or is no longer at HEAD', async () => {
    await apply();
    const original = readFileSync(join(review, target), 'utf8');
    const anotherReview = join(dir, 'another-review');
    rsiGit(root, ['worktree', 'add', '--detach', anotherReview, base]);
    await expect(apply(anotherReview)).rejects.toThrow('bound to a different review worktree');

    write(review, 'notes.md', 'Unrelated changes\n');
    const bundled = commit(review, 'Commit with unrelated file', target, 'notes.md');
    await expect(accept(bundled)).rejects.toThrow('only the exact RSI Skill');
    rsiGit(review, ['reset', '--hard', base]);
    write(review, target, original);
    chmodSync(join(review, target), 0o755);
    rsiGit(review, ['add', '--chmod=+x', '--', target]);
    const executable = commit(review, 'Changed mode');
    await expect(accept(executable)).rejects.toThrow('only the exact RSI Skill');
    rsiGit(review, ['reset', '--hard', base]);

    write(review, target, original);
    const exact = commit(review, 'Exact Skill file', target);
    write(review, 'notes.md', 'Later work\n');
    commit(review, 'Later work after approval hash', 'notes.md');
    await expect(accept(exact)).rejects.toThrow('review commit must be at HEAD');
    expect(state()?.phase).toBe('applied_to_review');
  });

  test('resumes an interrupted apply or rollback without overwriting a concurrent edit', async () => {
    const applied = await apply();
    seedState(applied, { phase: 'applying' });
    write(review, target, 'Retain a concurrent manual edit');
    await expect(apply()).rejects.toThrow('target Skill changed');
    expect(readFileSync(join(review, target), 'utf8')).toBe('Retain a concurrent manual edit');
    const { after } = await resolveRsiCandidate(root, candidate);
    write(review, target, after);
    expect((await apply()).phase).toBe('applied_to_review');

    const approved = commit(review, 'Approve Skill', target);
    const accepted = await accept(approved);
    seedState(accepted, { phase: 'rolling_back', rollback: { parent: approved } });
    write(review, target, skill);
    expect((await rollback()).phase).toBe('rollback_pending_commit');
    expect(readFileSync(join(review, target), 'utf8')).toBe(skill);
  });

  test('creates and deletes a newly proposed Skill in separate review commits', async () => {
    run = join(dir, 'new-skill-run');
    const first = { ...turn, skill: undefined };
    await prepare([first, { ...first, turnId: 'second', turnCommitDigest: 'a'.repeat(63) + '1' }]);
    expect(candidate.decision).toBe('new_project_skill');
    expect(existsSync(join(review, candidate.path))).toBe(false);
    await adopt();
    expect(readFileSync(join(review, candidate.path), 'utf8')).toContain(candidate.skill);
    expect(existsSync(join(root, candidate.path))).toBe(false);
    expect((await rollback()).phase).toBe('rollback_pending_commit');
    expect(existsSync(join(review, candidate.path))).toBe(false);
    expect((await rollback(commit(review, 'Remove adopted Skill', candidate.path))).phase).toBe(
      'rolled_back'
    );
  });

  test('records only fresh verified observations from a descendant revision and deduplicates turns', async () => {
    const { hash, receipt } = await adopt();
    const runtime = join(dir, 'runtime');
    rsiGit(root, ['worktree', 'add', '--detach', runtime, hash]);
    await expect(observe(runtime, base)).rejects.toThrow('current HEAD');
    await expect(observe(root, base)).rejects.toThrow('does not descend');
    const load = jest
      .spyOn(trajectory, 'collectRsiEvidence')
      .mockReturnValueOnce([turn])
      .mockReturnValueOnce([observeProof(receipt.accepted!.at - 1)]);
    await expect(observe(runtime, hash)).rejects.toThrow('verified use');
    await expect(observe(runtime, hash)).rejects.toThrow('verified use');

    const proof = observeProof(receipt.accepted!.at + 1, {
      toolReceipts: [{ name: 'read_file', success: true, digest: '9'.repeat(64) }],
    });
    load.mockReturnValue([proof]);
    const observed = await observe(runtime, hash);
    expect(load).toHaveBeenLastCalledWith(
      expect.objectContaining({ repository: runtime, baseCommit: hash }),
      expect.objectContaining({ name: candidate.skill, descriptor: expect.any(Object) })
    );
    expect(observed).toMatchObject({
      phase: 'observed',
      observations: [{ workspace: runtime, commit: hash, turns: [proof] }],
    });
    expect(summarizeRsiObservations(observed, 'missing_tool')).toBeUndefined();
    expect(summarizeRsiObservations(observed, turn.category)).toEqual({
      turns: 1,
      recurrences: 1,
      toolCalls: 1,
      elapsedMs: 40,
    });
    expect(await observe(runtime, hash)).toEqual(observed);

    write(runtime, target, 'A different Skill revision after adoption');
    const changed = commit(runtime, 'Diverge from reviewed Skill', target);
    await expect(observe(runtime, changed)).rejects.toThrow('expected Skill revision');
  });

  test('binds the rollback observation and rejects later replacements for that receipt', async () => {
    await adopt();
    await rollback();
    const rollbackCommit = commit(review, 'Restore prior Skill', target);
    const rolledBack = await rollback(rollbackCommit);
    const proof = observeProof(rolledBack.rollback!.at! + 1, { result: 'accepted' });
    const evidence = jest.spyOn(trajectory, 'collectRsiEvidence').mockReturnValue([proof]);
    const verified = await observe(review, rollbackCommit);
    expect(verified).toMatchObject({
      phase: 'rollback_verified',
      rollbackObservation: { commit: rollbackCommit, turns: [proof] },
    });
    expect(await observe(review, rollbackCommit)).toEqual(verified);
    evidence.mockReturnValue([{ ...proof, turnCommitDigest: '0'.repeat(64) }]);
    await expect(observe(review, rollbackCommit)).rejects.toThrow('different verified observation');
    expect(state()).toEqual(verified);
  });
});
