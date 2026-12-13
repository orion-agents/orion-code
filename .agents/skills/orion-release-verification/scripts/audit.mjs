import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

const git = (...args) =>
  execFileSync('git', ['--no-replace-objects', ...args], { encoding: 'utf8' });
const sha256 = /^[0-9a-f]{64}$/u;
const gitSha = /^[0-9a-f]{40}$/u;
const repoPath = value =>
  typeof value === 'string' &&
  value.length > 0 &&
  !value.startsWith('/') &&
  !value.split('/').some(part => part === '..' || part === '.');
const text = value => typeof value === 'string' && value.trim().length > 0;

function requireThat(condition, message) {
  if (!condition) throw new Error(message);
}

async function digest(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function audit(contractPath, revision, evidencePath, reviewedPlan) {
  requireThat(
    repoPath(contractPath) && revision && evidencePath && gitSha.test(reviewedPlan),
    'usage: node audit.mjs <contract-path> <candidate-commit> <evidence.json> <reviewed-plan-sha>'
  );
  const candidate = git('rev-parse', '--verify', '--end-of-options', revision + '^{commit}').trim();
  git('merge-base', '--is-ancestor', reviewedPlan, candidate);
  const contract = JSON.parse(git('show', reviewedPlan + ':' + contractPath));
  requireThat(
    contract.schemaVersion === 2 &&
      gitSha.test(contract.base) &&
      repoPath(contract.plan) &&
      repoPath(contract.projectGoal) &&
      Array.isArray(contract.requirements) &&
      contract.requirements.length > 0,
    'Invalid contract'
  );
  git('merge-base', '--is-ancestor', contract.base, reviewedPlan);
  const reviewedBlobs = {};
  for (const path of [contractPath, contract.plan, contract.projectGoal]) {
    const reviewed = git('rev-parse', '--verify', reviewedPlan + ':' + path).trim();
    const proposed = git('rev-parse', '--verify', candidate + ':' + path).trim();
    requireThat(reviewed === proposed, path + ' differs from reviewed Plan');
    reviewedBlobs[path] = reviewed;
  }
  const planText = git('show', reviewedPlan + ':' + contract.plan);
  const goalText = git('show', reviewedPlan + ':' + contract.projectGoal);

  const requirements = new Set();
  const ownerOf = new Map();
  for (const requirement of contract.requirements) {
    const { id, goal, goalRefs, paths, checks } = requirement;
    requireThat(
      text(id) &&
        !requirements.has(id) &&
        text(goal) &&
        Array.isArray(goalRefs) &&
        goalRefs.length > 0 &&
        goalRefs.every(text) &&
        Array.isArray(paths) &&
        paths.length > 0 &&
        paths.every(repoPath) &&
        Array.isArray(checks) &&
        checks.length > 0,
      'Invalid or duplicate requirement: ' + id
    );
    requireThat(planText.includes(id), id + ' is absent from reviewed Plan');
    requireThat(
      goalRefs.every(ref => goalText.includes(ref)),
      id + ' refers to text absent from project Goal'
    );
    requirements.add(id);
    for (const check of checks) {
      requireThat(text(check) && !ownerOf.has(check), 'Invalid or duplicate check: ' + check);
      ownerOf.set(check, id);
    }
  }

  const paths = git('diff', '--no-renames', '--name-only', '-z', contract.base, candidate)
    .split('\0')
    .filter(Boolean);
  const scope = paths.map(path => ({
    path,
    requirements: contract.requirements
      .filter(requirement =>
        requirement.paths.some(rule => (rule.endsWith('/') ? path.startsWith(rule) : path === rule))
      )
      .map(requirement => requirement.id),
  }));

  const evidence = JSON.parse(await readFile(evidencePath, 'utf8'));
  requireThat(
    evidence.candidate === candidate && Array.isArray(evidence.checks),
    'Evidence must identify the exact candidate and contain checks'
  );
  requireThat(
    evidence.reviewedPlan === reviewedPlan,
    'Evidence must identify the exact reviewed Plan'
  );
  const results = new Map();
  const evidenceDir = dirname(resolve(evidencePath));
  for (const { id, status, detail, artifacts } of evidence.checks) {
    requireThat(
      ownerOf.has(id) &&
        !results.has(id) &&
        ['PASS', 'FAIL', 'NOT_RUN'].includes(status) &&
        text(detail),
      'Invalid or duplicate result: ' + id
    );
    requireThat(
      (status === 'NOT_RUN' && artifacts === undefined) ||
        (Array.isArray(artifacts) && (status === 'NOT_RUN' || artifacts.length > 0)),
      'Evidence required: ' + id
    );
    for (const artifact of artifacts ?? []) {
      requireThat(text(artifact.path) && sha256.test(artifact.sha256), 'Invalid artifact: ' + id);
      requireThat(
        (await digest(resolve(evidenceDir, artifact.path))) === artifact.sha256,
        'Artifact digest mismatch: ' + id
      );
    }
    results.set(id, { status, detail });
  }

  const checks = [...ownerOf].map(([id, requirement]) => ({
    id,
    requirement,
    ...(results.get(id) ?? { status: 'NOT_RUN', detail: 'No result recorded' }),
  }));
  const outOfScope = scope
    .filter(entry => entry.requirements.length === 0)
    .map(entry => entry.path);
  const failed = outOfScope.length > 0 || checks.some(check => check.status === 'FAIL');
  const incomplete = checks.some(check => check.status === 'NOT_RUN');
  const status = failed ? 'FAIL' : incomplete ? 'INCOMPLETE' : 'PASS';
  process.stdout.write(
    JSON.stringify(
      {
        candidate,
        base: contract.base,
        reviewedPlan,
        reviewedBlobs,
        requirements: contract.requirements.map(({ id, goal, goalRefs }) => ({
          id,
          goal,
          goalRefs,
        })),
        scope,
        outOfScope,
        checks,
        status,
      },
      null,
      2
    ) + '\n'
  );
  return failed ? 1 : incomplete ? 2 : 0;
}

try {
  process.exitCode = await audit(...process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
