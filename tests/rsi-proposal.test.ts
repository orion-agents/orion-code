import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { proposeRsiSkill, resolveRsiBase } from '../src/runtime/rsi/proposal';
import { parseRsiSelection } from '../src/runtime/rsi/trajectory';
import { buildRsiReceipt, readRsiReceipt, writeRsiReceipt } from '../src/runtime/rsi/receipt';
import type { RsiTurnEvidenceV1 } from '../src/runtime/rsi/contracts';

const evidence: RsiTurnEvidenceV1 = {
  sessionId: 'session-one',
  threadId: 'thread-one',
  turnId: 'turn-one',
  category: 'cross_module_callers',
  result: 'corrected',
  skill: 'caller-check',
  turnCommitDigest: 'a'.repeat(64),
  terminal: 'completed',
  toolReceipts: [],
  loadedSkillDigests: [],
};

const SKILL = [
  '---',
  'name: caller-check',
  'description: Check a change before review.',
  'capabilities: [read_file]',
  '---',
  '',
  'Check the modified module.',
  '',
].join('\n');

describe('RSI skill proposals', () => {
  let dir: string;
  let project: string;
  let base: string;
  let skillPath: string;

  function git(...args: readonly string[]): string {
    return execFileSync('git', [...args], {
      cwd: project,
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
    }).trim();
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'orion-rsi-proposal-test-'));
    project = join(dir, 'project');
    mkdirSync(project);
    git('init', '-q');
    git('config', 'user.name', 'Orion fixture');
    git('config', 'user.email', 'orion-fixture@example.invalid');
    const skillDir = join(project, '.agents', 'skills', 'caller-check');
    mkdirSync(skillDir, { recursive: true });
    skillPath = join(skillDir, 'SKILL.md');
    writeFileSync(skillPath, SKILL);
    git('add', '--', '.agents/skills/caller-check/SKILL.md');
    git('-c', 'commit.gpgsign=false', 'commit', '-qm', 'Fixture baseline');
    base = git('rev-parse', 'HEAD');
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test('makes a Git-applicable patch using a real production Skill definition', async () => {
    const root = resolveRsiBase({
      version: 1,
      repository: project,
      baseCommit: base,
      turns: [evidence],
    });
    const proposal = await proposeRsiSkill(root, base, [evidence]);
    expect(proposal.decision).toBe('edit_skill');
    if (proposal.decision !== 'edit_skill') throw new Error('Expected a Skill patch.');
    const out = join(dir, 'run');
    const receipt = buildRsiReceipt('b'.repeat(64), [evidence], proposal);
    writeRsiReceipt(out, receipt);
    writeRsiReceipt(out, receipt);
    expect(readRsiReceipt(out)).toEqual(receipt);
    expect(receipt.phase).toBe('awaiting_evaluation');
    expect(receipt.evaluation).toBe('not_run');
    expect(proposal.patch).toContain('When a public interface changes');
    expect(proposal.patch).not.toMatch(/^[+-]capabilities:/mu);
    expect(readFileSync(skillPath, 'utf8')).toBe(SKILL);
    git('apply', '--check', join(out, 'proposal.patch'));

    writeFileSync(join(out, 'proposal.patch'), 'different patch');
    expect(() => readRsiReceipt(out)).toThrow('differs from its receipt');
    expect(() => writeRsiReceipt(out, receipt)).toThrow('already contains a different proposal');
  });

  test('validates the evidence selection and counts a selected turn only once', () => {
    const selected = {
      sessionId: '318b6b44-095f-4aa1-a220-a20c1db7c09d',
      turnId: '41e04cac-9139-472d-8b92-1d751f471e0a',
      category: 'cross_module_callers',
      result: 'corrected',
      skill: 'caller-check',
    };
    const input = { version: 1, repository: project, baseCommit: base, turns: [selected] };
    expect(parseRsiSelection(input)).toEqual(input);
    expect(() => parseRsiSelection({ ...input, turns: [selected, selected] })).toThrow(
      'more than once'
    );
    expect(() =>
      parseRsiSelection({ ...input, turns: [{ ...selected, skill: '../../elsewhere' }] })
    ).toThrow('Invalid selected turn');
    expect(() => parseRsiSelection({ ...input, repository: '.' })).toThrow('Invalid RSI selection');
  });

  test('uses the selected commit and leaves local edits intact', async () => {
    const dirty = SKILL + 'Keep this local draft.\n';
    writeFileSync(skillPath, dirty);
    const proposal = await proposeRsiSkill(project, base, [evidence]);
    expect(proposal).toMatchObject({ decision: 'edit_skill' });
    expect(JSON.stringify(proposal)).not.toContain('Keep this local draft');
    expect(readFileSync(skillPath, 'utf8')).toBe(dirty);
  });

  test('generates a new project Skill only after repetition and reports a tool gap separately', async () => {
    const unnamed = { ...evidence, skill: undefined };
    expect(await proposeRsiSkill(project, base, [unnamed])).toMatchObject({
      decision: 'skip',
      reason: 'unrepeated_problem',
    });
    const newProposal = await proposeRsiSkill(project, base, [
      unnamed,
      { ...unnamed, turnId: 'turn-two', turnCommitDigest: 'c'.repeat(64) },
    ]);
    expect(newProposal).toMatchObject({ decision: 'new_project_skill', baseContentDigest: null });
    const tool = await proposeRsiSkill(project, base, [{ ...evidence, category: 'missing_tool' }]);
    expect(tool).toMatchObject({ decision: 'tool_proposal', category: 'missing_tool' });
    expect(tool).not.toHaveProperty('patch');
  });
});
