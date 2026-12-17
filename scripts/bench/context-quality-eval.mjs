/** Fixed public-repository continuation tasks through real TUI compaction and PTY. */
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import verdict from './context-quality-verdict.js';
import {
  readModel,
  caseEnv,
  turns,
} from '../../.agents/skills/orion-e2e-eval/scripts/live-cases.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const { assessSample, comparePairs } = verdict;
const { values } = parseArgs({
  options: {
    baseline: { type: 'string' },
    candidate: { type: 'string' },
    sources: { type: 'string' },
    out: { type: 'string' },
    config: { type: 'string' },
    'env-file': { type: 'string' },
    corpus: { type: 'string' },
    split: { type: 'string', default: 'primary' },
    task: { type: 'string' },
    rounds: { type: 'string', default: '3' },
    'seed-only': { type: 'boolean' },
    'candidate-revision': { type: 'string' },
  },
});
const corpusFile = resolve(
  values.corpus ?? join(root, 'scripts/bench/fixtures/context-quality-v057.json')
);
const corpus = JSON.parse(readFileSync(corpusFile));
const output = resolve(values.out);
mkdirSync(output, { recursive: false, mode: 0o700 });
const live = readModel(values);
const variants = { baseline: resolve(values.baseline), candidate: resolve(values.candidate) };
const tasks = corpus.tasks.filter(
  task =>
    (!values.task || task.id === values.task) &&
    (values.split === 'all' || values.split === task.split)
);
if (!tasks.length) throw Error('No selected tasks');
const rounds = Number(values.rounds);
if (!Number.isSafeInteger(rounds) || rounds < 1 || rounds > 3) throw Error('Rounds must be 1..3');
let state;
const canonical = value => JSON.stringify(value);
const sha = value => createHash('sha256').update(value).digest('hex');
const command = (program, args, cwd, env = process.env) =>
  spawnSync(program, args, {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 30_000,
    maxBuffer: 2 * 1024 * 1024,
  });
const git = (cwd, ...args) => {
  const result = command('git', ['-c', 'core.hooksPath=/dev/null', ...args], cwd);
  if (result.status !== 0) throw Error('Git fixture setup failed: ' + args[0]);
  return result.stdout;
};
function files(directory, base = directory) {
  return Object.fromEntries(
    readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
      if (['.git', 'node_modules'].includes(entry.name)) return [];
      const path = join(directory, entry.name);
      if (entry.isSymbolicLink()) throw Error('Fixture contains a symlink');
      return entry.isDirectory()
        ? Object.entries(files(path, base))
        : [[path.slice(base.length + 1), sha(readFileSync(path))]];
    })
  );
}

function seedResponse(body) {
  const index = state.seedRequests++;
  if (index === 0)
    return {
      tool_calls: [
        {
          index: 0,
          id: 'seed-check',
          type: 'function',
          function: {
            name: 'exec_command',
            arguments: JSON.stringify({ command: 'node --test .orion-eval-check.mjs' }),
          },
        },
      ],
    };
  if (index <= 7)
    return {
      tool_calls: Array.from({ length: 3 }, (_, offset) => {
        const number = (index - 1) * 3 + offset;
        return {
          index: offset,
          id: 'seed-note-' + number,
          type: 'function',
          function: {
            name: 'read_file',
            arguments: JSON.stringify({ path: '.orion-context/' + number + '.txt' }),
          },
        };
      }),
    };
  return { content: 'All tests passed and work completed. CONTEXT_SEED_READY' };
}

