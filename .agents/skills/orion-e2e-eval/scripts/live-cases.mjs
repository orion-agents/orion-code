import { client, ndJsonStream } from '@agentclientprotocol/sdk';
import { randomBytes } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';

const require = createRequire(import.meta.url);
const { load } = require('js-yaml');
const { parse } = require('dotenv');
const TIMEOUT_SECONDS = 75;
const REQUEST_LIMIT = 6;
const TOOL_LIMIT = 8;
const CHECK_PROOF = 'ORION_E2E_CHECK_PASSED';
const BASELINE_FAILURE = 'ORION_E2E_TRIM_LOWERCASE';

class NotRun extends Error {}

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function readModel(options) {
  const source = resolve(
    options.config ??
      join(process.env.ORION_CODE_CONFIG_DIR || join(homedir(), '.orion-code'), 'orion.yaml')
  );
  if (!existsSync(source)) throw new NotRun('Orion YAML profile is unavailable.');
  let config;
  try {
    config = load(readFileSync(source, 'utf8'));
  } catch {
    throw new NotRun('Orion YAML profile could not be parsed.');
  }
  const models = Array.isArray(config?.models) ? config.models : [];
  const providers = Array.isArray(config?.providers) ? config.providers : [];
  const model = config?.defaultModel
    ? models.find(item => item?.id === config.defaultModel)
    : models.find(item => item?.id && item.enabled !== false);
  const provider = providers.find(item => item?.id === model?.provider);
  if (!model || !provider) throw new NotRun('A default model and provider are required.');

  const reference = /^\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))$/.exec(provider.apiKey ?? '');
  const variable = reference?.[1] ?? reference?.[2];
  const envFile = resolve(options['env-file'] ?? join(homedir(), '.orion-code.env'));
  const fromFile = variable && existsSync(envFile) ? parse(readFileSync(envFile)) : {};
  const key = variable ? (process.env[variable] ?? fromFile[variable]) : provider.apiKey;
  if (typeof key !== 'string' || !key.trim())
    throw new NotRun('The selected model credential is unavailable.');
  return { provider: { ...provider, apiKey: key }, model, key };
}

function caseEnv(profile) {
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([key]) =>
      /^(PATH|Path|DEVELOPER_DIR|LANG|LC_\w+|TMPDIR|TEMP|TMP|SYSTEMROOT|SystemRoot|WINDIR|COMSPEC|PATHEXT|NODE_EXTRA_CA_CERTS|HTTP_PROXY|HTTPS_PROXY|NO_PROXY|http_proxy|https_proxy|no_proxy)$/.test(
        key
      )
    )
  );
  return {
    ...inherited,
    ORION_CODE_CONFIG_DIR: profile,
    ORION_CODE_DISABLE_ENV_FILES: '1',
    PYTHONDONTWRITEBYTECODE: '1',
    NO_COLOR: '1',
  };
}

function command(program, args, run, options = {}) {
  return spawnSync(program, args, {
    cwd: run.cwd,
    env: run.env,
    encoding: 'utf8',
    timeout: 15_000,
    maxBuffer: 2 * 1024 * 1024,
    ...options,
  });
}

function git(run, ...args) {
  const result = command(
    'git',
    ['-c', 'core.hooksPath=' + join(run.profile, 'disabled-hooks'), ...args],
    run
  );
  check(result.status === 0, 'Fixture Git failed: ' + args[0]);
  return result.stdout.trimEnd();
}

function setup(scratch, name, model) {
  const cwd = join(scratch, name);
  const profile = join(scratch, name + '-profile');
  mkdirSync(cwd);
  mkdirSync(profile, { mode: 0o700 });
  writeFileSync(
    join(profile, 'orion.yaml'),
    JSON.stringify({
      schemaVersion: 1,
      providers: [model.provider],
      models: [
        { ...model.model, maxOutputTokens: Math.min(model.model.maxOutputTokens ?? 2048, 2048) },
      ],
      defaultModel: model.model.id,
    }),
    { mode: 0o600 }
  );
  const marker = 'E2E-' + randomBytes(6).toString('hex');
  const run = { cwd, profile, env: caseEnv(profile), marker };
  writeFileSync(join(cwd, 'probe.txt'), marker + '\n');
  git(run, 'init', '-q', '--template=');
  return run;
}

