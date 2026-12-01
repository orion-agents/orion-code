import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { devNull, tmpdir } from 'os';
import { join } from 'path';
import { digestRuntimeValue } from '../protocol/canonical';
import { createFilesystemSkillProviderV1 } from '../skills/filesystem-skill-provider';
import {
  DEFAULT_RSI_POLICY,
  RSI_CATEGORIES,
  RSI_POLICY_PATH,
  type RsiCategory,
  type RsiDiagnosticCode,
  type RsiPolicyV1,
  type RsiSelectionV1,
  type RsiTurnEvidenceV1,
} from './contracts';
import { RSI_DIAGNOSES } from './diagnosis';

const SKILL_ROOTS = ['.agents/skills', '.orion-code/skills'] as const;
const MAX_BLOB_BYTES = 64 * 1024;
const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/u;

const CATEGORY_RULES = {
  cross_module_callers:
    'When a public interface changes, find its direct callers and relevant tests. Update the affected call sites and verify the shared contract.',
  local_edit_cost:
    'For a private implementation change, inspect the edited module and its local tests. Widen the search only when a public interface or cross-module dependency changes.',
  missing_verification:
    'Before reporting completion, run the narrowest project check that verifies the changed behavior. Report the check result and any verification still pending.',
} as const;

export type RsiProposalV1 = {
  readonly version: 1;
  readonly baseCommit: string;
  readonly policyDigest: string;
  readonly evidenceDigests: readonly string[];
} & (
  | {
      readonly decision: 'skip';
      readonly reason:
        | 'no_corrections'
        | 'unrepeated_problem'
        | 'rule_already_present'
        | 'runtime_review_required';
    }
  | {
      readonly decision: 'harness_proposal';
      readonly diagnosis: RsiDiagnosticCode;
      readonly verification: string;
    }
  | {
      readonly decision: 'tool_proposal';
      readonly category: 'missing_tool';
      readonly verification: string;
    }
  | {
      readonly decision: 'edit_skill' | 'new_project_skill';
      readonly category: Exclude<RsiCategory, 'missing_tool'>;
      readonly skill: string;
      readonly path: string;
      readonly baseContentDigest: string | null;
      readonly candidateContentDigest: string;
      readonly patch: string;
    }
);

function gitEnvironment(): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: devNull,
    GIT_OPTIONAL_LOCKS: '0',
  };
}