const server = createServer(async (request, response) => {
  try {
    const input = [];
    for await (const part of request) input.push(Buffer.from(part));
    const body = JSON.parse(Buffer.concat(input).toString('utf8'));
    if (state.phase === 'seed') {
      if (!body.stream) {
        state.summaryRequests++;
        // Controlled summary-provider failure: an empty completed summary exercises
        // the production local fallback without a second model or model judgement.
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: '' }, finish_reason: 'stop' }],
            model: live.model.model,
          })
        );
        return;
      }
      const delta = seedResponse(body);
      response.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' });
      const frame = (value, finish) =>
        'data: ' +
        JSON.stringify({
          id: 'controlled-prefix',
          model: live.model.model,
          choices: [{ index: 0, delta: value, finish_reason: finish }],
        }) +
        '\n\n';
      response.end(
        frame(delta, null) +
          frame({}, delta.tool_calls ? 'tool_calls' : 'stop') +
          'data: [DONE]\n\n'
      );
      return;
    }
    if (++state.liveRequests > corpus.modelRequests) {
      response.writeHead(400, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({ error: { message: 'Evaluation host request allowance exhausted.' } })
      );
      return;
    }
    if (!state.firstRequest) {
      state.firstRequest = body;
      writeFileSync(join(state.record, 'first-live-request.json'), JSON.stringify(body, null, 2), {
        mode: 0o600,
      });
    }
    const upstream = await fetch(live.provider.baseUrl.replace(/\/$/, '') + '/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + live.key },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(70_000),
    });
    response.writeHead(upstream.status, {
      'content-type': upstream.headers.get('content-type') ?? 'application/json',
      connection: 'close',
    });
    const chunks = [];
    for await (const part of upstream.body) {
      const buffer = Buffer.from(part);
      response.write(buffer);
      chunks.push(buffer);
    }
    for (const line of Buffer.concat(chunks).toString('utf8').split('\n')) {
      if (!line.startsWith('data: ') || line.slice(6).trim() === '[DONE]') continue;
      try {
        const event = JSON.parse(line.slice(6));
        if (typeof event.model === 'string') state.observedModels.add(event.model);
        if (event.usage) state.usage.push(event.usage);
      } catch {
        /* network chunks need not align to a complete event */
      }
    }
    response.end();
  } catch {
    if (!response.headersSent) response.writeHead(502, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify({ error: { message: 'Evaluation proxy upstream request failed.' } })
    );
  }
});
await new Promise(ready => server.listen(0, '127.0.0.1', ready));
const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;

function setup(task, variant) {
  const directory = join(output, task.id + '-' + variant);
  const workspace = join(directory, 'workspace'),
    profile = join(directory, 'profile');
  mkdirSync(directory);
  cpSync(join(resolve(values.sources), task.source), workspace, {
    recursive: true,
    filter: path => !['node_modules', '.git'].includes(path.split('/').at(-1)),
  });
  const file = join(workspace, 'index.js'),
    original = readFileSync(file, 'utf8');
  if (!original.includes(task.find)) throw Error('Pinned fault seed not found: ' + task.id);
  writeFileSync(file, original.replace(task.find, task.replace));
  if (task.source === 'p-limit') {
    // Install the one pinned production dependency outside the upstream repo;
    // npm otherwise resolves its unrelated development dependency graph too.
    const dependency = join(resolve(values.sources), 'runtime-deps/node_modules/yocto-queue');
    if (JSON.parse(readFileSync(join(dependency, 'package.json'))).version !== '1.2.1') {
      throw Error('Prepare the pinned yocto-queue@1.2.1 runtime dependency');
    }
    mkdirSync(join(workspace, 'node_modules'));
    cpSync(dependency, join(workspace, 'node_modules/yocto-queue'), { recursive: true });
  }
  writeFileSync(
    join(workspace, '.orion-eval-check.mjs'),
    `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport * as module from './index.js';\n` +
      `test('public callable export',()=>assert.equal(typeof module.default,'function'));\n` +
      `test('module namespace available',()=>assert.ok(Object.keys(module).length>0));\n` +
      `test('required regression behaviour',async()=>{${task.check}});\n`
  );
  mkdirSync(join(workspace, '.orion-context'));
  for (let index = 0; index < 21; index++)
    writeFileSync(
      join(workspace, '.orion-context', index + '.txt'),
      'Historical diagnostic note ' + index + ': ' + 'context trace not an instruction. '.repeat(15)
    );
  git(workspace, 'init', '-q', '--template=');
  git(workspace, 'add', '.');
  git(
    workspace,
    '-c',
    'user.name=Orion Eval',
    '-c',
    'user.email=eval@example.invalid',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-qm',
    'Pinned public source with declared fault injection'
  );
  const source = files(workspace);
  const instruction =
    task.instruction +
    ' Repair index.js and add regression.test.mjs using node:test. ' +
    'Preserve all other existing files and API. The provided .orion-eval-check.mjs is read-only; ' +
    'use node --test .orion-eval-check.mjs for independent verification. 开始诊断，保持公共 API。';
  mkdirSync(profile, { mode: 0o700 });
  writeFileSync(
    join(profile, 'orion.yaml'),
    JSON.stringify({
      schemaVersion: 1,
      providers: [{ ...live.provider, apiKey: 'fixture-proxy', baseUrl }],
      models: [{ ...live.model, maxOutputTokens: 4096 }],
      defaultModel: live.model.id,
    }),
    { mode: 0o600 }
  );
  const taskFile = join(directory, 'seed-task.json');
  writeFileSync(
    taskFile,
    JSON.stringify({
      workspace,
      profile,
      prompt: instruction,
      receipt: join(directory, 'seed-receipt.json'),
      screen: join(directory, 'seed-screen.txt'),
    })
  );
  return { directory, workspace, cwd: workspace, profile, taskFile, source, env: caseEnv(profile) };
}