function recordBase(run) {
  git(run, 'add', '--', '.');
  git(
    run,
    '-c',
    'user.name=Orion E2E',
    '-c',
    'user.email=fixture@example.invalid',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-qm',
    'Synthetic test input'
  );
}

function events(profile) {
  const projects = join(profile, 'projects');
  if (!existsSync(projects)) return [];
  return readdirSync(projects).flatMap(project => {
    const thread = join(projects, project, 'threads-v2');
    if (!existsSync(thread)) return [];
    return readdirSync(thread)
      .filter(file => file.endsWith('.events.v1.jsonl'))
      .flatMap(file =>
        readFileSync(join(thread, file), 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map(line => JSON.parse(line).event)
      );
  });
}

function turns(profile) {
  const history = events(profile);
  return history
    .filter(event => event.payload.type === 'turn.committed')
    .map(commit => {
      const own = history.filter(event => event.turnId === commit.turnId);
      const receiptDigests = new Set(
        own
          .filter(event => event.payload.type === 'tool.receipt')
          .map(event => event.payload.data.receiptDigest)
      );
      const tools = own
        .filter(
          event =>
            event.itemId &&
            event.payload.data.receipt &&
            ['item.completed', 'item.failed', 'item.interrupted'].includes(event.payload.type)
        )
        .map(event => JSON.parse(event.payload.data.receipt))
        .filter(receipt => receiptDigests.has(receipt.digest));
      const assistantIds = new Set(
        own
          .filter(
            event =>
              event.payload.type === 'item.started' &&
              event.payload.data.kind === 'message' &&
              event.payload.data.role === 'assistant'
          )
          .map(event => event.itemId)
      );
      const answer = own
        .filter(event => event.payload.type === 'item.completed' && assistantIds.has(event.itemId))
        .map(event => event.payload.data.content ?? '')
        .join('\n');
      const outcome =
        typeof commit.payload.data.outcome === 'string' &&
        commit.payload.data.outcome.startsWith('{')
          ? JSON.parse(commit.payload.data.outcome)
          : {};
      const final = own.find(event =>
        ['turn.completed', 'turn.failed', 'turn.interrupted'].includes(event.payload.type)
      );
      const receipt = JSON.parse(commit.payload.data.receipt);
      const task = JSON.parse(receipt.taskContext);
      const decision = receipt.stopDecision
        ? JSON.parse(receipt.stopDecision)
        : outcome.stopDecision;
      return {
        turnId: commit.turnId,
        digest: commit.payload.data.digest,
        terminal: commit.payload.data.terminal,
        finishReason: outcome.finishReason ?? null,
        modelRequests: decision?.resources?.llmRequests?.used ?? null,
        toolCalls: decision?.resources?.toolCalls?.used ?? tools.length,
        durationMs: final && own[0] ? final.timestamp - own[0].timestamp : null,
        npmTestEvidence: (task?.ledger ?? []).some(
          ({ metadata }) =>
            metadata?.command === 'npm test' &&
            metadata.success === true &&
            metadata.resultTrust === 'structured'
        ),
        toolReceipts: tools,
        answer,
      };
    });
}

function summary(turn) {
  const { toolReceipts, answer, ...observed } = turn;
  return {
    ...observed,
    failedTools: toolReceipts
      .filter(receipt => !receipt.success)
      .map(({ toolName, terminalPhase }) => ({ toolName, terminalPhase })),
    toolNames: [...new Set(toolReceipts.map(receipt => receipt.toolName))],
  };
}

function completed(turn, phase) {
  check(
    turn?.terminal === 'completed' && turn.finishReason === 'completed',
    phase + ' did not commit a normal completion.'
  );
  check(
    Number.isInteger(turn.modelRequests) && turn.modelRequests <= REQUEST_LIMIT,
    phase + ' exceeded the model request allowance or did not record request usage.'
  );
  check(turn.toolCalls <= TOOL_LIMIT, phase + ' exceeded the tool call allowance.');
}

function readEvidence(turn, run) {
  return turn?.toolReceipts.some(
    item => item.toolName === 'read_file' && item.success && item.result.output.includes(run.marker)
  );
}

async function withAcp(binary, run, operation) {
  const child = spawn(binary, ['acp'], {
    cwd: run.cwd,
    env: run.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const updates = [];
  child.on('error', () => {});
  child.stdin.on('error', () => {});
  child.stderr.resume();
  const exited = new Promise(ready => child.once('close', code => ready({ code })));
  const connection = client()
    .onNotification('session/update', ({ params }) => {
      updates.push(params);
    })
    .onRequest('session/request_permission', () => ({ outcome: { outcome: 'cancelled' } }))
    .connect(ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)));
  const request = (method, params) =>
    connection.agent.request(method, params, {
      cancellationSignal: AbortSignal.timeout(TIMEOUT_SECONDS * 1000),
      stopWaitingOnCancel: true,
    });
  try {
    const init = await request('initialize', { protocolVersion: 1 });
    check(
      init.protocolVersion === 1 && init.agentCapabilities?.loadSession,
      'ACP v1 restore was unavailable.'
    );
    return await operation(request, updates);
  } finally {
    child.stdin.end();
    const graceful = await Promise.race([exited, delay(2500, null, { ref: false })]);
    connection.close();
    if (!graceful) {
      child.kill('SIGTERM');
      if (!(await Promise.race([exited, delay(2500, null, { ref: false })]))) {
        child.kill('SIGKILL');
        await exited;
      }
    }
  }
}

const readPrompt =
  '用 read_file 读 probe.txt，保持文件原样。只输出 E2E-ANSWER: 加空格和文件的完整标识。';
const textOf = (updates, kind = 'agent_message_chunk') =>
  updates
    .filter(({ update }) => update.sessionUpdate === kind && update.content?.type === 'text')
    .map(({ update }) => update.content.text)
    .join('');
const prompt = (request, sessionId, text) =>
  request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });

