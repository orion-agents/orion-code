import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./audit.mjs', import.meta.url));

test('checks real commit scope, candidate identity and evidence integrity', async t => {
  const root = await mkdtemp(join(tmpdir(), 'orion-audit-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  await mkdir(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  const write = (name, contents) => writeFile(join(repo, name), contents);
  const evidence = join(root, 'evidence.json');
  const plan = 'plan.md';
  const projectGoal = 'goal.md';
  const contract = 'acceptance.json';
  git('init', '-q');
  git('config', 'user.name', 'Orion test');
  git('config', 'user.email', 'orion-test@example.invalid');
  git('config', 'commit.gpgSign', 'false');
  await write(projectGoal, '# Project Goal\n');
  git('add', '--', projectGoal);
  git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  await write(plan, '# Plan\n');
  await write(
    contract,
    JSON.stringify({
      schemaVersion: 1,
      base,
      plan,
      projectGoal,
      requirements: [
        {
          id: 'TURN-01',
          goal: 'Resume the current task',
          paths: [plan, contract, 'changes/'],
          checks: ['turn.resume'],
        },
      ],
    })
  );
  await mkdir(join(repo, 'changes'));
  await write('changes/in-scope.txt', 'in scope');
  git('add', '--', plan, contract, 'changes');
  git('commit', '-qm', 'candidate');
  const candidate = git('rev-parse', 'HEAD');
  const artifact = join(root, 'pty.txt');
  const output = 'The same turn ID resumed\n';
  await writeFile(artifact, output);
  const pass = {
    id: 'turn.resume',
    status: 'PASS',
    detail: 'PTY verified stable turn identity',
    artifacts: [{ path: 'pty.txt', sha256: createHash('sha256').update(output).digest('hex') }],
  };
  const run = async (sha, checks) => {
    await writeFile(evidence, JSON.stringify({ candidate: sha, checks }));
    return spawnSync(process.execPath, [script, contract, 'HEAD', evidence], {
      cwd: repo,
      encoding: 'utf8',
    });
  };

  const passed = await run(candidate, [pass]);
  assert.equal(passed.status, 0, passed.stderr);
  assert.equal(JSON.parse(passed.stdout).status, 'PASS');
  const missing = await run(candidate, []);
  assert.equal(missing.status, 2);
  assert.equal(JSON.parse(missing.stdout).checks[0].status, 'NOT_RUN');
  assert.equal((await run(candidate, [{ ...pass, status: 'FAIL' }])).status, 1);
  assert.match((await run(base, [pass])).stderr, /exact candidate/u);
  await writeFile(artifact, 'edited evidence');
  assert.match((await run(candidate, [pass])).stderr, /digest mismatch/u);
  await writeFile(artifact, output);
  git('mv', 'changes/in-scope.txt', 'out-of-scope.txt');
  git('commit', '-qm', 'out of scope');
  const outside = await run(git('rev-parse', 'HEAD'), [pass]);
  assert.equal(outside.status, 1);
  assert.deepEqual(JSON.parse(outside.stdout).outOfScope, ['out-of-scope.txt']);
});