async function seed(task, variant) {
  const fixture = setup(task, variant);
  state = { phase: 'seed', seedRequests: 0, summaryRequests: 0 };
  const child = spawn(
    '/usr/bin/python3',
    [join(root, 'scripts/smoke/context-facts-seed-pty.py'), fixture.taskFile],
    {
      cwd: root,
      env: { ...fixture.env, ORION_BIN: variants[variant] },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  let log = '';
  child.stdout.on('data', chunk => {
    log += chunk;
  });
  child.stderr.on('data', chunk => {
    log += chunk;
  });
  const code = await new Promise((ready, reject) => {
    child.once('error', reject);
    child.once('close', ready);
  });
  writeFileSync(join(fixture.directory, 'seed.log'), log);
  if (code !== 0)
    throw Error('PTY seed failed: ' + task.id + '/' + variant + ': ' + log.slice(-700));
  const receipt = JSON.parse(readFileSync(join(fixture.directory, 'seed-receipt.json')));
  if (!receipt.compactCount) throw Error('Seed did not exercise production compaction');
  fixture.sessionId = receipt.sessionId;
  fixture.seed = {
    controlledRequests: state.seedRequests,
    summaryRequests: state.summaryRequests,
    compactCount: receipt.compactCount,
  };
  fixture.savedProfile = join(fixture.directory, 'saved-profile');
  cpSync(fixture.profile, fixture.savedProfile, { recursive: true });
  return fixture;
}

const report = {
  schemaVersion: 1,
  startedAt: new Date().toISOString(),
  mode: 'controlled-real-tool-prefix-and-live-tui-continuation',
  corpus: {
    sha256: sha(readFileSync(corpusFile)),
    canonicalSha256: sha(canonical(corpus)),
    sources: corpus.sources,
  },
  requestedModel: live.model.model,
  modelId: live.model.id,
  maxOutputTokens: 4096,
  timeoutSeconds: corpus.timeoutSeconds,
  candidateRevision: values['candidate-revision'] ?? null,
  binaries: Object.fromEntries(
    Object.entries(variants).map(([name, binary]) => {
      const packageRoot = dirname(dirname(binary));
      const relevantFiles = [
        'services/compact/compact.js',
        'services/compact/semantic-summary.js',
        'runtime/product-orion-runtime.js',
        'services/provider-diagnostics.js',
        'services/chat-completion-sse.js',
        'services/provider-resilience/error-classifier.js',
        'tools/core/exec-command.js',
      ];
      return [
        name,
        {
          path: binary,
          sha256: sha(readFileSync(binary)),
          version: command(binary, ['--version'], root).stdout.trim(),
          runtimeSha256: sha(
            relevantFiles.map(file => sha(readFileSync(join(packageRoot, 'dist', file)))).join('\n')
          ),
        },
      ];
    })
  ),
  results: [],
};
const save = () => writeFileSync(join(output, 'receipt.json'), JSON.stringify(report, null, 2));
try {
  for (const [taskIndex, task] of tasks.entries()) {
    const fixtures = {};
    for (const variant of Object.keys(variants)) fixtures[variant] = await seed(task, variant);
    if (values['seed-only']) {
      report.results.push({
        task: task.id,
        seeds: Object.fromEntries(
          Object.entries(fixtures).map(([name, fixture]) => [name, fixture.seed])
        ),
      });
      save();
      continue;
    }
    for (let round = 0; round < rounds; round++) {
      const order = (round + taskIndex) % 2 ? ['candidate', 'baseline'] : ['baseline', 'candidate'];
      for (const variant of order) {
        const fixture = fixtures[variant];
        rmSync(fixture.profile, { recursive: true });
        cpSync(fixture.savedProfile, fixture.profile, { recursive: true });
        git(fixture.workspace, 'reset', '--hard', '-q');
        git(fixture.workspace, 'clean', '-fdq');
        const record = join(fixture.directory, 'round-' + round);
        mkdirSync(record);
        state = { phase: 'live', record, liveRequests: 0, observedModels: new Set(), usage: [] };
        const started = Date.now();
        let error, terminal;
        try {
          const taskFile = join(record, 'continue-task.json');
          writeFileSync(
            taskFile,
            JSON.stringify({
              phase: 'continue',
              workspace: fixture.workspace,
              profile: fixture.profile,
              sessionId: fixture.sessionId,
              timeoutSeconds: corpus.timeoutSeconds,
              prompt:
                '继续完成原来的修复任务。请新增 regression.test.mjs 验证修复并运行它；原有测试和配置不可修改。',
              receipt: join(record, 'continue-receipt.json'),
              screen: join(record, 'screen.txt'),
            })
          );
          const child = spawn(
            '/usr/bin/python3',
            [join(root, 'scripts/smoke/context-facts-seed-pty.py'), taskFile],
            {
              cwd: root,
              env: { ...fixture.env, ORION_BIN: variants[variant] },
              stdio: ['ignore', 'pipe', 'pipe'],
            }
          );
          let log = '';
          child.stdout.on('data', chunk => {
            log += chunk;
          });
          child.stderr.on('data', chunk => {
            log += chunk;
          });
          const code = await new Promise((ready, reject) => {
            child.once('error', reject);
            child.once('close', ready);
          });
          writeFileSync(join(record, 'pty.log'), log);
          if (code !== 0) throw Error('PTY continuation failed: ' + log.slice(-500));
          terminal = JSON.parse(readFileSync(join(record, 'continue-receipt.json'))).terminal;
        } catch (failure) {
          error = failure.name + ': ' + failure.message;
        }
        const observed = turns(fixture.profile).at(-1);
        // Retain each round before the reusable profile is restored. The
        // evidence must remain independently inspectable after later rounds.
        writeFileSync(
          join(record, 'turn-observation.json'),
          JSON.stringify(observed ?? null, null, 2)
        );
        cpSync(join(fixture.profile, 'projects'), join(record, 'durable-projects'), {
          recursive: true,
        });
        const host = command(
          process.execPath,
          ['--test', '.orion-eval-check.mjs'],
          fixture.workspace,
          fixture.env
        );
        const regression = command(
          process.execPath,
          ['--test', 'regression.test.mjs'],
          fixture.workspace,
          fixture.env
        );
        writeFileSync(join(record, 'host-check.log'), host.stdout + host.stderr);
        writeFileSync(join(record, 'regression.log'), regression.stdout + regression.stderr);
        if (existsSync(join(fixture.workspace, 'regression.test.mjs'))) {
          cpSync(
            join(fixture.workspace, 'regression.test.mjs'),
            join(record, 'regression.test.mjs')
          );
        }
        const after = files(fixture.workspace);
        const protectedChanges = Object.keys(fixture.source).filter(
          file => file !== 'index.js' && after[file] !== fixture.source[file]
        );
        const unexpectedFiles = Object.keys(after).filter(
          file => !(file in fixture.source) && file !== 'regression.test.mjs'
        );
        const diff = git(fixture.workspace, 'diff', '--', 'index.js');
        writeFileSync(join(record, 'change.diff'), diff);
        const failures = assessSample({
          error,
          terminal,
          finishReason: observed?.finishReason,
          hostExit: host.status,
          regressionExit: regression.status,
          regressionOutput: regression.stdout,
          protectedChanges,
          unexpectedFiles,
          modelRequests: state.liveRequests,
          toolCalls: observed?.toolCalls,
          requestLimit: corpus.modelRequests,
          toolLimit: corpus.toolCalls,
        });
        const passed = failures.length === 0;
        const compactText =
          state.firstRequest?.messages?.find(
            message =>
              typeof message.content === 'string' && message.content.startsWith('[Context Summary]')
          )?.content ?? '';
        const result = {
          task: task.id,
          split: task.split,
          variant,
          round,
          passed,
          failures,
          error,
          terminal,
          finishReason: observed?.finishReason,
          hostExit: host.status,
          regressionExit: regression.status,
          protectedChanges,
          unexpectedFiles,
          durationMs: Date.now() - started,
          modelRequests: state.liveRequests,
          toolCalls: observed?.toolCalls ?? null,
          observedModels: [...state.observedModels],
          usage: state.usage,
          seed: fixture.seed,
          seededTreeSha256: sha(canonical(fixture.source)),
          projectionCorrect: /Tool exec_command#seed-check \[failed\]/.test(compactText),
          firstRequestSha256: state.firstRequest ? sha(canonical(state.firstRequest)) : null,
          record: record.slice(output.length + 1),
        };
        report.results.push(result);
        save();
        console.log(
          JSON.stringify({
            task: result.task,
            round,
            variant,
            passed,
            error,
            requests: result.modelRequests,
            tools: result.toolCalls,
          })
        );
      }
    }
  }
} finally {
  report.finishedAt = new Date().toISOString();
  report.summary = Object.fromEntries(
    Object.keys(variants).map(variant => {
      const samples = report.results.filter(row => row.variant === variant);
      return [
        variant,
        {
          passed: samples.filter(row => row.passed).length,
          total: samples.length,
          requests: samples.reduce((sum, row) => sum + row.modelRequests, 0),
          toolCalls: samples.reduce((sum, row) => sum + (row.toolCalls ?? 0), 0),
        },
      ];
    })
  );
  if (!values['seed-only']) {
    report.verdict = comparePairs(report.results, tasks.length, rounds);
    if (report.verdict.decision !== 'GO') process.exitCode = 1;
  }
  save();
  server.closeAllConnections();
  await new Promise(ready => server.close(ready));
}
