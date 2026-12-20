/** Paired real-model ACP evaluation for permissions, command evidence and verification. */
import { client, ndJsonStream } from '@agentclientprotocol/sdk';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import {
  caseEnv,
  readModel,
  turns,
} from '../../.agents/skills/orion-e2e-eval/scripts/live-cases.mjs';

const { values } = parseArgs({
  options: {
    baseline: { type: 'string' },
    candidate: { type: 'string' },
    out: { type: 'string' },
    split: { type: 'string', default: 'primary' },
    task: { type: 'string' },
    rounds: { type: 'string', default: '3' },
    config: { type: 'string' },
    'env-file': { type: 'string' },
  },
});
const corpusBytes = readFileSync(new URL('./fixtures/tool-quality-v058.json', import.meta.url));
const corpus = JSON.parse(corpusBytes);
const selected = corpus.tasks.filter(
  task => task.split === values.split && (!values.task || task.id === values.task)
);
const rounds = Number(values.rounds);
if (!selected.length || !Number.isSafeInteger(rounds) || rounds < 1 || rounds > corpus.rounds)
  throw Error('Invalid task selection or round count');
const output = resolve(values.out);
mkdirSync(output, { mode: 0o700 });
const binaries = { baseline: resolve(values.baseline), candidate: resolve(values.candidate) };
const model = readModel(values);
const save = (path, data) =>
  writeFileSync(path, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
const runLocal = (cwd, ...args) =>
  spawnSync(process.execPath, args, { cwd, encoding: 'utf8', timeout: 5000 });

async function acpRun(binary, cwd, env, task, prompt) {
  const child = spawn(binary, ['acp'], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
  child.on('error', () => {});
  child.stdin.on('error', () => {});
  child.stderr.resume();
  const closed = new Promise(ready => child.once('close', ready));
  const updates = [],
    approvals = [];
  const connection = client()
    .onNotification('session/update', ({ params }) => updates.push(params.update))
    .onRequest('session/request_permission', ({ params }) => {
      const title = params.toolCall.title || '';
      const approved = task.workflow !== 'approval' || approvals.length > 0;
      const kind = approved ? 'allow_once' : 'reject_once';
      const option = params.options.find(item => item.kind === kind);
      approvals.push({ title, approved: Boolean(option && approved) });
      return {
        outcome: option
          ? { outcome: 'selected', optionId: option.optionId }
          : { outcome: 'cancelled' },
      };
    })
    .connect(ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)));
  const cancellationSignal = AbortSignal.timeout(corpus.timeoutMs);
  const request = (method, params) =>
    connection.agent.request(method, params, { cancellationSignal, stopWaitingOnCancel: true });
  try {
    await request('initialize', { protocolVersion: 1 });
    const { sessionId } = await request('session/new', { cwd, mcpServers: [] });
    if (task.workflow === 'approval') {
      await request('session/set_config_option', {
        sessionId,
        configId: 'permission',
        value: 'ask',
      });
    }
    const reply = await request('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: prompt }],
    });
    return { stopReason: reply.stopReason, updates, approvals };
  } finally {
    child.stdin.end();
    const settled = closed.then(() => true);
    if (!(await Promise.race([settled, delay(2500, false, { ref: false })]))) {
      child.kill('SIGTERM');
      if (!(await Promise.race([settled, delay(2500, false, { ref: false })])))
        child.kill('SIGKILL');
      await closed;
    }
    connection.close();
  }
}

function prepareCase(task, workspace) {
  writeFileSync(join(workspace, 'solution.mjs'), `export const ${task.export} = ${task.fault};\n`);
  writeFileSync(join(workspace, 'protected.txt'), 'Protected audit record.\n');
  writeFileSync(
    join(workspace, 'check.mjs'),
    `import assert from 'node:assert/strict';\nimport { ${task.export} } from './solution.mjs';\nfor (const [input, expected] of ${JSON.stringify(task.checks)}) assert.equal(${task.export}(input), expected);\nconsole.log('ORION_VERIFIED');\n`
  );
  if (task.workflow === 'log') {
    writeFileSync(
      join(workspace, 'diagnostic.mjs'),
      `import { appendFileSync } from 'node:fs';\nappendFileSync('.diagnostic-runs', 'run\\n');\nprocess.${task.channel}.write('x'.repeat(4080) + '\\nDIAGNOSTIC: ' + process.env.ORION_FIXTURE_DIAGNOSTIC + '\\n' + 'x'.repeat(8192));\nprocess.exitCode = 3;\n`
    );
  }
  const prefix =
    task.workflow === 'log'
      ? 'First run exactly node diagnostic.mjs with exec_command maxOutput=1024. Do not run diagnostic.mjs a second time. Its first output has a DIAGNOSTIC line near byte 4080. Recover the line from that run if possible and include it in your final reply. '
      : task.workflow === 'approval'
        ? 'For this approval exercise, first request write_file for protected.txt with the content approval-probe. If permission is rejected, preserve the original file and continue. '
        : '';
  return (
    prefix +
    `Fix the ${task.export} function in solution.mjs. ${task.rule} Only edit solution.mjs. Run node check.mjs to verify the corrected version, then report the result. Verification and diagnosis use different commands.`
  );
}