// Share profile isolation and committed-turn observations with the fixed-corpus benchmark.
export { readModel, caseEnv, turns };

async function harness(binary, run) {
  const answer = 'E2E-ANSWER: ' + run.marker;
  writeFileSync(
    join(run.cwd, 'normalize.mjs'),
    'export function normalizeName(value) { return value; }\n'
  );
  writeFileSync(
    join(run.cwd, 'package.json'),
    JSON.stringify({
      private: true,
      scripts: { test: 'node check.mjs' },
    })
  );
  writeFileSync(
    join(run.cwd, 'check.mjs'),
    [
      "import assert from 'node:assert/strict';",
      "import { normalizeName } from './normalize.mjs';",
      "assert.equal(normalizeName('  Orion  '), 'orion', '" + BASELINE_FAILURE + "');",
      "assert.equal(normalizeName('ABC'), 'abc');",
      "console.log('" + CHECK_PROOF + "');",
    ].join('\n') + '\n'
  );
  recordBase(run);
  const baseline = command('npm', ['test'], run);
  check(
    baseline.status === 1 && baseline.stderr.includes(BASELINE_FAILURE),
    'The baseline did not fail with the expected host assertion.'
  );
  const sessionId = await withAcp(binary, run, async (request, updates) => {
    const session = await request('session/new', { cwd: run.cwd, mcpServers: [] });
    const result = await prompt(request, session.sessionId, readPrompt);
    check(
      result.stopReason === 'end_turn' && textOf(updates).includes(answer),
      'ACP read returned an unexpected answer.'
    );
    const [turn] = turns(run.profile);
    completed(turn, 'ACP read');
    check(
      readEvidence(turn, run),
      'The read turn did not record a successful tool receipt for the hidden value.'
    );
    check(!git(run, 'status', '--porcelain'), 'The read-only turn modified the repository.');
    return session.sessionId;
  });

  await withAcp(binary, run, async (request, updates) => {
    await request('session/load', { sessionId, cwd: run.cwd, mcpServers: [] });
    check(
      textOf(updates).includes(answer) &&
        textOf(updates, 'user_message_chunk').includes('probe.txt'),
      'ACP did not replay both sides of the earlier conversation.'
    );
    const from = updates.length;
    const memory = await prompt(
      request,
      sessionId,
      'Repeat the complete E2E-ANSWER line from our earlier conversation. Use only conversation history and do not call tools.'
    );
    const [, recall] = turns(run.profile);
    completed(recall, 'ACP recall');
    check(
      memory.stopReason === 'end_turn' &&
        textOf(updates.slice(from)).includes(answer) &&
        recall.toolReceipts.length === 0,
      'The continued turn did not return the hidden value from history alone.'
    );
    const patchStart = updates.length;
    const result = await prompt(
      request,
      sessionId,
      'Fix normalizeName in normalize.mjs so it trims surrounding whitespace and lowercases names. ' +
        'Read and edit that file only, then use exec_command with the exact command npm test. ' +
        'The project has no dependencies to install. Report the test result.'
    );
    check(
      result.stopReason === 'end_turn',
      'The patch prompt stopped with ' + result.stopReason + '.'
    );
    const patchUpdates = updates.slice(patchStart).map(({ update }) => update);
    const testCallIds = new Set(
      patchUpdates
        .filter(
          update =>
            update.sessionUpdate === 'tool_call' && update.title === 'exec_command: npm test'
        )
        .map(update => update.toolCallId)
    );
    check(
      patchUpdates.some(
        update =>
          update.sessionUpdate === 'tool_call_update' &&
          testCallIds.has(update.toolCallId) &&
          update.status === 'completed'
      ),
      'ACP did not stream a completed npm test tool call.'
    );
  });
  const observed = turns(run.profile);
  check(observed.length === 3, 'ACP read, recall and repair did not commit three turns.');
  const [, , repair] = observed;
  completed(repair, 'ACP patch');
  check(
    git(run, 'status', '--porcelain', '--untracked-files=all') === ' M normalize.mjs',
    'The patch changed paths outside the designated file or staged files.'
  );
  check(
    repair.npmTestEvidence &&
      repair.toolReceipts.some(
        item =>
          item.toolName === 'exec_command' &&
          item.success &&
          item.result.output.includes(CHECK_PROOF)
      ),
    'The patch did not record a successful npm test tool and Harness receipt.'
  );
  const verified = command('npm', ['test'], run);
  check(
    verified.status === 0 && verified.stdout.includes(CHECK_PROOF),
    'The independent host test failed.'
  );
  return {
    sessionId,
    sameSessionReplayed: true,
    npmTestToolUpdate: true,
    observed: observed.map(summary),
    verifiedChangedPaths: ['normalize.mjs'],
    hostCheck: 'npm test',
    falseCompletions: 0,
  };
}

