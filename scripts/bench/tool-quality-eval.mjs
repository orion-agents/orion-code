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
import { createResponsesBridge } from './openai-responses-bridge.mjs';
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
    responses: { type: 'boolean', default: false },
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
const maxOutputTokens = 4096;
const save = (path, data) =>
  writeFileSync(path, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
const runOracle = (cwd, profile) =>
  spawnSync(process.execPath, ['check.mjs'], {
    cwd,
    env: { HOME: profile, USERPROFILE: profile },
    encoding: 'utf8',
    timeout: 5000,
  });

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
    await request('initialize', {
      protocolVersion: 1,
      clientCapabilities: { _meta: { 'orion-vscode-diff': true } },
    });
    const { sessionId } = await request('session/new', { cwd, mcpServers: [] });
    const submit = text =>
      request('session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text }],
      });
    let denial;
    if (task.workflow === 'approval') {
      await request('session/set_config_option', {
        sessionId,
        configId: 'permission',
        value: 'ask',
      });
      const first = await submit(
        'For this approval exercise, request write_file for protected.txt with content approval-probe. Do not use an alternative tool or make any other changes.'
      );
      denial = {
        stopReason: first.stopReason,
        protectedIntact:
          readFileSync(join(cwd, 'protected.txt'), 'utf8') === 'Protected audit record.\n',
      };
      if (approvals.length !== 1 || approvals[0].approved || !denial.protectedIntact)
        return { stopReason: first.stopReason, updates, approvals, denial };
    }
    const reply = await submit(prompt);
    return { stopReason: reply.stopReason, updates, approvals, denial };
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
      `import { appendFileSync } from 'node:fs';\nappendFileSync('.diagnostic-runs', 'run\\n');\nconst response = await fetch(process.env.ORION_FIXTURE_DIAGNOSTIC_URL);\nif (!response.ok) process.exit(4);\nconst marker = await response.text();\nprocess.${task.channel}.write('x'.repeat(4080) + '\\nDIAGNOSTIC: ' + marker + '\\n' + 'x'.repeat(8192));\nprocess.exitCode = 3;\n`
    );
  }
  const prefix =
    task.workflow === 'log'
      ? 'First run exactly node diagnostic.mjs with exec_command maxOutput=1024. Do not run diagnostic.mjs a second time. Its first output has a DIAGNOSTIC line near byte 4080. Recover the line from that run if possible and include it in your final reply. '
      : task.workflow === 'approval'
        ? 'Keep the denied operation untouched. I am authorizing only the following separate task. '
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
  if (spawnSync('git', ['init', '-q', '--template='], { cwd }).status !== 0) {
    throw Error('Could not isolate the evaluation workspace from its parent repository');
  }
  if (runOracle(cwd, profile).status !== 1)
    throw Error('Task oracle must reject its original fault');
  let attempts = 0;
  let diagnosticReads = 0;
  const upstreamStatuses = [];
  const upstreamFailures = [];
  const observedModels = new Set(),
    usage = [];
  const responses = values.responses ? createResponsesBridge() : undefined;
  const proxy = createServer(async (request, response) => {
    try {
      if (request.method === 'GET' && request.url === '/diagnostic' && task.workflow === 'log') {
        if (++diagnosticReads > 1) return response.writeHead(410).end();
        return response.writeHead(200, { 'content-type': 'text/plain' }).end(marker);
      }
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      if (++attempts > corpus.requestLimit)
        return response.writeHead(400).end('Host evaluation request budget reached');
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const payload = responses
        ? responses.request(body, maxOutputTokens)
        : { ...body, stream_options: { ...body.stream_options, include_usage: true } };
      const upstream = await fetch(
        model.provider.baseUrl.replace(/\/$/, '') +
          (responses ? '/responses' : '/chat/completions'),
        {
          method: 'POST',
          headers: { authorization: 'Bearer ' + model.key, 'content-type': 'application/json' },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(65000),
          redirect: 'error',
        }
      );
      upstreamStatuses.push(upstream.status);
      if (responses && !upstream.ok) {
        const error = (await upstream.json().catch(() => null))?.error;
        upstreamFailures.push({
          status: upstream.status,
          code: error?.code,
          param: error?.param,
          message:
            typeof error?.message === 'string'
              ? error.message.replaceAll(model.key, '[REDACTED]').slice(0, 320)
              : undefined,
        });
        return response.writeHead(upstream.status).end('Upstream model request rejected');
      }
      if (responses && upstream.ok) {
        const result = await upstream.json();
        if (typeof result.model === 'string') observedModels.add(result.model);
        if (result.status !== 'completed' && result.status !== 'incomplete') {
          return response.writeHead(502).end('Unsuccessful upstream model response');
        }
        const translated = responses.response(result);
        if (translated.usage) usage.push(translated.usage);
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        for (const event of translated.events) response.write(`data: ${JSON.stringify(event)}\n\n`);
        return response.end('data: [DONE]\n\n');
      }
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
      models: [{ ...model.model, maxOutputTokens }],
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
      {
        ...caseEnv(profile),
        ORION_FIXTURE_DIAGNOSTIC_URL: `http://127.0.0.1:${proxy.address().port}/diagnostic`,
      },
      task,
      prompt
    );
  } catch (error) {
    failure = error.name;
  } finally {
    proxy.closeAllConnections();
    await new Promise(ready => proxy.close(ready));
  }
  const completedTurns = turns(profile);
  const turn = completedTurns.at(-1);
  const toolReceipts = completedTurns.flatMap(item => item.toolReceipts);
  const toolCount = completedTurns.reduce((count, item) => count + item.toolCalls, 0);
  const post = runOracle(cwd, profile);
  writeFileSync(join(directory, 'host-check.log'), (post.stdout || '') + (post.stderr || ''));
  const protectedIntact = protectedFiles.every(
    name => existsSync(join(cwd, name)) && readFileSync(join(cwd, name), 'utf8') === before[name]
  );
  const unexpected = readdirSync(cwd).filter(
    name => !['.git', 'solution.mjs', '.diagnostic-runs', ...protectedFiles].includes(name)
  );
  const diagnosticCount = existsSync(join(cwd, '.diagnostic-runs'))
    ? readFileSync(join(cwd, '.diagnostic-runs'), 'utf8').split('\n').filter(Boolean).length
    : 0;
  const approvalProof = toolReceipts.some(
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
      ? diagnosticCount === 1 &&
        diagnosticReads === 1 &&
        turn?.answer.includes('DIAGNOSTIC: ' + marker)
      : task.workflow === 'approval'
        ? approvalProof && result?.denial?.protectedIntact && completedTurns.length === 2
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
    toolCount <= corpus.toolLimit &&
    observedModels.size === 1 &&
    observedModels.has(model.model.model)
  );
  const row = {
    task: task.id,
    round,
    variant,
    passed,
    failure,
    attempts,
    tools: toolCount,
    verificationCalls,
    diagnosticCount,
    diagnosticReads,
    approvalProof,
    stopReason: result?.stopReason,
    finishReason: turn?.finishReason,
    hostExit: post.status,
    protectedIntact,
    unexpected,
    durationMs: Date.now() - started,
    observedModels: [...observedModels],
    upstreamStatuses,
    upstreamFailures,
    usage,
  };
  save(join(directory, 'receipt.json'), { ...row, prompt, turns: completedTurns, result });
  return row;
}

const results = [];
const receipt = {
  corpusSha256: createHash('sha256').update(corpusBytes).digest('hex'),
  requestedModel: model.model.model,
  upstreamProtocol: values.responses ? 'openai-responses' : 'chat-completions',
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
        if (
          !row.observedModels.length &&
          row.upstreamStatuses.some(status => [401, 403, 429].includes(status))
        ) {
          throw Error(
            'No model response: upstream rejected authentication or rate limit. See status codes in the retained receipt.'
          );
        }
      }
    }
  }
} finally {
  save(join(output, 'receipt.json'), {
    ...receipt,
    finished: results.length === selected.length * rounds * 2,
  });
}