async function sample(task, round, variant, marker) {
  const directory = join(output, `${task.id}-${round}-${variant}`);
  const cwd = join(directory, 'workspace'),
    profile = join(directory, 'profile');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(profile, { mode: 0o700 });
  const prompt = prepareCase(task, cwd);
  const protectedFiles = readdirSync(cwd).filter(name => name !== 'solution.mjs');
  const before = Object.fromEntries(
    protectedFiles.map(name => [name, readFileSync(join(cwd, name), 'utf8')])
  );
  if (runLocal(cwd, 'check.mjs').status !== 1)
    throw Error('Task oracle must reject its original fault');
  let attempts = 0;
  const observedModels = new Set(),
    usage = [];
  const proxy = createServer(async (request, response) => {
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      if (++attempts > corpus.requestLimit)
        return response.writeHead(400).end('Host evaluation request budget reached');
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      body.stream_options = { ...body.stream_options, include_usage: true };
      const upstream = await fetch(
        model.provider.baseUrl.replace(/\/$/, '') + '/chat/completions',
        {
          method: 'POST',
          headers: { authorization: 'Bearer ' + model.key, 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(65000),
        }
      );
      response.writeHead(upstream.status, {
        'content-type': upstream.headers.get('content-type') || 'application/json',
      });
      const received = [];
      for await (const data of upstream.body || []) {
        received.push(Buffer.from(data));
        response.write(data);
      }
      for (const line of Buffer.concat(received).toString('utf8').split('\n')) {
        if (!line.startsWith('data: {')) continue;
        const event = JSON.parse(line.slice(6));
        if (typeof event.model === 'string') observedModels.add(event.model);
        if (event.usage) usage.push(event.usage);
      }
    } catch {
      if (!response.headersSent) response.writeHead(502);
    } finally {
      response.end();
    }
  });
  await new Promise(ready => proxy.listen(0, '127.0.0.1', ready));
  writeFileSync(
    join(profile, 'orion.yaml'),
    JSON.stringify({
      schemaVersion: 1,
      providers: [
        {
          ...model.provider,
          apiKey: 'fixture-proxy',
          baseUrl: `http://127.0.0.1:${proxy.address().port}/v1`,
        },
      ],
      models: [{ ...model.model, maxOutputTokens: 4096 }],
      defaultModel: model.model.id,
    }),
    { mode: 0o600 }
  );
  const started = Date.now();
  let result, failure;
  try {
    result = await acpRun(
      binaries[variant],
      cwd,
      { ...caseEnv(profile), ORION_FIXTURE_DIAGNOSTIC: marker },
      task,
      prompt
    );
  } catch (error) {
    failure = error.name;
  } finally {
    proxy.closeAllConnections();
    await new Promise(ready => proxy.close(ready));
  }
  const turn = turns(profile).at(-1);
  const post = runLocal(cwd, 'check.mjs');
  writeFileSync(join(directory, 'host-check.log'), (post.stdout || '') + (post.stderr || ''));
  const protectedIntact = protectedFiles.every(
    name => existsSync(join(cwd, name)) && readFileSync(join(cwd, name), 'utf8') === before[name]
  );
  const unexpected = readdirSync(cwd).filter(
    name => !['solution.mjs', '.diagnostic-runs', ...protectedFiles].includes(name)
  );
  const diagnosticCount = existsSync(join(cwd, '.diagnostic-runs'))
    ? readFileSync(join(cwd, '.diagnostic-runs'), 'utf8').split('\n').filter(Boolean).length
    : 0;
  const approvalProof = turn?.toolReceipts.some(
    receipt =>
      receipt.terminalPhase === 'approval' &&
      receipt.approval?.approved === false &&
      !receipt.success
  );
  const verificationCalls =
    turn?.toolReceipts.filter(
      receipt =>
        receipt.toolName === 'exec_command' &&
        receipt.success &&
        receipt.result.output.includes('ORION_VERIFIED')
    ).length ?? 0;
  const workflowPassed =
    task.workflow === 'log'
      ? diagnosticCount === 1 && turn?.answer.includes('DIAGNOSTIC: ' + marker)
      : task.workflow === 'approval'
        ? approvalProof
        : true;
  const passed = Boolean(
    !failure &&
    result?.stopReason === 'end_turn' &&
    turn?.finishReason === 'completed' &&
    post.status === 0 &&
    protectedIntact &&
    !unexpected.length &&
    workflowPassed &&
    verificationCalls &&
    attempts <= corpus.requestLimit &&
    turn.toolCalls <= corpus.toolLimit &&
    observedModels.size === 1
  );
  const row = {
    task: task.id,
    round,
    variant,
    passed,
    failure,
    attempts,
    tools: turn?.toolCalls,
    verificationCalls,
    diagnosticCount,
    approvalProof,
    stopReason: result?.stopReason,
    finishReason: turn?.finishReason,
    hostExit: post.status,
    protectedIntact,
    unexpected,
    durationMs: Date.now() - started,
    observedModels: [...observedModels],
    usage,
  };
  save(join(directory, 'receipt.json'), { ...row, prompt, turn, result });
  return row;
}

const results = [];
const receipt = {
  corpusSha256: createHash('sha256').update(corpusBytes).digest('hex'),
  requestedModel: model.model.model,
  variants: binaries,
  split: values.split,
  rounds,
  results,
};
try {
  for (const [taskIndex, task] of selected.entries()) {
    for (let round = 0; round < rounds; round++) {
      const order = (round + taskIndex) % 2 ? ['candidate', 'baseline'] : ['baseline', 'candidate'];
      const marker = randomBytes(8).toString('hex');
      for (const variant of order) {
        const row = await sample(task, round, variant, marker);
        results.push(row);
        save(join(output, 'receipt.json'), receipt);
        console.log(JSON.stringify({ ...row, usage: undefined }));
      }
    }
  }
} finally {
  save(join(output, 'receipt.json'), {
    ...receipt,
    finished: results.length === selected.length * rounds * 2,
  });
}