export function rsiGit(cwd: string, args: readonly string[]): string {
  return execFileSync('git', ['--no-replace-objects', ...args], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 512 * 1024,
    timeout: 5_000,
    env: gitEnvironment(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

export function resolveRsiBase(
  selection: Pick<RsiSelectionV1, 'repository' | 'baseCommit'>
): string {
  const repository = realpathSync(selection.repository);
  const root = realpathSync(rsiGit(repository, ['rev-parse', '--show-toplevel']).trim());
  if (root !== repository) throw new Error('Selection repository must be the Git workspace root.');
  if (!/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u.test(selection.baseCommit)) {
    throw new Error('Selection baseCommit must be a full Git commit ID.');
  }
  const base = rsiGit(root, ['rev-parse', '--verify', `${selection.baseCommit}^{commit}`]).trim();
  if (base !== selection.baseCommit) throw new Error('Selection baseCommit must name a commit.');
  return root;
}

function assertBaseDirectories(repository: string, base: string, path: string): void {
  const directories = path.split('/').slice(0, -1);
  for (let depth = 1; depth <= directories.length; depth++) {
    const parent = directories.slice(0, depth).join('/');
    const entry = rsiGit(repository, ['ls-tree', '-z', base, '--', parent]);
    if (!entry) return;
    if (!entry.startsWith('040000 tree '))
      throw new Error(`Expected a Git directory at ${parent}.`);
  }
}

export function readRsiGitFile(repository: string, base: string, path: string): string | undefined {
  assertBaseDirectories(repository, base, path);
  const entry = rsiGit(repository, ['ls-tree', '-z', base, '--', path]);
  if (!entry) return undefined;
  const match = /^100(?:644|755) blob ([a-f0-9]{40,64})\t([^\0]+)\0$/u.exec(entry);
  if (!match || match[2] !== path) throw new Error(`Expected a regular Git blob at ${path}.`);
  const blob = match[1];
  if (Number(rsiGit(repository, ['cat-file', '-s', blob])) > MAX_BLOB_BYTES) {
    throw new Error(`The Git blob at ${path} exceeds the RSI size limit.`);
  }
  return rsiGit(repository, ['cat-file', 'blob', blob]);
}

function readPolicy(repository: string, base: string): RsiPolicyV1 {
  const contents = readRsiGitFile(repository, base, RSI_POLICY_PATH);
  if (contents === undefined) return DEFAULT_RSI_POLICY;
  const policy = JSON.parse(contents) as Partial<RsiPolicyV1> | null;
  if (
    !policy ||
    Object.keys(policy).some(
      key => !['version', 'callerScope', 'priority', 'minimumRepeat'].includes(key)
    ) ||
    policy.version !== 1 ||
    (policy.callerScope !== 'public-interface' && policy.callerScope !== 'all-edits') ||
    !Number.isSafeInteger(policy.minimumRepeat) ||
    policy.minimumRepeat! < 2 ||
    policy.minimumRepeat! > 5 ||
    !Array.isArray(policy.priority) ||
    policy.priority.length !== RSI_CATEGORIES.length ||
    !RSI_CATEGORIES.every(category => policy.priority!.includes(category))
  ) {
    throw new Error('Invalid versioned RSI policy.');
  }
  return policy as RsiPolicyV1;
}

async function validateSkill(root: string, name: string) {
  const provider = createFilesystemSkillProviderV1({
    roots: [{ path: root, sourceScope: 'project' }],
    watch: false,
    maxDefinitionBytes: MAX_BLOB_BYTES,
  });
  const signal = new AbortController().signal;
  const observation = await provider.list(
    { id: 'rsi-fixture', sourceScopeOrder: ['project'] },
    signal
  );
  const selected = observation.descriptors.find(descriptor => descriptor.name === name);
  if (
    !observation.complete ||
    observation.descriptors.length !== 1 ||
    !selected ||
    !selected.modelInvocable
  ) {
    throw new Error(`Production Skill provider could not select ${name}.`);
  }
  const definition = await provider.get(selected.id, signal);
  if (!definition) throw new Error(`Production Skill provider could not load ${name}.`);
  return {
    name: selected.name,
    capabilities: selected.requestedCapabilities,
    userInvocable: selected.userInvocable,
    modelInvocable: selected.modelInvocable,
  };
}

function newSkill(name: string, rule: string): string {
  return [
    '---',
    `name: ${name}`,
    'description: Apply a verified project coding check when its trigger is present.',
    'capabilities: []',
    'model-invocable: true',
    'user-invocable: true',
    '---',
    '',
    '## Project verification rule',
    '',
    rule,
    '',
  ].join('\n');
}

async function validateAndDiff(
  path: string,
  name: string,
  before: string | undefined,
  after: string
): Promise<string> {
  const work = mkdtempSync(join(tmpdir(), 'orion-rsi-skill-'));
  const write = (arm: string, content: string) => {
    const file = join(work, arm, path);
    mkdirSync(join(file, '..'), { recursive: true, mode: 0o700 });
    writeFileSync(file, content, { mode: 0o600 });
    return join(work, arm, path.split('/').slice(0, -2).join('/'));
  };
  try {
    const candidate = await validateSkill(write('candidate', after), name);
    if (before !== undefined) {
      const baseline = await validateSkill(write('base', before), name);
      if (digestRuntimeValue(baseline) !== digestRuntimeValue(candidate)) {
        throw new Error('The candidate changes the Skill invocation or capabilities.');
      }
    }
    try {
      return rsiGit(work, [
        '--no-pager',
        'diff',
        '--no-index',
        '--no-textconv',
        '--no-ext-diff',
        '--',
        before === undefined ? devNull : `base/${path}`,
        `candidate/${path}`,
      ]);
    } catch (error) {
      const diff = error as { status?: number; stdout?: string };
      if (diff.status !== 1 || !diff.stdout?.startsWith('diff --git ')) throw error;
      return diff.stdout
        .split('\n')
        .map(line =>
          /^(diff --git |--- |\+\+\+ )/u.test(line)
            ? line.replace(/([ab]\/)(?:base|candidate)\//gu, '$1')
            : line
        )
        .join('\n');
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

export type RsiSkillCandidate = Extract<RsiProposalV1, { path: string }>;

function addRule(name: string, rule: string, before: string | undefined): string {
  return before === undefined
    ? newSkill(name, rule)
    : `${before}${before.endsWith('\n') ? '\n' : '\n\n'}## Project verification rule\n\n${rule}\n`;
}

function getRule(category: RsiSkillCandidate['category'], policy: RsiPolicyV1): string {
  return category === 'cross_module_callers' && policy.callerScope === 'all-edits'
    ? 'For each edit, find its callers and relevant tests before making the change. Verify every affected contract.'
    : CATEGORY_RULES[category];
}

/** Resolve the approved bytes from the original Git base and fixed generator. */
export async function resolveRsiCandidate(repository: string, candidate: RsiSkillCandidate) {
  const root = resolveRsiBase({ repository, baseCommit: candidate.baseCommit });
  if (
    !SKILL_NAME.test(candidate.skill) ||
    !SKILL_ROOTS.some(path => candidate.path === `${path}/${candidate.skill}/SKILL.md`) ||
    !Object.prototype.hasOwnProperty.call(CATEGORY_RULES, candidate.category)
  ) {
    throw new Error('Invalid RSI Skill candidate path or category.');
  }
  const policy = readPolicy(root, candidate.baseCommit);
  const before = readRsiGitFile(root, candidate.baseCommit, candidate.path);
  const after = addRule(candidate.skill, getRule(candidate.category, policy), before);
  if (
    digestRuntimeValue(policy) !== candidate.policyDigest ||
    (before === undefined ? null : digestRuntimeValue(before)) !== candidate.baseContentDigest ||
    digestRuntimeValue(after) !== candidate.candidateContentDigest ||
    (before === undefined ? 'new_project_skill' : 'edit_skill') !== candidate.decision ||
    (await validateAndDiff(candidate.path, candidate.skill, before, after)) !== candidate.patch
  ) {
    throw new Error('RSI Skill candidate differs from the verified base and generator.');
  }
  return { before, after };
}

export async function proposeRsiSkill(
  repository: string,
  baseCommit: string,
  evidence: readonly RsiTurnEvidenceV1[]
): Promise<RsiProposalV1> {
  const policy = readPolicy(repository, baseCommit);
  const policyDigest = digestRuntimeValue(policy);
  const corrections = evidence.filter(turn => turn.result !== 'accepted');
  const common = {
    version: 1 as const,
    baseCommit,
    policyDigest,
    evidenceDigests: evidence.map(turn => turn.turnCommitDigest),
  };
  if (corrections.length === 0) return { ...common, decision: 'skip', reason: 'no_corrections' };

  const runtimeGroups = new Map<RsiDiagnosticCode, RsiTurnEvidenceV1[]>();
  const groups = new Map<string, RsiTurnEvidenceV1[]>();
  for (const turn of corrections) {
    if (turn.diagnosis) {
      const { code } = turn.diagnosis;
      const { route } = RSI_DIAGNOSES[code];
      if (route === 'harness') {
        const observed = runtimeGroups.get(code) ?? [];
        runtimeGroups.set(code, [...observed, turn]);
      }
      if (route !== 'needs_feedback') continue;
    }
    const key = `${turn.category}:${turn.skill ?? ''}`;
    const group = groups.get(key) ?? [];
    group.push(turn);
    groups.set(key, group);
  }
  const harness = [...runtimeGroups].sort(
    ([left, a], [right, b]) => b.length - a.length || left.localeCompare(right)
  )[0];
  if (harness && (groups.size === 0 || harness[1].length >= policy.minimumRepeat)) {
    const [diagnosis, observed] = harness;
    return {
      ...common,
      decision: 'harness_proposal',
      diagnosis,
      evidenceDigests: observed.map(turn => turn.turnCommitDigest),
      verification: RSI_DIAGNOSES[diagnosis].verify,
    };
  }
  if (groups.size === 0) return { ...common, decision: 'skip', reason: 'runtime_review_required' };
  const ranked = [...groups.values()].sort(
    (left, right) =>
      right.length - left.length ||
      policy.priority.indexOf(left[0].category) - policy.priority.indexOf(right[0].category) ||
      (left[0].skill ?? '').localeCompare(right[0].skill ?? '')
  );
  let ruleAlreadyPresent = false;
  for (const group of ranked) {
    const { category, skill } = group[0];
    const selected = { ...common, evidenceDigests: group.map(turn => turn.turnCommitDigest) };
    if (category === 'missing_tool') {
      return {
        ...selected,
        decision: 'tool_proposal',
        category,
        verification:
          'Reproduce the missing operation on a minimal fixture and define the result and workspace scope before implementation.',
      };
    }
    const name = skill ?? `orion-rsi-${category.replace(/_/gu, '-')}`;
    if (!SKILL_NAME.test(name)) throw new Error('Selection contains an invalid Skill name.');
    const paths = SKILL_ROOTS.map(root => `${root}/${name}/SKILL.md`);
    const present = paths.flatMap(path => {
      const before = readRsiGitFile(repository, baseCommit, path);
      return before === undefined ? [] : [{ path, before }];
    });
    if (present.length > 1)
      throw new Error(`Project Skill ${name} is ambiguous at the comparison base.`);
    if (skill && present.length === 0)
      throw new Error(`Project Skill ${name} was not found at the comparison base.`);
    if (present.length === 0 && group.length < policy.minimumRepeat) continue;

    const path = present[0]?.path ?? paths[0];
    const before = present[0]?.before;
    const rule = getRule(category, policy);
    if (before?.includes(rule)) {
      ruleAlreadyPresent = true;
      continue;
    }

    const after = addRule(name, rule, before);
    const patch = await validateAndDiff(path, name, before, after);
    return {
      ...selected,
      decision: before === undefined ? 'new_project_skill' : 'edit_skill',
      category,
      path,
      skill: name,
      baseContentDigest: before === undefined ? null : digestRuntimeValue(before),
      candidateContentDigest: digestRuntimeValue(after),
      patch,
    };
  }
  return {
    ...common,
    decision: 'skip',
    reason: ruleAlreadyPresent ? 'rule_already_present' : 'unrepeated_problem',
  };
}