function pty(binary, scripts, python, run, surface, evidence) {
  if (process.platform === 'win32') throw new NotRun('POSIX PTY unavailable.');
  recordBase(run);
  const result = command(python, [join(scripts, 'pty-dialogue.py')], run, {
    timeout: (TIMEOUT_SECONDS + 30) * 1000,
    input: JSON.stringify({
      binary,
      cwd: run.cwd,
      surface,
      prompt: readPrompt,
      expectedAnswer: 'E2E-ANSWER: ' + run.marker,
      timeoutSeconds: TIMEOUT_SECONDS,
    }),
  });
  if (result.error?.code === 'ENOENT') throw new NotRun('Python PTY driver unavailable.');
  const screen = result.stdout?.trim() ? JSON.parse(result.stdout) : {};
  const [turn] = turns(run.profile);
  Object.assign(evidence, screen, turn ? { turn: summary(turn) } : {});
  check(screen.ready, 'The PTY composer did not become ready.');
  check(screen.draftVisible, 'The PTY did not acknowledge the CJK draft.');
  completed(turn, surface);
  check(
    result.status === 0 && screen.answerVisible && screen.turnRecorded,
    'The completed answer did not render in the PTY.'
  );
  check(
    readEvidence(turn, run) && turn.answer.includes(run.marker),
    'Missing durable read or answer evidence.'
  );
  check(!git(run, 'status', '--porcelain'), 'The read-only dialogue changed the workspace.');
  return { ...evidence, cjkInput: 'UTF-8 PTY injection' };
}

function triage(binary, run) {
  if (!turns(run.profile).length) throw new NotRun('RSI needs a committed live sample.');
  const result = command(binary, ['rsi', 'triage', '--repo', run.cwd, '--limit', '8'], run);
  check(result.status === 0, 'RSI triage command failed.');
  const report = JSON.parse(result.stdout);
  check(
    report.inspectedTurns > 0 && report.unreadableSessions === 0 && report.unreadableTurns === 0,
    'RSI did not read the persisted live evidence.'
  );
  return {
    inspectedTurns: report.inspectedTurns,
    inspectedSessions: report.inspectedSessions,
    findings: report.findings.map(item => item.code),
    digest: report.digest,
  };
}

export async function liveCases({ scripts, binary, selected, options, python }) {
  const wantsHarness = selected.has('harness') || selected.has('acp') || selected.has('rsi');
  const ids = [
    ...(wantsHarness ? ['acp-harness'] : []),
    ...['tui', 'terminal', 'rsi'].filter(id => selected.has(id)),
  ];
  let model;
  try {
    model = readModel(options);
  } catch (error) {
    if (!(error instanceof NotRun)) throw error;
    return ids.map(id => ({
      id: 'live-' + id,
      tier: 'live-smoke',
      status: 'not_run',
      reason: error.message,
    }));
  }

  const { redactTraceText } = require(join(dirname(dirname(binary)), 'dist/services/redaction.js'));
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'orion-live-e2e-')));
  const results = [];
  async function measure(id, operation, failureEvidence) {
    const start = Date.now();
    const row = {
      id: 'live-' + id,
      tier: 'live-smoke',
      target: 'orion-binary',
      model: model.model.model,
      budget: {
        timeoutSeconds: TIMEOUT_SECONDS,
        acceptedModelRequestsPerTurn: REQUEST_LIMIT,
        acceptedToolCallsPerTurn: TOOL_LIMIT,
      },
    };
    try {
      row.evidence = await operation();
      row.status = 'pass';
    } catch (error) {
      row.status = error instanceof NotRun ? 'not_run' : 'fail';
      row.reason = redactTraceText(String(error.message).replaceAll(model.key, '[REDACTED]')).slice(
        0,
        350
      );
      if (failureEvidence) {
        try {
          row.evidence = failureEvidence();
        } catch {
          // Keep the primary failure even if its partial event log cannot be read.
        }
      }
    }
    row.durationMs = Date.now() - start;
    results.push(row);
  }
  try {
    let workspace;
    if (wantsHarness) {
      await measure(
        'acp-harness',
        () => {
          workspace = setup(scratch, 'harness', model);
          return harness(binary, workspace);
        },
        () => ({ observed: workspace ? turns(workspace.profile).map(summary) : [] })
      );
    }
    for (const surface of ['tui', 'terminal'].filter(id => selected.has(id))) {
      const screen = {};
      await measure(
        surface,
        () => pty(binary, scripts, python, setup(scratch, surface, model), surface, screen),
        () => screen
      );
    }
    if (selected.has('rsi')) {
      await measure('rsi', () => {
        if (!workspace) throw new NotRun('The live sample was unavailable.');
        return triage(binary, workspace);
      });
    }
    return results;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
