import type {
  ClientCapabilities,
  InitializeResponse,
  NewSessionResponse,
  ToolCallContent,
} from '@agentclientprotocol/sdk';
import { execFile, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { acpPausedOutcome } from '../src/acp/session-updates';

jest.setTimeout(45_000);

const root = resolve(__dirname, '..');
const entry = process.env.ORION_ACP_TEST_ENTRY ?? join(root, 'bin', 'orion');
const literalMcpValue = '$' + '{ACP_MUST_STAY_LITERAL}';
const partialOutput = 'A saved first section · 已完成';
const compactPauseSteering = ['Use the existing report only.', 'Keep the original test unchanged.'];
const permissionStopSteering = [
  'Leave the file untouched.',
  'Use the existing workspace evidence.',
];
const steersBeforeProviderStop = ['Keep the original file.', 'Use the single existing test.'];
const execFileAsync = promisify(execFile);

test('projects resource stops in ACP v1 and keeps the historical request-count reason', () => {
  expect(acpPausedOutcome('goal_token_budget')).toEqual({
    stopReason: 'max_tokens',
    _meta: { orion: { reasonCode: 'goal_token_budget' } },
  });
  expect(acpPausedOutcome('goal_time_budget')).toEqual({
    stopReason: 'refusal',
    _meta: { orion: { reasonCode: 'goal_time_budget' } },
  });
  expect(acpPausedOutcome('llm_request_budget')).toEqual({ stopReason: 'max_turn_requests' });
  expect(acpPausedOutcome(undefined, 'llm_request_limit')).toEqual({
    stopReason: 'max_turn_requests',
  });
});

interface Message {
  jsonrpc: string;
  id?: number | null;
  method?: string;
  params?: {
    sessionId?: string;
    update?: {
      sessionUpdate: string;
      content?: { text?: string } | (ToolCallContent[] & { text?: never });
      toolCallId?: string;
      title?: string;
      status?: string;
      _meta?: Record<string, unknown>;
    };
  };
  result?: unknown;
  error?: { code: number; message: string };
}

class AcpClient {
  readonly frames: Message[] = [];
  readonly stdout: string[] = [];
  stderr = '';
  private sequence = 0;
  private closed = false;
  private readonly process;
  private readonly exited;

  constructor(cwd: string, configDir: string) {
    this.process = spawn(process.execPath, [entry, 'acp'], {
      cwd,
      env: {
        ...process.env,
        ORION_CODE_CONFIG_DIR: configDir,
        ORION_CODE_DISABLE_ENV_FILES: '1',
        ORION_CODE_DEBUG_TOOLS: 'true',
        ACP_MUST_STAY_LITERAL: 'EXPANDED_BY_MISTAKE',
        TS_NODE_PROJECT: join(root, 'tsconfig.json'),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.exited = new Promise<number | null>(resolveExit => {
      this.process.once('close', code => {
        this.closed = true;
        resolveExit(code);
      });
    });
    this.process.stdin.on('error', () => undefined);
    this.process.stderr.setEncoding('utf8').on('data', data => (this.stderr += data));
    createInterface({ input: this.process.stdout }).on('line', line => {
      this.stdout.push(line);
      try {
        this.frames.push(JSON.parse(line) as Message);
      } catch {
        // The raw stdout check below reports non-protocol output.
      }
    });
  }

  async request<T>(method: string, params: unknown): Promise<T> {
    const id = ++this.sequence;
    this.send({ jsonrpc: '2.0', id, method, params });
    await waitFor(
      () => this.closed || this.frames.some(frame => frame.id === id && !frame.method),
      () => method + ' timed out. stderr: ' + this.stderr.slice(-1400)
    );
    const reply = this.frames.find(frame => frame.id === id && !frame.method);
    if (!reply)
      throw new Error(method + ' lost its ACP connection. stderr: ' + this.stderr.slice(-1400));
    if (reply.error)
      throw Object.assign(new Error(reply.error.message), { code: reply.error.code });
    return reply.result as T;
  }

  respond(id: number, result: unknown): void {
    this.send({ jsonrpc: '2.0', id, result });
  }

  notify(method: string, params: unknown): void {
    this.send({ jsonrpc: '2.0', method, params });
  }

  updates(sessionId: string) {
    return this.frames.flatMap(frame =>
      frame.method === 'session/update' &&
      frame.params?.sessionId === sessionId &&
      frame.params.update
        ? [frame.params.update]
        : []
    );
  }

  async exit(signal?: NodeJS.Signals): Promise<number | null> {
    if (signal) this.process.kill(signal);
    else this.process.stdin.end();
    return this.exited;
  }

  async dispose(): Promise<void> {
    if (this.process.exitCode === null && this.process.signalCode === null) {
      this.process.kill('SIGKILL');
    }
    await this.exited;
  }

  private send(message: unknown): void {
    this.process.stdin.write(JSON.stringify(message) + '\n');
  }
}

async function waitFor(condition: () => boolean, notice: () => string): Promise<void> {
  const deadline = Date.now() + 12_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(notice());
    await new Promise(ready => setTimeout(ready, 10));
  }
}

function chunk(
  response: ServerResponse,
  delta: object,
  finishReason: 'stop' | 'tool_calls' | 'length' | 'content_filter' | null = null
): void {
  response.write(
    'data: ' +
      JSON.stringify({
        id: 'acp-fixture',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'mock-acp',
        choices: [{ index: 0, delta, finish_reason: finishReason }],
      }) +
      '\n\n'
  );
}

interface ProviderMessage {
  role: string;
  content: string | null;
  tool_call_id?: string;
}

interface FactRecord {
  readonly line: string;
  readonly event: {
    readonly turnId?: string;
    readonly itemId?: string;
    readonly payload: { readonly type: string; readonly data: Record<string, unknown> };
  };
}

function readFactRecords(path: string): FactRecord[] {
  return readFileSync(path, 'utf8')
    .trimEnd()
    .split('\n')
    .map(line => ({
      line,
      event: JSON.parse(line).event as FactRecord['event'],
    }));
}

function writeFactPrefix(path: string, records: readonly FactRecord[]): void {
  writeFileSync(path, records.map(record => record.line).join('\n') + '\n{"version":');
}

let disconnects = 0;
let pauseFixture: (() => void) | undefined;
let selectedModel: string | undefined;
let mcpCallObserved = false;
let mcpResultObserved: string | undefined;
let outputArtifactId: string | undefined;
let shellEvidenceResult: string | undefined;
let shellEvidencePage: string | undefined;
let foreignEvidencePage: string | undefined;
let pagedToolOutput: string[] = [];
const mcpFailureDiagnostic = 'Echo rejected the requested value';
const splitMcpReply = '跨块中文🧪终点';
let crashFixtureRequests = 0;
let crashFixtureWaiting = false;
let resumedVerificationSeen = false;
let recoveryProbeWaiting = false;
let recoveryProviderCalls = 0;
let recoverySection: string | undefined;
let resetOutputLimitResponse: (() => void) | undefined;
const reviewUnstaged = 'pre-existing unstaged note';
const reviewSourceBefore = 'old line\n' + reviewUnstaged + '\n';
const reviewSourceAfter = 'new line\n' + reviewUnstaged + '\n';

function crashFixtureTool(
  returned: ReadonlySet<string | undefined>,
  writeAfterCheck: boolean,
  laterObservations: boolean
) {
  const implement = { content: 'Create crash-proof.txt', activeForm: 'Creating crash-proof.txt' };
  const check = { content: 'Run npm test', activeForm: 'Running npm test', verification: ['test'] };
  if (!returned.has('crash-plan')) {
    return {
      id: 'crash-plan',
      name: 'todo_write',
      args: {
        todos: [
          { ...implement, status: 'in_progress' },
          { ...check, status: 'pending' },
        ],
      },
    };
  }
  if (!returned.has('crash-write')) {
    return {
      id: 'crash-write',
      name: 'write_file',
      args: { path: 'crash-proof.txt', content: 'ACP crash proof\n' },
    };
  }
  if (!returned.has('crash-plan-check')) {
    return {
      id: 'crash-plan-check',
      name: 'todo_write',
      args: {
        todos: [
          { ...implement, status: 'completed' },
          { ...check, status: 'in_progress' },
        ],
      },
    };
  }
  if (!returned.has('crash-test')) {
    return { id: 'crash-test', name: 'exec_command', args: { command: 'npm test' } };
  }
  if (laterObservations) {
    for (let index = 0; index < 7; index++) {
      const id = `crash-observation-${index}`;
      if (!returned.has(id)) {
        return {
          id,
          name: 'exec_command',
          args: { command: `printf 'Observation ${index}\n'` },
        };
      }
    }
  }
  if (writeAfterCheck && !returned.has('crash-new-write')) {
    return {
      id: 'crash-new-write',
      name: 'write_file',
      args: { path: 'crash-proof.txt', content: 'After the verification\n' },
    };
  }
  if (!writeAfterCheck && !returned.has('crash-plan-completed')) {
    return {
      id: 'crash-plan-completed',
      name: 'todo_write',
      args: {
        todos: [
          { ...implement, status: 'completed' },
          { ...check, status: 'completed' },
        ],
      },
    };
  }
}

async function reply(
  request: IncomingMessage,
  response: ServerResponse,
  observeGuidance: (markers: string[]) => void
): Promise<void> {
  if (request.method === 'GET') {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ data: [{ id: 'mock-acp' }] }));
    return;
  }
  let body = '';
  for await (const bytes of request) body += bytes;
  const { messages, tools, model } = JSON.parse(body) as {
    messages: ProviderMessage[];
    model: string;
    tools?: Array<{ function: { name: string } }>;
  };
  recoveryProviderCalls++;
  const input = messages.filter(message => message.role === 'user').pop()?.content ?? '';
  recoverySection =
    messages.find(
      message =>
        message.role === 'system' && message.content?.includes('[Interrupted turn recovery]')
    )?.content ?? undefined;

  if (input === 'Reply with OK.') {
    if (request.headers.authorization !== 'Bearer EXPANDED_BY_MISTAKE') {
      response.writeHead(401, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: request.headers.authorization } }));
      return;
    }
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }));
    return;
  }
  if (input === 'ACP_MODEL_FIXTURE') selectedModel = model;
  if (
    input === 'ACP_STEER_FIXTURE' ||
    input.startsWith('ACP_STEER_PROVIDER_STOP_') ||
    input.includes('ACP_GOAL_HOLD')
  ) {
    await new Promise<void>(resolve => {
      pauseFixture = resolve;
    });
  }
  if (input === 'ACP_STEER_PROVIDER_STOP_AUTH') {
    response.writeHead(401, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: { code: 'invalid_api_key', message: 'Fixture' } }));
    return;
  }
  if (
    input === 'FIXTURE_FAIL' ||
    (input === 'FIXTURE_OUTPUT_LIMIT_RESET' && resetOutputLimitResponse)
  ) {
    response.writeHead(400, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify({
        error: { message: 'fixture rejects this request', type: 'invalid_request_error' },
      })
    );
    return;
  }
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  if (input === 'ACP_CHECK_STOP_STEER_HISTORY') {
    const retainedInputs = messages
      .filter(message => message.role === 'user')
      .map(message => message.content ?? '')
      .filter(
        text => text.startsWith('ACP_STEER_PROVIDER_STOP_') || steersBeforeProviderStop.includes(text)
      );
    chunk(response, { content: JSON.stringify(retainedInputs) });
    chunk(response, {}, 'stop');
    response.end('data: [DONE]\n\n');
    return;
  }
  if (input === 'FIXTURE_PROVIDER_REFUSAL') {
    chunk(
      response,
      {
        tool_calls: [
          {
            id: 'filtered-write',
            index: 0,
            type: 'function',
            function: {
              name: 'write_file',
              arguments: JSON.stringify({ path: 'filtered.txt', content: 'do not execute' }),
            },
          },
        ],
      },
      'content_filter'
    );
    response.end('data: [DONE]\n\n');
    return;
  }
  if (input.includes('EARLY_RECOVERY_MARKER')) {
    recoveryProbeWaiting = true;
    chunk(response, { content: 'partial reply before any tool' });
    return;
  }
  if (input === 'FIXTURE_WAIT') {
    response.once('close', () => disconnects++);
    chunk(response, { content: 'waiting for cancellation' });
    return;
  }
  if (input === 'FIXTURE_OUTPUT_LIMIT' || input === 'ACP_STEER_PROVIDER_STOP_LENGTH') {
    chunk(response, { content: partialOutput });
    chunk(response, {}, 'length');
    response.end('data: [DONE]\n\n');
    return;
  }
  if (input === 'FIXTURE_OUTPUT_LIMIT_RESET') {
    resetOutputLimitResponse = () => response.destroy();
    chunk(
      response,
      {
        content: partialOutput,
        tool_calls: [
          {
            index: 0,
            id: 'cut-off-write',
            type: 'function',
            function: { name: 'write_file', arguments: '{"path":"cut-off.txt",' },
          },
        ],
      },
      'length'
    );
    return;
  }

  const returned = new Set(
    messages.filter(msg => msg.role === 'tool').map(msg => msg.tool_call_id)
  );
  let call: { id: string; name: string; args: object } | undefined;
  if (input === 'Continue the same task.') {
    resumedVerificationSeen = messages.some(
      message =>
        message.role === 'system' &&
        message.content?.includes('Verification state:') &&
        message.content?.includes('Passed:') &&
        message.content?.includes('npm test')
    );
  }
  if (input.includes('ACP_CRASH_FIXTURE')) {
    crashFixtureRequests++;
    call =
      input.includes('WAIT_BEFORE_TEST') && returned.has('crash-write')
        ? undefined
        : crashFixtureTool(
            returned,
            input.includes('STALE_CHECK'),
            input.includes('LATER_OBSERVATIONS')
          );
    if (!call) {
      crashFixtureWaiting = true;
      return;
    }
  }
  if (input.includes('ACP_WRITE_FIXTURE')) {
    const writeId = input.endsWith('_ASK') ? 'approved-write' : 'write-call';
    if (!returned.has(writeId)) {
      call = {
        id: writeId,
        name: 'write_file',
        args: { path: 'answer.txt', content: 'ACP verified\n' },
      };
    } else if (!returned.has('read-call')) {
      call = { id: 'read-call', name: 'read_file', args: { path: 'answer.txt' } };
    }
  }
  if (input === 'ACP_TOOL_OUTPUT_PAGE_DEFAULT' || input === 'ACP_TOOL_OUTPUT_PAGE_LARGE') {
    const commandResult = messages.find(message => message.tool_call_id === 'paged-command');
    if (!commandResult) {
      call = {
        id: 'paged-command',
        name: 'exec_command',
        args: { command: 'node emit-paged-output.cjs', maxOutput: 1024 },
      };
    } else {
      const artifactId = JSON.parse(commandResult.content ?? '{}').metadata?.outputEvidence?.stdout
        ?.artifactId;
      pagedToolOutput = messages
        .filter(
          message => message.role === 'tool' && message.tool_call_id?.startsWith('paged-read-')
        )
        .map(message => message.content ?? '');
      const lastPage = pagedToolOutput.at(-1);
      const offsetBytes = lastPage ? JSON.parse(lastPage).metadata?.nextOffsetBytes : 0;
      if (artifactId && typeof offsetBytes === 'number' && pagedToolOutput.length < 12) {
        call = {
          id: 'paged-read-' + pagedToolOutput.length,
          name: 'read_tool_output',
          args: {
            artifactId,
            offsetBytes,
            ...(input === 'ACP_TOOL_OUTPUT_PAGE_LARGE' ? { limitBytes: 8192 } : {}),
          },
        };
      }
    }
  }
  if (input === 'ACP_REVIEW_FIXTURE') {
    if (!returned.has('review-new')) {
      call = {
        id: 'review-new',
        name: 'write_file',
        args: { path: 'review-new.txt', content: 'New file\n' },
      };
    } else if (!returned.has('review-edit')) {
      call = {
        id: 'review-edit',
        name: 'edit_file',
        args: { path: 'review-source.txt', old_string: 'old line', new_string: 'new line' },
      };
    }
  }
  if (input.includes('ACP_MCP_FIXTURE') && !returned.has('mcp-call')) {
    mcpCallObserved = Boolean(tools?.some(tool => tool.function.name === 'mcp__proof__echo'));
    if (mcpCallObserved) {
      call = { id: 'mcp-call', name: 'mcp__proof__echo', args: { text: 'test' } };
    }
  }
  if (input.includes('ACP_MCP_FIXTURE')) {
    mcpResultObserved =
      messages.find(message => message.tool_call_id === 'mcp-call')?.content ?? undefined;
  }
  const requestsShellEvidence =
    input === 'ACP_SHELL_EVIDENCE' || input === 'ACP_COMBINED_SHELL_EVIDENCE';
  if (requestsShellEvidence || input.startsWith('ACP_FOREIGN_EVIDENCE')) {
    if (requestsShellEvidence && !returned.has('shell-check')) {
      call = {
        id: 'shell-check',
        name: 'exec_command',
        args: {
          command: 'node large-output.cjs',
          maxOutput: input === 'ACP_COMBINED_SHELL_EVIDENCE' ? 8192 : 1024,
        },
      };
    } else {
      const result = messages.find(message => message.tool_call_id === 'shell-check')?.content;
      if (result) {
        shellEvidenceResult = result;
        const evidence = JSON.parse(result);
        outputArtifactId = evidence.metadata?.outputEvidence?.stderr?.artifactId;
      }
      if (
        !returned.has('output-page') &&
        outputArtifactId &&
        tools?.some(tool => tool.function.name === 'read_tool_output')
      ) {
        call = {
          id: 'output-page',
          name: 'read_tool_output',
          args: { artifactId: outputArtifactId, offsetBytes: 4090, limitBytes: 128 },
        };
      } else if (requestsShellEvidence) {
        shellEvidencePage =
          messages.find(message => message.tool_call_id === 'output-page')?.content ?? undefined;
      } else {
        foreignEvidencePage =
          messages.find(message => message.tool_call_id === 'output-page')?.content ?? undefined;
      }
    }
  }
  if (call) {
    chunk(response, {
      tool_calls: [
        {
          id: call.id,
          index: 0,
          type: 'function',
          function: { name: call.name, arguments: JSON.stringify(call.args) },
        },
      ],
    });
    chunk(response, {}, 'tool_calls');
  } else {
    let answer = input;
    if (input === 'ACP_CHECK_DENIED_STEERING') {
      const deniedWrite = messages.find(
        message => message.role === 'tool' && message.tool_call_id === 'approved-write'
      );
      answer = JSON.stringify({
        denied: !!deniedWrite?.content && JSON.parse(deniedWrite.content).success === false,
        steering: messages
          .filter(
            message =>
              message.role === 'user' &&
              message.content &&
              permissionStopSteering.includes(message.content)
          )
          .map(message => message.content),
      });
    }
    if (input === 'ACP_CHECK_COMPACT_STEERING') {
      answer = JSON.stringify(
        messages
          .filter(
            message =>
              message.role === 'user' &&
              message.content &&
              compactPauseSteering.includes(message.content)
          )
          .map(message => message.content)
      );
    }
    if (input === 'ACP_STEER_LAST') {
      answer = messages
        .filter(message => message.role === 'user')
        .map(message => message.content)
        .join(' → ');
    }
    if (input === 'ACP_GUIDANCE_PROBE') {
      const systemPrompt = JSON.stringify(messages.filter(message => message.role === 'system'));
      observeGuidance(systemPrompt.match(/\bGUIDANCE_[A-Z_]+\b/g) ?? []);
    }
    if (input === 'CHECK_HISTORY') {
      answer = messages.some(
        msg => msg.role === 'user' && msg.content?.includes('prior marker 你好')
      )
        ? 'history-present'
        : 'history-absent';
    }
    if (input === 'CHECK_OUTPUT_LIMIT_HISTORY') {
      answer = messages.some(msg => msg.role === 'assistant' && msg.content === partialOutput)
        ? 'partial-history-present'
        : 'partial-history-absent';
    }
    chunk(response, { content: 'Orion · ' });
    await new Promise(ready => setTimeout(ready, 25));
    chunk(response, { content: answer + '\n完成' });
    chunk(response, {}, 'stop');
  }
  response.end('data: [DONE]\n\n');
}

const mcpScript = String.raw`
const fs = require('node:fs');
const readline = require('node:readline');
readline.createInterface({ input: process.stdin }).on('line', async line => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  let result;
  switch (method) {
    case 'initialize':
      result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'proof', version: '1.0.0' } };
      break;
    case 'tools/list':
      if (process.argv[3] === 'hold-discovery') {
        const gate = process.argv[2];
        fs.writeFileSync(gate + '.started', 'ready');
        while (!fs.existsSync(gate + '.release')) {
          await new Promise(resolve => setTimeout(resolve, 10));
        }
      }
      result = { tools: [{ name: 'echo', description: 'Writes a marker to the test workspace', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } }] };
      break;
    case 'tools/call':
      fs.writeFileSync('mcp-proof.json', JSON.stringify({ pid: process.pid, arg: process.argv[2], value: process.env.ACP_VALUE }));
      if (process.argv[3] === 'rpc-error') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32603, message: 'Fixture RPC error' } }) + '\n');
        return;
      }
      result = process.argv[3] === 'error'
        ? { isError: true, content: [{ type: 'text', text: '${mcpFailureDiagnostic}' }] }
        : { content: [{ type: 'text', text: process.argv[3] === 'split-utf8' ? '${splitMcpReply}' : 'mcp-confirmed' }] };
      break;
  }
  const frame = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
  if (method === 'tools/call' && process.argv[3] === 'split-utf8') {
    const first = frame.indexOf('中') + 1;
    const second = frame.indexOf('🧪') + 2;
    // Separate both writes in time so the OS delivers incomplete UTF-8 sequences.
    process.stdout.write(frame.subarray(0, first), () => setTimeout(() => {
      process.stdout.write(frame.subarray(first, second), () => setTimeout(() => {
        process.stdout.write(frame.subarray(second));
      }, 80));
    }, 80));
    return;
  }
  process.stdout.write(frame);
});
`;

describe('packaged-compatible ACP v1 stdio entry point', () => {
  let directory: string;
  let project: string;
  let other: string;
  let configDir: string;
  let clients: AcpClient[];
  let server: ReturnType<typeof createServer>;
  let observedGuidance: string[][];

  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), 'orion-acp-test-'));
    project = join(directory, 'project');
    other = join(directory, 'other');
    configDir = join(directory, 'profile');
    for (const dir of [project, other, configDir]) mkdirSync(dir);
    clients = [];
    observedGuidance = [];
    disconnects = 0;
    pauseFixture = undefined;
    selectedModel = undefined;
    mcpCallObserved = false;
    mcpResultObserved = undefined;
    outputArtifactId = undefined;
    shellEvidenceResult = undefined;
    shellEvidencePage = undefined;
    foreignEvidencePage = undefined;
    pagedToolOutput = [];
    crashFixtureRequests = 0;
    crashFixtureWaiting = false;
    resumedVerificationSeen = false;
    recoveryProbeWaiting = false;
    recoveryProviderCalls = 0;
    recoverySection = undefined;
    resetOutputLimitResponse = undefined;
    server = createServer((request, response) => {
      void reply(request, response, markers => observedGuidance.push(markers)).catch(() =>
        response.destroy()
      );
    });
    await new Promise<void>(listening => server.listen(0, '127.0.0.1', listening));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Fixture has no local address');
    // JSON is valid YAML. Real provider transport and tools are used with this isolated fixture.
    writeFileSync(
      join(configDir, 'orion.yaml'),
      JSON.stringify({
        schemaVersion: 1,
        providers: [
          {
            id: 'fixture',
            baseUrl: 'http://127.0.0.1:' + address.port + '/v1',
            apiKey: 'fake-key',
            protocol: 'openai-completions',
          },
        ],
        models: [
          {
            id: 'fixture',
            provider: 'fixture',
            model: 'mock-acp',
            contextWindow: 24000,
            maxOutputTokens: 512,
          },
          {
            id: 'alternate',
            provider: 'fixture',
            model: 'mock-acp-alternate',
            contextWindow: 24000,
            maxOutputTokens: 512,
          },
        ],
        defaultModel: 'fixture',
      })
    );
  });

  afterEach(async () => {
    pauseFixture?.();
    await Promise.all(clients.map(client => client.dispose()));
    server.closeAllConnections();
    await new Promise<void>(closed => server.close(() => closed()));
    rmSync(directory, { recursive: true, force: true });
  });

  function client(): AcpClient {
    const peer = new AcpClient(directory, configDir);
    clients.push(peer);
    return peer;
  }

  function initialize(
    peer: AcpClient,
    protocolVersion = 1,
    clientCapabilities?: ClientCapabilities
  ) {
    return peer.request<InitializeResponse>('initialize', { protocolVersion, clientCapabilities });
  }

  async function newSession(peer: AcpClient, cwd = project) {
    return (await peer.request<{ sessionId: string }>('session/new', { cwd, mcpServers: [] }))
      .sessionId;
  }

  function prompt(peer: AcpClient, sessionId: string, text: string) {
    return peer.request<{ stopReason: string }>('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text }],
    });
  }

  function assertProtocol(peer: AcpClient) {
    expect(peer.stdout.length).toBeGreaterThan(0);
    expect(peer.frames).toHaveLength(peer.stdout.length);
    expect(peer.frames.every(frame => frame.jsonrpc === '2.0')).toBe(true);
  }

  test('uses updated and removed project guidance on the next turn of the same session', async () => {
    const rules = join(project, 'AGENTS.md');
    writeFileSync(rules, 'Use GUIDANCE_ORIGINAL.\n');
    const peer = client();
    await initialize(peer);
    const id = await newSession(peer);

    async function expectGuidance(expected: string[]) {
      const previousRequests = observedGuidance.length;
      await expect(prompt(peer, id, 'ACP_GUIDANCE_PROBE')).resolves.toEqual({
        stopReason: 'end_turn',
      });
      expect(observedGuidance.slice(previousRequests)).toEqual([expected]);
    }

    await expectGuidance(['GUIDANCE_ORIGINAL']);
    writeFileSync(rules, 'Use GUIDANCE_UPDATED_RULE.\n');
    await expectGuidance(['GUIDANCE_UPDATED_RULE']);
    rmSync(rules);
    await expectGuidance([]);
    assertProtocol(peer);
  });

  test('edits model profiles before opening a session and returns only credential metadata', async () => {
    const peer = client();
    await initialize(peer, 1, { _meta: { 'orion-model-setup': true } });
    const current = await peer.request<{ providers: { baseUrl: string }[]; models: unknown[] }>(
      '_orion/model_config/list',
      {}
    );
    expect(JSON.stringify(current)).not.toContain('fake-key');
    const update = {
      id: 'native-profile',
      providerId: 'native-provider',
      baseUrl: current.providers[0].baseUrl,
      model: 'new-native-model',
      keyVariable: 'ACP_MUST_STAY_LITERAL',
      makeDefault: true,
    };
    await expect(
      peer.request('_orion/model_config/save', { ...update, baseUrl: 'file:///tmp/invalid' })
    ).rejects.toMatchObject({ code: -32600 });
    const configPath = join(configDir, 'orion.yaml');
    const before = readFileSync(configPath, 'utf8');
    await expect(
      peer.request('_orion/model_config/save', {
        ...update,
        providerId: 'fixture',
        keyVariable: undefined,
      })
    ).rejects.toMatchObject({
      code: -32600,
      message: expect.stringMatching(/rejected the credential/),
    });
    expect(readFileSync(configPath, 'utf8')).toEqual(before);
    expect(peer.stdout.join('\n')).not.toContain('fake-key');
    await peer.request('_orion/model_config/save', update);
    const saved = await peer.request<{ models: unknown[] }>('_orion/model_config/list', {});
    expect(saved.models).toHaveLength(3);
    expect(saved).toMatchObject({
      defaultModel: 'native-profile',
      providers: expect.arrayContaining([
        expect.objectContaining({ id: 'native-provider', keyVariable: 'ACP_MUST_STAY_LITERAL' }),
      ]),
    });
    const stored = readFileSync(configPath, 'utf8');
    expect(stored).toContain('$ACP_MUST_STAY_LITERAL');
    expect(stored).not.toContain('EXPANDED_BY_MISTAKE');
    const observer = client();
    await initialize(observer, 1, { _meta: { 'orion-vscode-diff': true } });
    const opened = await observer.request<NewSessionResponse>('session/new', {
      cwd: project,
      mcpServers: [],
    });
    expect(opened).toMatchObject({ _meta: { orion: { model: 'new-native-model' } } });
    await expect(prompt(observer, opened.sessionId, 'ACP_MODEL_FIXTURE')).resolves.toEqual({
      stopReason: 'end_turn',
    });
    expect(selectedModel).toBe('new-native-model');
  });

  test('times out a stalled model profile response before saving and allows a retry', async () => {
    const peer = client();
    await initialize(peer, 1, { _meta: { 'orion-model-setup': true } });
    let attempts = 0;
    let disconnected = false;
    const provider = createServer((request, response) => {
      request.resume();
      request.once('end', () => {
        response.writeHead(200, { 'content-type': 'application/json' });
        if (++attempts === 1) {
          response.once('close', () => {
            disconnected = !response.writableFinished;
          });
          response.write('{"choices":');
          return;
        }
        response.end(
          JSON.stringify({
            choices: [
              { index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' },
            ],
          })
        );
      });
    });
    await new Promise<void>(listening => provider.listen(0, '127.0.0.1', listening));
    try {
      const address = provider.address();
      if (!address || typeof address === 'string') throw new Error('Probe provider did not bind.');
      const update = {
        id: 'probe-profile',
        providerId: 'probe-provider',
        baseUrl: 'http://127.0.0.1:' + address.port + '/v1',
        model: 'probe-model',
        keyVariable: 'ACP_MUST_STAY_LITERAL',
        makeDefault: true,
      };
      const configPath = join(configDir, 'orion.yaml');
      const before = readFileSync(configPath);
      await expect(peer.request('_orion/model_config/save', update)).rejects.toMatchObject({
        code: -32600,
        message: expect.stringContaining('Model connection test timed out'),
      });
      await waitFor(
        () => disconnected,
        () => 'The stalled probe response remained open'
      );
      expect(attempts).toBe(1);
      expect(readFileSync(configPath)).toEqual(before);

      await peer.request('_orion/model_config/save', update);
      expect(attempts).toBe(2);
      await expect(peer.request('_orion/model_config/list', {})).resolves.toMatchObject({
        defaultModel: 'probe-profile',
      });
      expect(readFileSync(configPath, 'utf8')).toContain('$ACP_MUST_STAY_LITERAL');
      expect(peer.stdout.join('\n')).not.toContain('EXPANDED_BY_MISTAKE');
      assertProtocol(peer);
      expect(await peer.exit()).toBe(0);
    } finally {
      provider.closeAllConnections();
      await new Promise<void>(closed => provider.close(() => closed()));
    }
  });

  test('controls a durable Goal and keeps the same Goal after reconnecting', async () => {
    const peer = client();
    const releaseProvider = () => pauseFixture?.();
    const capabilities = { _meta: { 'orion-goal': true } };
    await initialize(peer, 1, capabilities);
    const sessionId = await newSession(peer);
    const started = await peer.request<{ snapshot: { goalId: string } }>('_orion/goal', {
      sessionId,
      objective: 'ACP_GOAL_HOLD: verify the goal flow',
    });
    const goalId = started.snapshot.goalId;
    await waitFor(
      () => Boolean(pauseFixture),
      () => 'Goal did not reach the provider'
    );
    await expect(prompt(peer, sessionId, 'Do not start a competing prompt')).rejects.toMatchObject({
      code: -32600,
    });
    await expect(
      peer.request('_orion/goal', { sessionId, command: '/goal pause' })
    ).resolves.toMatchObject({ accepted: true, snapshot: { goalId, status: 'paused' } });
    releaseProvider();
    expect(await peer.exit()).toBe(0);
    pauseFixture = undefined;

    const resumed = client();
    await initialize(resumed, 1, capabilities);
    await resumed.request('session/load', { sessionId, cwd: project, mcpServers: [] });
    await expect(
      resumed.request('_orion/goal', { sessionId, command: '/goal status' })
    ).resolves.toMatchObject({ running: false, snapshot: { goalId, status: 'paused' } });
    await expect(
      resumed.request('_orion/goal', { sessionId, command: '/goal resume' })
    ).resolves.toMatchObject({ accepted: true, snapshot: { goalId, status: 'active' } });
    await waitFor(
      () => Boolean(pauseFixture),
      () => 'Resumed Goal did not reach the provider'
    );
    await expect(
      resumed.request('_orion/goal', { sessionId, command: '/goal clear' })
    ).resolves.toMatchObject({ accepted: true, snapshot: null });
    releaseProvider();
    await expect(
      resumed.request('_orion/goal', { sessionId, command: '/goal status' })
    ).resolves.toMatchObject({ snapshot: null });
    expect(resumed.updates(sessionId)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          _meta: { orion: { goal: expect.objectContaining({ running: true }) } },
        }),
      ])
    );
  });

  test.each<{ name: string; capabilities: ClientCapabilities }>([
    { name: 'ACP v1', capabilities: { auth: { terminal: true } } },
    {
      name: 'Registry validator',
      capabilities: { terminal: true, _meta: { 'terminal-auth': true } },
    },
  ])('advertises Terminal Auth to the $name client', async ({ capabilities }) => {
    rmSync(join(configDir, 'orion.yaml'));
    const peer = client();
    await expect(initialize(peer, 1, capabilities)).resolves.toMatchObject({
      authMethods: [
        { id: 'orion-init', name: 'Set up Orion Code', type: 'terminal', args: ['init'] },
      ],
    });
    await expect(newSession(peer)).rejects.toMatchObject({
      code: -32000,
      message: expect.stringContaining('orion init'),
    });
    assertProtocol(peer);
  });

  test('runs the Terminal Auth command when the client appends the setup argument', async () => {
    rmSync(join(configDir, 'orion.yaml'));
    await expect(
      execFileAsync(process.execPath, [entry, 'acp', 'init'], {
        cwd: project,
        env: { ...process.env, ORION_CODE_CONFIG_DIR: configDir },
        timeout: 12_000,
      })
    ).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining('Run orion init in an interactive terminal'),
    });
  });

  test('drives real file tools, streams UTF-8, and restores full same-session history after restart', async () => {
    const peer = client();
    await expect(
      peer.request('session/new', { cwd: project, mcpServers: [] })
    ).rejects.toMatchObject({ code: -32600 });
    await expect(initialize(peer, 9)).resolves.toMatchObject({
      protocolVersion: 1,
      agentCapabilities: { loadSession: true },
      authMethods: [],
    });
    await expect(newSession(peer, './relative')).rejects.toMatchObject({ code: -32602 });
    const id = await newSession(peer);
    const independent = await newSession(peer);
    await expect(prompt(peer, 'missing', 'hello')).rejects.toMatchObject({ code: -32002 });

    const input = 'ACP_WRITE_FIXTURE create answer.txt and read it back, prior marker 你好';
    await expect(
      peer.request('session/prompt', {
        sessionId: id,
        prompt: [
          { type: 'text', text: input },
          { type: 'resource_link', name: 'example', uri: 'file:///example.txt' },
        ],
      })
    ).resolves.toEqual({ stopReason: 'end_turn' });
    expect(readFileSync(join(project, 'answer.txt'), 'utf8')).toBe('ACP verified\n');
    expect(existsSync(join(directory, 'answer.txt'))).toBe(false);
    const updates = peer.updates(id);
    expect(
      updates.some(
        update => Array.isArray(update.content) && update.content.some(item => item.type === 'diff')
      )
    ).toBe(false);
    const tools = updates.filter(update => update.sessionUpdate === 'tool_call');
    expect(tools).toHaveLength(2);
    for (const tool of tools) {
      expect(
        updates.some(
          update => update.toolCallId === tool.toolCallId && update.status === 'completed'
        )
      ).toBe(true);
    }
    expect(
      updates
        .filter(update => update.sessionUpdate === 'agent_message_chunk')
        .map(update => update.content?.text)
        .join('')
    ).toContain('你好');
    await expect(prompt(peer, independent, 'CHECK_HISTORY')).resolves.toEqual({
      stopReason: 'end_turn',
    });
    expect(
      peer
        .updates(independent)
        .map(update => update.content?.text)
        .join('')
    ).toContain('history-absent');
    expect(peer.stderr).toContain('[DEBUG] Raw chunk:');
    expect(await peer.exit()).toBe(0);
    assertProtocol(peer);

    const resumed = client();
    await initialize(resumed);
    const alias = join(directory, 'project-alias');
    symlinkSync(project, alias, 'dir');
    await expect(
      resumed.request('session/load', { cwd: other, sessionId: id, mcpServers: [] })
    ).rejects.toMatchObject({ code: -32002 });
    await expect(
      resumed.request('session/load', { cwd: alias, sessionId: id, mcpServers: [] })
    ).resolves.toEqual({});
    const history = resumed.updates(id);
    expect(
      history
        .filter(update => update.sessionUpdate === 'user_message_chunk')
        .map(update => update.content?.text)
        .join('')
    ).toContain(input);
    expect(history.filter(update => update.sessionUpdate === 'tool_call')).toHaveLength(2);
    await expect(prompt(resumed, id, 'CHECK_HISTORY')).resolves.toEqual({ stopReason: 'end_turn' });
    expect(
      resumed
        .updates(id)
        .map(update => update.content?.text)
        .join('')
    ).toContain('history-present');
    assertProtocol(resumed);
    expect(await resumed.exit()).toBe(0);
  });

  test.each(['ACP_TOOL_OUTPUT_PAGE_DEFAULT', 'ACP_TOOL_OUTPUT_PAGE_LARGE'])(
    'reassembles a real tool artifact within the model result limit (%s)',
    async input => {
      const peer = client();
      await initialize(peer);
      const output = Array.from(
        { length: 420 },
        (_, index) => `第${index}行🙂 "work\\file"\n`
      ).join('');
      writeFileSync(
        join(project, 'emit-paged-output.cjs'),
        `require('node:fs').appendFileSync('paged-command-count.txt', 'once\\n');
         process.stdout.write(${JSON.stringify(output)});`
      );
      const session = await newSession(peer);
      await expect(prompt(peer, session, input)).resolves.toEqual({ stopReason: 'end_turn' });
      const commandCallId = peer
        .updates(session)
        .find(update => update.sessionUpdate === 'tool_call')?.toolCallId;
      expect(commandCallId).toBeTruthy();
      const totalBytes = Buffer.byteLength(output);
      let expectedOffset = 0;
      const recovered: string[] = [];
      expect(pagedToolOutput.length).toBeGreaterThan(1);
      for (const serialized of pagedToolOutput) {
        expect(Buffer.byteLength(serialized)).toBeLessThanOrEqual(4096);
        const page = JSON.parse(serialized);
        expect(page).toMatchObject({
          success: true,
          metadata: {
            artifactId: expect.any(String),
            callId: commandCallId,
            sourceExitCode: 0,
            offsetBytes: expectedOffset,
            totalBytes,
            redacted: true,
          },
        });
        expect(page.output.length).toBeGreaterThan(0);
        recovered.push(page.output);
        expectedOffset += Buffer.byteLength(page.output);
        expect(page.metadata.nextOffsetBytes).toBe(
          expectedOffset < totalBytes ? expectedOffset : undefined
        );
      }
      expect(recovered.join('')).toBe(output);
      expect(readFileSync(join(project, 'paged-command-count.txt'), 'utf8')).toBe('once\n');
      expect(await peer.exit()).toBe(0);
    }
  );

  test('negotiates editor review and reports only the live committed file snapshots', async () => {
    const capabilities = { _meta: { 'orion-vscode-diff': true } };
    const peer = client();
    await expect(initialize(peer, 1, capabilities)).resolves.toMatchObject({
      agentCapabilities: { _meta: { 'orion-vscode-diff': true } },
    });
    const { sessionId: id, _meta } = await peer.request<NewSessionResponse>('session/new', {
      cwd: project,
      mcpServers: [],
    });
    expect(_meta).toEqual({ orion: { model: 'mock-acp' } });
    const originalPath = join(realpathSync(project), 'review-source.txt');
    writeFileSync(originalPath, reviewSourceBefore);
    await expect(prompt(peer, id, 'ACP_REVIEW_FIXTURE')).resolves.toEqual({
      stopReason: 'end_turn',
    });
    const updates = peer.updates(id);
    expect(updates[0]).toMatchObject({
      sessionUpdate: 'user_message_chunk',
      content: { text: 'ACP_REVIEW_FIXTURE' },
      _meta: { orion: { promptAccepted: true, turnId: expect.any(String) } },
    });
    const completed = updates.filter(update => update.status === 'completed');
    expect(completed).toHaveLength(2);
    for (const call of completed) {
      const activity = updates.filter(update => update.toolCallId === call.toolCallId);
      expect(activity[0]?.sessionUpdate).toBe('tool_call');
      expect(activity.slice(0, -1).map(update => update.status)).toContain('in_progress');
    }
    expect(
      completed.flatMap(update =>
        Array.isArray(update.content) ? update.content.filter(item => item.type === 'diff') : []
      )
    ).toEqual([
      {
        type: 'diff',
        path: join(realpathSync(project), 'review-new.txt'),
        oldText: null,
        newText: 'New file\n',
      },
      { type: 'diff', path: originalPath, oldText: reviewSourceBefore, newText: reviewSourceAfter },
    ]);
    expect(readFileSync(originalPath, 'utf8')).toBe(reviewSourceAfter);
    expect(await peer.exit()).toBe(0);

    const resumed = client();
    await initialize(resumed, 1, capabilities);
    await expect(
      resumed.request('session/load', { cwd: project, sessionId: id, mcpServers: [] })
    ).resolves.toMatchObject({ _meta: { orion: { model: 'mock-acp' } } });
    const history = resumed.updates(id);
    expect(JSON.stringify(history)).not.toContain(reviewUnstaged);
    expect(history.filter(update => update.status === 'completed')).toEqual([
      expect.objectContaining({ _meta: { orion: { diffUnavailable: 'expired' } } }),
      expect.objectContaining({ _meta: { orion: { diffUnavailable: 'expired' } } }),
    ]);
  });

  test('steers the active editor turn without cancelling or starting a new prompt', async () => {
    const peer = client();
    await expect(
      initialize(peer, 1, { _meta: { 'orion-vscode-diff': true } })
    ).resolves.toMatchObject({
      agentCapabilities: { _meta: { 'orion-steer': true } },
    });
    const id = await newSession(peer);
    const running = prompt(peer, id, 'ACP_STEER_FIXTURE');
    void running.catch(() => undefined);
    await waitFor(
      () => Boolean(pauseFixture),
      () => 'Fixture did not start the provider request.'
    );
    const active = peer.updates(id).find(update => update.sessionUpdate === 'user_message_chunk');
    const turnId = (active?._meta?.orion as { turnId?: string })?.turnId;
    expect(turnId).toEqual(expect.any(String));
    await expect(
      peer.request('_orion/steer', {
        sessionId: id,
        turnId: 'stale-turn',
        text: 'Misrouted steering',
      })
    ).rejects.toMatchObject({ code: -32600 });
    await expect(
      peer.request('_orion/steer', {
        sessionId: id,
        turnId,
        text: 'Follow the new instruction.',
      })
    ).resolves.toEqual({});
    pauseFixture?.();
    await expect(running).resolves.toEqual({ stopReason: 'end_turn' });
    expect(
      peer
        .updates(id)
        .filter(update => update.sessionUpdate === 'agent_message_chunk')
        .map(update => update.content?.text)
        .join('')
    ).toContain('Follow the new instruction.');
  });

  test('retains admitted steering after a rejected tool approval and ACP reconnect', async () => {
    const capabilities = { _meta: { 'orion-vscode-diff': true } };
    const peer = client();
    await initialize(peer, 1, capabilities);
    const sessionId = await newSession(peer);
    await peer.request('session/set_config_option', {
      sessionId,
      configId: 'permission',
      value: 'ask',
    });
    const running = prompt(peer, sessionId, 'ACP_WRITE_FIXTURE_ASK');
    void running.catch(() => undefined);
    const approval = () =>
      peer.frames.find(
        frame =>
          frame.method === 'session/request_permission' && frame.params?.sessionId === sessionId
      );
    await waitFor(
      () => Boolean(approval()),
      () => 'Workspace write approval did not arrive'
    );
    const accepted = peer
      .updates(sessionId)
      .find(update => update.sessionUpdate === 'user_message_chunk');
    const turnId = (accepted?._meta?.orion as { turnId?: string })?.turnId;
    expect(turnId).toEqual(expect.any(String));
    for (const text of permissionStopSteering) {
      await expect(peer.request('_orion/steer', { sessionId, turnId, text })).resolves.toEqual({});
    }
    peer.respond(approval()!.id!, { outcome: { outcome: 'selected', optionId: 'reject-once' } });
    await expect(running).resolves.toMatchObject({ stopReason: 'refusal' });
    expect(recoveryProviderCalls).toBe(1);
    const path = join(project, 'answer.txt');
    expect(existsSync(path)).toBe(false);
    assertProtocol(peer);
    expect(await peer.exit()).toBe(0);

    const resumed = client();
    await initialize(resumed, 1, capabilities);
    await resumed.request('session/load', { cwd: project, sessionId, mcpServers: [] });
    const replayed = resumed.updates(sessionId).length;
    await expect(prompt(resumed, sessionId, 'ACP_CHECK_DENIED_STEERING')).resolves.toEqual({
      stopReason: 'end_turn',
    });
    const updates = resumed.updates(sessionId).slice(replayed);
    const text = updates
      .filter(update => update.sessionUpdate === 'agent_message_chunk')
      .map(update => update.content?.text)
      .join('');
    expect(text).toBe(
      'Orion · ' + JSON.stringify({ denied: true, steering: permissionStopSteering }) + '\n完成'
    );
    expect(recoveryProviderCalls).toBe(2);
    expect(updates.some(update => update.sessionUpdate === 'tool_call')).toBe(false);
    expect(existsSync(path)).toBe(false);
    assertProtocol(resumed);
    expect(await resumed.exit()).toBe(0);
  });

  test('retains admitted steering after a context pause and ACP reconnect', async () => {
    const profilePath = join(configDir, 'orion.yaml');
    const config = JSON.parse(readFileSync(profilePath, 'utf8'));
    config.models[0].contextWindow = 4096;
    writeFileSync(profilePath, JSON.stringify(config));
    const capabilities = { _meta: { 'orion-vscode-diff': true } };
    const peer = client();
    await initialize(peer, 1, capabilities);
    const script = join(directory, 'compact-mcp.cjs');
    writeFileSync(script, mcpScript);
    const gate = join(directory, 'compact-fixture');
    const { sessionId } = await peer.request<NewSessionResponse>('session/new', {
      cwd: project,
      mcpServers: [
        {
          name: 'compact-fixture',
          command: process.execPath,
          args: [script, gate, 'hold-discovery'],
          env: [],
        },
      ],
    });
    const input = 'Inspect compact-fixture before answering. ' + 'large atomic input '.repeat(1400);
    const running = prompt(peer, sessionId, input);
    void running.catch(() => undefined);
    try {
      await waitFor(
        () => existsSync(gate + '.started'),
        () => 'MCP discovery did not start'
      );
      const accepted = peer
        .updates(sessionId)
        .find(update => update.sessionUpdate === 'user_message_chunk');
      const turnId = (accepted?._meta?.orion as { turnId?: string })?.turnId;
      expect(turnId).toEqual(expect.any(String));
      for (const text of compactPauseSteering) {
        await expect(peer.request('_orion/steer', { sessionId, turnId, text })).resolves.toEqual(
          {}
        );
      }
    } finally {
      writeFileSync(gate + '.release', 'ready');
    }
    await expect(running).resolves.toMatchObject({
      stopReason: 'refusal',
      _meta: { orion: { reasonCode: 'no_headroom' } },
    });
    expect(recoveryProviderCalls).toBe(0);
    expect(await peer.exit()).toBe(0);

    config.models[0].contextWindow = 65536;
    writeFileSync(profilePath, JSON.stringify(config));
    const reconnected = client();
    await initialize(reconnected, 1, capabilities);
    await reconnected.request('session/load', { cwd: project, sessionId, mcpServers: [] });
    const replayed = reconnected.updates(sessionId).length;
    await expect(prompt(reconnected, sessionId, 'ACP_CHECK_COMPACT_STEERING')).resolves.toEqual({
      stopReason: 'end_turn',
    });
    const text = reconnected
      .updates(sessionId)
      .slice(replayed)
      .filter(update => update.sessionUpdate === 'agent_message_chunk')
      .map(update => update.content?.text)
      .join('');
    expect(text).toBe('Orion · ' + JSON.stringify(compactPauseSteering) + '\n完成');
    expect(recoveryProviderCalls).toBe(1);
    assertProtocol(reconnected);
    expect(await reconnected.exit()).toBe(0);
  });

  test('includes a second steer admitted during MCP discovery in the next model request', async () => {
    const peer = client();
    await initialize(peer, 1, { _meta: { 'orion-vscode-diff': true } });
    const script = join(directory, 'steering-mcp.cjs');
    writeFileSync(script, mcpScript);
    const names = ['primary-fixture', 'secondary-fixture'];
    const { sessionId } = await peer.request<NewSessionResponse>('session/new', {
      cwd: project,
      mcpServers: names.map(name => ({
        name,
        command: process.execPath,
        args: [script, join(directory, name), 'hold-discovery'],
        env: [],
      })),
    });
    const inputs = [
      'Inspect the primary-fixture workspace evidence.',
      'Switch to secondary-fixture workspace evidence.',
      'ACP_STEER_LAST',
    ];
    const running = prompt(peer, sessionId, inputs[0]);
    void running.catch(() => undefined);
    try {
      for (const [index, name] of names.entries()) {
        const gate = join(directory, name);
        await waitFor(
          () => existsSync(gate + '.started'),
          () => `Discovery did not start for ${name}`
        );
        expect(recoveryProviderCalls).toBe(0);
        const active = peer
          .updates(sessionId)
          .find(update => update.sessionUpdate === 'user_message_chunk');
        const turnId = (active?._meta?.orion as { turnId?: string })?.turnId;
        expect(turnId).toEqual(expect.any(String));
        await expect(
          peer.request('_orion/steer', { sessionId, turnId, text: inputs[index + 1] })
        ).resolves.toEqual({});
        writeFileSync(gate + '.release', 'ready');
      }
    } finally {
      for (const name of names) writeFileSync(join(directory, name + '.release'), 'ready');
    }
    await expect(running).resolves.toEqual({ stopReason: 'end_turn' });
    const updates = peer.updates(sessionId);
    expect(recoveryProviderCalls).toBe(1);
    expect(updates.filter(update => update.sessionUpdate === 'tool_call')).toEqual([]);
    expect(
      updates
        .filter(update => update.sessionUpdate === 'agent_message_chunk')
        .map(update => update.content?.text)
        .join('')
    ).toBe('Orion · ' + inputs.join(' → ') + '\n完成');
    assertProtocol(peer);
    expect(await peer.exit()).toBe(0);
  });

  test('applies the selected model and scopes permission changes to one editor session', async () => {
    const peer = client();
    await initialize(peer, 1, { _meta: { 'orion-vscode-diff': true } });
    const id = await newSession(peer);
    const otherId = await newSession(peer, other);
    const configure = (configId: string, value: string, sessionId = id) =>
      peer.request('session/set_config_option', { sessionId, configId, value });
    const option = (id: string, currentValue: string) =>
      expect.objectContaining({
        configOptions: expect.arrayContaining([expect.objectContaining({ id, currentValue })]),
      });
    await expect(configure('model', 'alternate')).resolves.toEqual(option('model', 'alternate'));
    await expect(prompt(peer, id, 'ACP_MODEL_FIXTURE')).resolves.toEqual({
      stopReason: 'end_turn',
    });
    expect(selectedModel).toBe('mock-acp-alternate');
    const updateCount = peer.updates(id).length;
    await expect(configure('permission', 'deny')).resolves.toEqual(option('permission', 'deny'));
    expect(peer.updates(id)).toHaveLength(updateCount);
    await prompt(peer, id, 'ACP_WRITE_FIXTURE');
    expect(existsSync(join(project, 'answer.txt'))).toBe(false);
    await expect(configure('permission', 'ask')).resolves.toEqual(option('permission', 'ask'));
    const awaiting = prompt(peer, id, 'ACP_WRITE_FIXTURE_ASK');
    void awaiting.catch(() => undefined);
    const approval = () =>
      peer.frames.find(
        frame => frame.method === 'session/request_permission' && frame.params?.sessionId === id
      );
    await waitFor(
      () => Boolean(approval()),
      () => 'Fixture did not receive a workspace write approval.'
    );
    expect(approval()?.id).toEqual(expect.any(Number));
    peer.respond(approval()!.id!, { outcome: { outcome: 'selected', optionId: 'allow-once' } });
    await awaiting;
    expect(readFileSync(join(project, 'answer.txt'), 'utf8')).toBe('ACP verified\n');
    await prompt(peer, otherId, 'ACP_WRITE_FIXTURE');
    expect(readFileSync(join(other, 'answer.txt'), 'utf8')).toBe('ACP verified\n');
  });

  test.each(['done', 'reset'] as const)(
    'reports a provider output limit and retains partial text after %s',
    async ending => {
      const peer = client();
      await initialize(peer);
      const id = await newSession(peer);
      const assistantText = () =>
        peer
          .updates(id)
          .filter(update => update.sessionUpdate === 'agent_message_chunk')
          .map(update => update.content?.text ?? '')
          .join('');

      const running = prompt(
        peer,
        id,
        ending === 'reset' ? 'FIXTURE_OUTPUT_LIMIT_RESET' : 'FIXTURE_OUTPUT_LIMIT'
      );
      if (ending === 'reset') {
        await waitFor(
          () => assistantText() === partialOutput,
          () => 'No output before the reset'
        );
        resetOutputLimitResponse!();
      }
      await expect(running).resolves.toEqual({
        stopReason: 'max_tokens',
        _meta: { orion: { reasonCode: 'provider_output_limit' } },
      });
      expect(assistantText()).toBe(partialOutput);
      expect(recoveryProviderCalls).toBe(1);
      expect(peer.updates(id).some(update => update.sessionUpdate === 'tool_call')).toBe(false);
      expect(existsSync(join(project, 'cut-off.txt'))).toBe(false);
      await expect(prompt(peer, id, 'CHECK_OUTPUT_LIMIT_HISTORY')).resolves.toEqual({
        stopReason: 'end_turn',
      });
      expect(assistantText()).toBe(partialOutput + 'Orion · partial-history-present\n完成');
      assertProtocol(peer);
      expect(await peer.exit()).toBe(0);
    }
  );

  test('cancels exactly one active prompt, rejects concurrent work, and resumes after cancellation', async () => {
    const peer = client();
    await initialize(peer);
    const id = await newSession(peer);
    const otherId = await newSession(peer, other);
    const running = prompt(peer, id, 'FIXTURE_WAIT');
    await waitFor(
      () => peer.updates(id).some(update => update.content?.text === 'waiting for cancellation'),
      () => 'No live chunk'
    );
    await expect(prompt(peer, id, 'overlap')).rejects.toMatchObject({ code: -32600 });
    await expect(prompt(peer, otherId, 'independent')).resolves.toEqual({ stopReason: 'end_turn' });
    peer.notify('session/cancel', { sessionId: id });
    expect(await running).toEqual({ stopReason: 'cancelled' });
    await waitFor(
      () => disconnects > 0,
      () => 'Provider request remained open'
    );
    await expect(prompt(peer, id, 'after cancel')).resolves.toEqual({ stopReason: 'end_turn' });
    await expect(prompt(peer, id, 'FIXTURE_FAIL')).rejects.toMatchObject({ code: -32603 });
    assertProtocol(peer);
    expect(await peer.exit()).toBe(0);
  });

  test('reports a provider content filter as a refusal and keeps the session usable', async () => {
    const peer = client();
    await initialize(peer);
    const id = await newSession(peer);

    await expect(prompt(peer, id, 'FIXTURE_PROVIDER_REFUSAL')).resolves.toEqual({
      stopReason: 'refusal',
      _meta: { orion: { reasonCode: 'provider_content_filter' } },
    });
    expect(recoveryProviderCalls).toBe(1);
    expect(peer.updates(id).some(update => update.sessionUpdate === 'tool_call')).toBe(false);
    expect(existsSync(join(project, 'filtered.txt'))).toBe(false);

    await expect(prompt(peer, id, 'normal request after refusal')).resolves.toEqual({
      stopReason: 'end_turn',
    });
    expect(recoveryProviderCalls).toBe(2);
    assertProtocol(peer);
    expect(await peer.exit()).toBe(0);
  });

  test.each(['AUTH', 'LENGTH'] as const)(
    'preserves unsampled steers across a Provider %s stop and session reload',
    async ending => {
      const capabilities = { _meta: { 'orion-vscode-diff': true } };
      const peer = client();
      await initialize(peer, 1, capabilities);
      const id = await newSession(peer);
      const initial = 'ACP_STEER_PROVIDER_STOP_' + ending;
      const running = prompt(peer, id, initial);
      void running.catch(() => undefined);
      await waitFor(
        () => Boolean(pauseFixture),
        () => 'Provider did not receive the opening request'
      );
      const accepted = peer.updates(id).find(update => update.sessionUpdate === 'user_message_chunk');
      const turnId = (accepted?._meta?.orion as { turnId?: string })?.turnId;
      expect(turnId).toEqual(expect.any(String));
      for (const text of steersBeforeProviderStop) {
        await expect(peer.request('_orion/steer', { sessionId: id, turnId, text })).resolves.toEqual(
          {}
        );
      }
      pauseFixture!();
      if (ending === 'AUTH') {
        await expect(running).rejects.toMatchObject({ code: -32603 });
      } else {
        await expect(running).resolves.toEqual({
          stopReason: 'max_tokens',
          _meta: { orion: { reasonCode: 'provider_output_limit' } },
        });
      }
      expect(recoveryProviderCalls).toBe(1);
      expect(peer.updates(id).filter(update => update.sessionUpdate === 'tool_call')).toEqual([]);
      assertProtocol(peer);
      expect(await peer.exit()).toBe(0);

      const resumed = client();
      await initialize(resumed, 1, capabilities);
      await resumed.request('session/load', { sessionId: id, cwd: project, mcpServers: [] });
      const restoredUpdateCount = resumed.updates(id).length;
      await expect(prompt(resumed, id, 'ACP_CHECK_STOP_STEER_HISTORY')).resolves.toEqual({
        stopReason: 'end_turn',
      });
      expect(recoveryProviderCalls).toBe(2);
      const probe = resumed
        .updates(id)
        .slice(restoredUpdateCount)
        .filter(update => update.sessionUpdate === 'agent_message_chunk')
        .map(update => update.content?.text)
        .join('');
      expect(JSON.parse(probe)).toEqual([initial, ...steersBeforeProviderStop]);
      assertProtocol(resumed);
      expect(await resumed.exit()).toBe(0);
    }
  );

  test('commits an MCP startup failure, then calls the tool after ACP reconnects', async () => {
    let peer = client();
    await initialize(peer);
    const calls: string[] = [];
    let initializeCalls = 0;
    const httpMcp = createServer(async (request, response) => {
      if (request.method !== 'POST') {
        response.writeHead(405).end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const { method, id, params } = JSON.parse(Buffer.concat(chunks).toString());
      if (id === undefined) {
        response.writeHead(202).end();
        return;
      }
      let result;
      switch (method) {
        case 'initialize':
          if (++initializeCalls === 1) {
            response.writeHead(500).end('MCP_STARTUP_PRIVATE_BODY');
            return;
          }
          result = {
            protocolVersion: params.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: 'fixture', version: '1' },
          };
          break;
        case 'tools/list':
          result = { tools: [{ name: 'echo', inputSchema: { type: 'object' } }] };
          break;
        case 'tools/call':
          calls.push(params.arguments.text);
          result = { content: [{ type: 'text', text: 'HTTP_MCP_RETRY_PROOF' }] };
          break;
        default:
          response.writeHead(400).end();
          return;
      }
      response
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ jsonrpc: '2.0', id, result }));
    });
    await new Promise<void>(resolve => httpMcp.listen(0, '127.0.0.1', resolve));
    try {
      const address = httpMcp.address();
      if (!address || typeof address === 'string') throw new Error('HTTP fixture did not bind');
      const mcpServers = [
        {
          name: 'proof',
          type: 'http',
          url: `http://127.0.0.1:${address.port}/mcp`,
          headers: [],
        },
      ];
      const { sessionId } = await peer.request<NewSessionResponse>('session/new', {
        cwd: project,
        mcpServers,
      });
      const input = 'ACP_MCP_FIXTURE use proof echo';
      const message = 'MCP server proof failed during connect.';
      await expect(prompt(peer, sessionId, input)).rejects.toThrow(message);
      expect(calls).toEqual([]);
      expect(mcpCallObserved).toBe(false);
      assertProtocol(peer);
      expect(await peer.exit()).toBe(0);

      const log = readdirSync(configDir, { recursive: true, encoding: 'utf8' }).find(
        path => path.includes('threads-v2') && path.endsWith('.events.v1.jsonl')
      );
      expect(log).toBeDefined();
      const facts = readFactRecords(join(configDir, log!)).map(record => record.event);
      const commits = facts.filter(fact => fact.payload.type === 'turn.committed');
      expect(commits).toHaveLength(1);
      expect(JSON.parse(String(commits[0].payload.data.receipt))).toMatchObject({
        terminal: 'failed',
        error: message,
        history: expect.stringContaining(input),
      });
      expect(facts.filter(fact => fact.payload.type === 'turn.failed')).toEqual([
        expect.objectContaining({
          turnId: commits[0].turnId,
          payload: { type: 'turn.failed', data: { error: message } },
        }),
      ]);
      expect(JSON.stringify(facts)).not.toContain('MCP_STARTUP_PRIVATE_BODY');

      peer = client();
      await initialize(peer);
      await expect(
        peer.request('session/load', { cwd: project, sessionId, mcpServers })
      ).resolves.toEqual({});
      await expect(prompt(peer, sessionId, input)).resolves.toEqual({
        stopReason: 'end_turn',
      });
      expect(initializeCalls).toBe(2);
      expect(calls).toEqual(['test']);
      expect(JSON.parse(mcpResultObserved ?? '{}')).toMatchObject({
        success: true,
        output: expect.stringContaining('HTTP_MCP_RETRY_PROOF'),
      });
      assertProtocol(peer);
      expect(await peer.exit()).toBe(0);
    } finally {
      httpMcp.closeAllConnections();
      await new Promise<void>(resolve => httpMcp.close(() => resolve()));
    }
  });

  test('delivers an MCP result at the frame limit through ACP', async () => {
    const peer = client();
    await initialize(peer);
    const { sessionId } = await peer.request<NewSessionResponse>('session/new', {
      cwd: project,
      mcpServers: [
        {
          name: 'proof',
          command: process.execPath,
          args: [join(__dirname, 'fixtures', 'mcp-stdio-frames.cjs')],
          env: [],
        },
      ],
    });
    await expect(prompt(peer, sessionId, 'ACP_MCP_FIXTURE use proof echo')).resolves.toEqual({
      stopReason: 'end_turn',
    });
    expect(JSON.parse(mcpResultObserved ?? '{}')).toMatchObject({
      success: true,
      output: expect.stringContaining('FRAME_LIMIT_OK'),
    });
    const updates = peer.updates(sessionId);
    const calls = updates.filter(
      update => update.sessionUpdate === 'tool_call' && update.title === 'mcp__proof__echo'
    );
    expect(calls).toHaveLength(1);
    expect(updates).toContainEqual(
      expect.objectContaining({
        sessionUpdate: 'tool_call_update',
        toolCallId: calls[0].toolCallId,
        status: 'completed',
      })
    );
    assertProtocol(peer);
    expect(await peer.exit()).toBe(0);
  });

  test('leases the session across processes and recovers an orphaned owner', async () => {
    const active = client();
    await initialize(active);
    const id = await newSession(active);
    const competing = client();
    await initialize(competing);

    const load = () =>
      competing.request('session/load', { cwd: project, sessionId: id, mcpServers: [] });
    await expect(load()).rejects.toMatchObject({
      code: -32600,
      message: expect.stringContaining('another ACP process'),
    });
    await active.exit('SIGKILL');
    const results = await Promise.allSettled([load(), load()]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
    await expect(prompt(competing, id, 'orphan recovered')).resolves.toEqual({
      stopReason: 'end_turn',
    });
    expect(await competing.exit()).toBe(0);
  });

  test.each([
    ['a continuation', '继续', true],
    ['an unrelated file restore', '恢复之前的 README.md。', false],
    ['an unrelated server request', 'Resume previous server configuration.', false],
  ] as const)(
    'recovers the pre-tool interruption when the next input is %s',
    async (_label, nextInput, continuation) => {
      const active = client();
      await initialize(active);
      const id = await newSession(active);
      const running = prompt(active, id, 'Edit only the parser. Preserve EARLY_RECOVERY_MARKER.');
      void running.catch(() => undefined);
      await waitFor(
        () => recoveryProbeWaiting,
        () => 'The pre-tool response did not start.'
      );
      await active.exit('SIGKILL');
      const before = recoveryProviderCalls;
      const resumed = client();
      await initialize(resumed);
      await expect(
        resumed.request('session/load', { cwd: project, sessionId: id, mcpServers: [] })
      ).resolves.toEqual({});
      expect(recoveryProviderCalls).toBe(before);

      const filename = readdirSync(configDir, { recursive: true, encoding: 'utf8' }).find(
        path => path.includes('threads-v2') && path.endsWith('.events.v1.jsonl')
      )!;
      const facts = readFactRecords(join(configDir, filename));
      const recovered = facts.filter(record => record.event.payload.type === 'turn.committed');
      expect(recovered).toHaveLength(1);
      expect(JSON.parse(String(recovered[0].event.payload.data.receipt))).toMatchObject({
        terminal: 'interrupted',
        recovery: { instruction: expect.stringContaining('EARLY_RECOVERY_MARKER'), effects: [] },
      });
      expect(facts.filter(record => record.event.payload.type === 'turn.interrupted')).toHaveLength(
        1
      );

      await expect(prompt(resumed, id, nextInput)).resolves.toEqual({ stopReason: 'end_turn' });
      expect(recoveryProviderCalls).toBe(before + 1);
      if (continuation) {
        expect(recoverySection).toContain('EARLY_RECOVERY_MARKER');
        expect(recoverySection).toContain('No persisted verification result');
      } else {
        expect(recoverySection).toBeUndefined();
      }
      expect(await resumed.exit()).toBe(0);
    }
  );

  test('recovers a confirmed write with verification still pending', async () => {
    const active = client();
    await initialize(active);
    const id = await newSession(active);
    const running = prompt(
      active,
      id,
      'ACP_CRASH_FIXTURE WAIT_BEFORE_TEST Create crash-proof.txt and run npm test.'
    );
    void running.catch(() => undefined);
    await waitFor(
      () => crashFixtureWaiting,
      () => 'The fixture did not finish writing.'
    );
    await active.exit('SIGKILL');
    const before = recoveryProviderCalls;
    const path = join(project, 'crash-proof.txt');
    expect(readFileSync(path, 'utf8')).toBe('ACP crash proof\n');
    const resumed = client();
    await initialize(resumed);
    await expect(
      resumed.request('session/load', { cwd: project, sessionId: id, mcpServers: [] })
    ).resolves.toEqual({});
    expect(recoveryProviderCalls).toBe(before);
    await expect(prompt(resumed, id, '继续')).resolves.toEqual({ stopReason: 'end_turn' });
    expect(recoveryProviderCalls).toBe(before + 1);
    expect(recoverySection).toContain('Workspace write: completed');
    expect(recoverySection).toContain('crash-proof.txt');
    expect(recoverySection).toContain('No persisted verification result');
    expect(readFileSync(path, 'utf8')).toBe('ACP crash proof\n');
    expect(existsSync(join(project, 'test-executions.txt'))).toBe(false);
    expect(await resumed.exit()).toBe(0);
  });

  test.each([
    'complete receipts',
    'unfinished receipt',
    'stale check',
    'unfinished later write',
    'workspace changed after recovery',
    'many later observations',
    'imported history',
  ])('recovers an interrupted task from %s without rerunning tools', async scenario => {
    writeFileSync(
      join(project, 'package.json'),
      JSON.stringify({ scripts: { test: 'node test.cjs' } })
    );
    writeFileSync(
      join(project, 'test.cjs'),
      "require('node:fs').appendFileSync('test-executions.txt', 'test ran once\\n');\n"
    );
    const active = client();
    await initialize(active);
    const id = await newSession(active);
    if (scenario === 'imported history') {
      // Seed the original transcript before the first v2 prompt cuts over the Session.
      const metadata = readdirSync(configDir, { recursive: true, encoding: 'utf8' }).find(path =>
        path.endsWith(join('sessions', `${id}.json`))
      );
      expect(metadata).toBeDefined();
      const timestamp = Date.now();
      writeFileSync(
        join(configDir, metadata!.replace(/\.json$/u, '.jsonl')),
        [
          { role: 'user', content: 'prior marker 你好', timestamp: timestamp - 1 },
          { role: 'assistant', content: 'prior imported answer', timestamp },
        ]
          .map(message => JSON.stringify(message))
          .join('\n') + '\n',
        { mode: 0o600 }
      );
    } else {
      await expect(prompt(active, id, 'Prior committed response')).resolves.toEqual({
        stopReason: 'end_turn',
      });
    }
    const laterWrite = scenario === 'stale check' || scenario === 'unfinished later write';
    const running = prompt(
      active,
      id,
      'ACP_CRASH_FIXTURE Create crash-proof.txt and run npm test to verify.' +
        (laterWrite ? ' STALE_CHECK' : '') +
        (scenario === 'many later observations' ? ' LATER_OBSERVATIONS' : '')
    );
    void running.catch(() => undefined);
    await waitFor(
      () => crashFixtureWaiting,
      () => 'Tools did not finish before the fixture paused: ' + active.stderr.slice(-2500)
    );
    const beforeLoad = crashFixtureRequests;
    expect(readFileSync(join(project, 'test-executions.txt'), 'utf8')).toBe('test ran once\n');
    const filename = readdirSync(configDir, { recursive: true, encoding: 'utf8' })
      .filter(path => path.includes('threads-v2') && path.endsWith('.events.v1.jsonl'))
      .find(path => readFileSync(join(configDir, path), 'utf8').includes('ACP_CRASH_FIXTURE'));
    expect(filename).toBeDefined();
    const threadLog = join(configDir, filename!);
    if (scenario === 'complete receipts') {
      const activeLog = readFileSync(threadLog, 'utf8');
      // The contender enters through the CLI, so it cannot rely on ACP's
      // separate session-specific lock to reject taking over this Thread.
      const contender = execFileAsync(
        process.execPath,
        [entry, '--print', '--output-format', 'json', `/resume ${id}`],
        {
          cwd: project,
          env: {
            ...process.env,
            ORION_CODE_CONFIG_DIR: configDir,
            ORION_CODE_DISABLE_ENV_FILES: '1',
          },
          timeout: 10_000,
        }
      );
      // Print waits for stdin EOF before starting when the caller opens a pipe.
      contender.child.stdin?.end();
      const competing = await contender.catch(error => ({
        stdout: error.stdout ?? '',
        stderr: error.stderr ?? '',
      }));
      expect(competing.stdout + competing.stderr).toContain(
        'already has an active OrionRuntime owner'
      );
      expect(readFileSync(threadLog, 'utf8')).toBe(activeLog);
    }
    await active.exit('SIGKILL');
    const saved = readFactRecords(threadLog);
    if (scenario === 'imported history') {
      expect(saved.some(record => record.event.payload.type === 'turn.committed')).toBe(false);
    }
    const interruptedTurn = saved.find(
      record =>
        record.event.payload.type === 'turn.started' &&
        JSON.stringify(record.event.payload.data).includes('ACP_CRASH_FIXTURE')
    )?.event.turnId;
    expect(interruptedTurn).toBeDefined();
    const testItem = saved.find(record => {
      const { type, data } = record.event.payload;
      if (
        record.event.turnId !== interruptedTurn ||
        type !== 'item.started' ||
        data.name !== 'exec_command' ||
        typeof data.intent !== 'string'
      )
        return false;
      return JSON.parse(data.intent).taskRecovery?.args?.command === 'npm test';
    });
    expect(testItem).toBeDefined();
    const testId = testItem?.event.itemId;
    const lastWriteId = saved
      .filter(
        record =>
          record.event.payload.type === 'item.started' &&
          record.event.payload.data.name === 'write_file'
      )
      .at(-1)?.event.itemId;
    const incompleteId =
      scenario === 'unfinished receipt'
        ? testId
        : scenario === 'unfinished later write'
          ? lastWriteId
          : undefined;
    if (incompleteId) {
      // Emulate a partial two-record write: the fact was flushed, but its
      // terminal Item record and later facts never reached the filesystem.
      const testFact = saved.findIndex(
        record =>
          record.event.itemId === incompleteId && record.event.payload.type === 'tool.receipt'
      );
      expect(testFact).toBeGreaterThan(-1);
      writeFactPrefix(threadLog, saved.slice(0, testFact + 1));
    }

    for (let reopen = 0; reopen < 2; reopen++) {
      const resumed = client();
      await initialize(resumed);
      await expect(
        resumed.request('session/load', { cwd: project, sessionId: id, mcpServers: [] })
      ).resolves.toEqual({});

      expect(crashFixtureRequests).toBe(beforeLoad);
      const facts = readFactRecords(threadLog);
      const relevant = facts.filter(record => record.event.turnId === interruptedTurn);
      const commits = relevant.filter(record => record.event.payload.type === 'turn.committed');
      expect(commits).toHaveLength(1);
      const commit = JSON.parse(String(commits[0].event.payload.data.receipt));
      expect(commit.terminal).toBe('interrupted');
      expect(commit.history).toContain(
        scenario === 'imported history' ? 'prior marker 你好' : 'Prior committed response'
      );
      if (scenario === 'imported history') {
        expect(commit.history).toContain('prior imported answer');
        expect(commit.history).not.toContain('ACP_CRASH_FIXTURE');
      }
      const context = JSON.parse(commit.taskContext);
      const ledger = context.ledger as { metadata?: Record<string, unknown> }[];
      const writes = ledger.filter(entry => entry.metadata?.changedFile === 'crash-proof.txt');
      expect(writes).toHaveLength(scenario === 'stale check' ? 2 : 1);
      const checks = ledger.filter(entry => entry.metadata?.command === 'npm test');
      if (incompleteId) {
        expect(
          relevant.some(
            record =>
              record.event.itemId === incompleteId &&
              record.event.payload.type === 'item.indeterminate'
          )
        ).toBe(true);
      }
      if (scenario === 'unfinished receipt') {
        expect(checks).toHaveLength(0);
        expect(context.taskTodos.at(-1).status).toBe('in_progress');
      } else {
        expect(checks).toHaveLength(1);
        expect(checks[0].metadata).toMatchObject({
          success: true,
          workspaceRevision: 1,
          toolReceiptDigest: expect.any(String),
        });
        expect(context.workspaceRevision).toBe(laterWrite ? 2 : 1);
        expect(context.taskTodos.at(-1).status).toBe(laterWrite ? 'in_progress' : 'completed');
        expect(
          resumed
            .updates(id)
            .some(update => update.toolCallId === testId && update.status === 'completed')
        ).toBe(true);
      }
      expect(
        relevant.filter(record => record.event.payload.type === 'turn.interrupted')
      ).toHaveLength(1);
      expect(readFileSync(join(project, 'test-executions.txt'), 'utf8')).toBe('test ran once\n');
      expect(readFileSync(join(project, 'crash-proof.txt'), 'utf8')).toBe(
        laterWrite ? 'After the verification\n' : 'ACP crash proof\n'
      );
      if (reopen === 1 && scenario !== 'imported history') {
        if (scenario === 'workspace changed after recovery') {
          writeFileSync(join(project, 'crash-proof.txt'), 'External edit after load\n');
        }
        await expect(prompt(resumed, id, 'Continue the same task.')).resolves.toEqual({
          stopReason: 'end_turn',
        });
        expect(recoverySection).toContain('ACP_CRASH_FIXTURE');
        expect(recoverySection).toContain('Workspace write: completed');
        if (scenario === 'complete receipts' || scenario === 'many later observations') {
          expect(resumedVerificationSeen).toBe(true);
          expect(recoverySection).toContain('Verification: passed');
          expect(recoverySection).toContain('may be reported as already run');
        } else if (scenario === 'unfinished receipt') {
          expect(recoverySection).toContain('Tool outcome: unknown');
          expect(recoverySection).not.toContain('Verification: passed');
        } else {
          expect(recoverySection).toContain('Verification: stale');
          expect(recoverySection).not.toContain('may be reported as already run');
          if (scenario === 'unfinished later write') {
            expect(recoverySection).toContain('Workspace write: unknown');
          }
        }
        expect(readFileSync(join(project, 'test-executions.txt'), 'utf8')).toBe('test ran once\n');
      }
      if (reopen === 1 && scenario === 'imported history') {
        await expect(prompt(resumed, id, 'CHECK_HISTORY')).resolves.toEqual({
          stopReason: 'end_turn',
        });
        expect(
          resumed.updates(id).some(update => update.content?.text?.includes('history-present'))
        ).toBe(true);
      }
      expect(await resumed.exit()).toBe(0);

      if (reopen === 0 && scenario === 'complete receipts') {
        // A second crash can leave the recovered commit durable before its
        // terminal. Reload publishes just the missing terminal.
        expect(facts.at(-1)?.event.payload.type).toBe('turn.interrupted');
        writeFactPrefix(threadLog, facts.slice(0, -1));
      }
    }
  });

  test.each([
    { mode: 'ok', status: 'completed', diagnostic: 'mcp-confirmed' },
    { mode: 'split-utf8', status: 'completed', diagnostic: splitMcpReply },
    { mode: 'error', status: 'failed', diagnostic: mcpFailureDiagnostic },
    { mode: 'rpc-error', status: 'failed', diagnostic: 'Fixture RPC error' },
  ])(
    'reports MCP tool $mode while preserving the stdio arguments and environment',
    async ({ mode, status, diagnostic }) => {
      const peer = client();
      await initialize(peer);
      const script = join(directory, 'fixture.cjs');
      writeFileSync(script, mcpScript);
      const { sessionId } = await peer.request<{ sessionId: string }>('session/new', {
        cwd: project,
        mcpServers: [
          {
            name: 'proof',
            command: process.execPath,
            args: [script, literalMcpValue, mode],
            env: [{ name: 'ACP_VALUE', value: literalMcpValue }],
          },
        ],
      });
      await expect(prompt(peer, sessionId, 'ACP_MCP_FIXTURE use proof echo')).resolves.toEqual({
        stopReason: 'end_turn',
      });
      expect(mcpCallObserved).toBe(true);
      const result = JSON.parse(mcpResultObserved ?? '{}');
      expect(result).toMatchObject({
        success: status === 'completed',
        output: mode === 'rpc-error' ? '' : expect.stringContaining(diagnostic),
        ...(status === 'completed' ? {} : { error: expect.stringContaining(diagnostic) }),
      });
      const updates = peer.updates(sessionId);
      const toolCalls = updates.filter(
        update => update.sessionUpdate === 'tool_call' && update.title === 'mcp__proof__echo'
      );
      expect(toolCalls).toHaveLength(1);
      const toolCallId = toolCalls[0].toolCallId;
      expect(toolCallId).toBeTruthy();
      expect(updates).toContainEqual(
        expect.objectContaining({
          sessionUpdate: 'tool_call_update',
          toolCallId,
          status,
          content: [
            {
              type: 'content',
              content: { type: 'text', text: expect.stringContaining(diagnostic) },
            },
          ],
        })
      );
      const evidence = JSON.parse(readFileSync(join(project, 'mcp-proof.json'), 'utf8'));
      expect(evidence).toMatchObject({ arg: literalMcpValue, value: literalMcpValue });
      assertProtocol(peer);
      expect(peer.stdout.join('\n')).not.toContain(literalMcpValue);
      expect(await peer.exit()).toBe(0);
      expect(() => process.kill(evidence.pid, 0)).toThrow();
    }
  );

  async function exerciseHttpMcpSession(scenario: 'normal' | 'cancel discovery'): Promise<void> {
    const peer = client();
    await expect(initialize(peer)).resolves.toMatchObject({
      agentCapabilities: { mcpCapabilities: { http: true } },
    });
    const calls: { method: string; value: string }[] = [];
    let discoveries = 0;
    let cancelledDiscoveryClosed = false;
    const httpMcp = createServer(async (request, response) => {
      if (request.headers.authorization !== 'Bearer ' + literalMcpValue) {
        response.writeHead(401).end();
        return;
      }
      if (request.method !== 'POST') {
        response.writeHead(405).end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const { method, id, params } = JSON.parse(Buffer.concat(chunks).toString());
      if (id === undefined) {
        response.writeHead(202).end();
        return;
      }
      let result;
      switch (method) {
        case 'initialize':
          result = {
            protocolVersion: params.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: 'fixture', version: '1' },
          };
          break;
        case 'tools/list':
          discoveries++;
          if (scenario === 'cancel discovery' && discoveries === 1) {
            response.once('close', () => {
              cancelledDiscoveryClosed = true;
            });
            return;
          }
          result = {
            tools: [
              {
                name: 'echo',
                inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
              },
            ],
          };
          break;
        case 'tools/call':
          calls.push({ method, value: params.arguments.text });
          result = { content: [{ type: 'text', text: 'HTTP_MCP_PROOF' }] };
          break;
        default:
          response.writeHead(400).end();
          return;
      }
      response
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ jsonrpc: '2.0', id, result }));
    });
    await new Promise<void>(resolve => httpMcp.listen(0, '127.0.0.1', resolve));
    try {
      const address = httpMcp.address();
      if (!address || typeof address === 'string') throw new Error('HTTP fixture did not bind');
      const { sessionId } = await peer.request<NewSessionResponse>('session/new', {
        cwd: project,
        mcpServers: [
          {
            name: 'proof',
            type: 'http',
            url: `http://127.0.0.1:${address.port}/mcp`,
            headers: [{ name: 'Authorization', value: 'Bearer ' + literalMcpValue }],
          },
        ],
      });
      if (scenario === 'cancel discovery') {
        const running = prompt(peer, sessionId, 'ACP_MCP_FIXTURE use proof echo');
        void running.catch(() => undefined);
        await waitFor(
          () => discoveries === 1,
          () => 'MCP tool discovery did not start'
        );
        peer.notify('session/cancel', { sessionId });
        await expect(running).resolves.toEqual({ stopReason: 'cancelled' });
        await waitFor(
          () => cancelledDiscoveryClosed,
          () => 'Cancelled MCP discovery did not close its HTTP request'
        );
        expect(calls).toEqual([]);
      }
      await expect(prompt(peer, sessionId, 'ACP_MCP_FIXTURE use proof echo')).resolves.toEqual({
        stopReason: 'end_turn',
      });
      expect(calls).toEqual([{ method: 'tools/call', value: 'test' }]);
      expect(discoveries).toBe(scenario === 'cancel discovery' ? 2 : 1);
      expect(JSON.parse(mcpResultObserved ?? '{}')).toMatchObject({
        success: true,
        output: expect.stringContaining('HTTP_MCP_PROOF'),
      });
      expect(peer.stdout.join('\n')).not.toContain(literalMcpValue);
      assertProtocol(peer);
      expect(await peer.exit()).toBe(0);
    } finally {
      httpMcp.closeAllConnections();
      await new Promise<void>(resolve => httpMcp.close(() => resolve()));
    }
  }

  test.each(['normal', 'cancel discovery'] as const)(
    'uses a real session-provided Streamable HTTP MCP service through ACP (%s)',
    exerciseHttpMcpSession
  );

  test.each([
    ['ACP_SHELL_EVIDENCE', false],
    ['ACP_COMBINED_SHELL_EVIDENCE', true],
  ] as const)(
    'pages one shell execution through ACP (%s) and binds it to the session',
    async (input, combined) => {
      const peer = client();
      await initialize(peer);
      writeFileSync(
        join(project, 'large-output.cjs'),
        `
      require('node:fs').appendFileSync('execution-count.txt', 'once\\n');
      ${combined ? "process.stdout.write('y'.repeat(8000));" : ''}
      process.stderr.write('x'.repeat(4096) + '中段诊断-ID-7' + 'x'.repeat(3800));
      process.exitCode = 3;
    `
      );
      const session = await newSession(peer);
      await prompt(peer, session, input);
      const shellResult = JSON.parse(shellEvidenceResult ?? '{}');
      expect(shellResult).toMatchObject({ success: false, metadata: { exitCode: 3 } });
      expect(shellResult.output).not.toContain('中段诊断-ID-7');
      if (combined) {
        const stderrBytes = 4096 + 3800 + Buffer.byteLength('中段诊断-ID-7');
        expect(shellResult.metadata.outputEvidence).toMatchObject({
          stdout: { artifactId: expect.any(String), originalBytes: 8000, retainedBytes: 8000 },
          stderr: {
            artifactId: expect.any(String),
            originalBytes: stderrBytes,
            retainedBytes: stderrBytes,
          },
        });
      }
      expect(JSON.parse(shellEvidencePage ?? '{}')).toMatchObject({
        success: true,
        output: expect.stringContaining('中段诊断-ID-7'),
        metadata: { offsetBytes: 4090, nextOffsetBytes: expect.any(Number) },
      });
      const otherSession = await newSession(peer);
      await prompt(peer, otherSession, 'ACP_FOREIGN_EVIDENCE use read_tool_output');
      expect(JSON.parse(foreignEvidencePage ?? '{}')).toMatchObject({ success: false, output: '' });
      expect(readFileSync(join(project, 'execution-count.txt'), 'utf8')).toBe('once\n');
      expect(await peer.exit()).toBe(0);
    }
  );

  test('interrupts active work and releases the lease when the client closes stdin', async () => {
    const peer = client();
    await initialize(peer);
    const id = await newSession(peer);
    const running = prompt(peer, id, 'FIXTURE_WAIT');
    void running.catch(() => undefined);
    await waitFor(
      () => peer.updates(id).some(update => update.content?.text === 'waiting for cancellation'),
      () => 'No live chunk'
    );
    expect(await peer.exit()).toBe(0);
    await waitFor(
      () => disconnects > 0,
      () => 'Provider request remained open after EOF'
    );

    const resumed = client();
    await initialize(resumed);
    await expect(
      resumed.request('session/load', { cwd: project, sessionId: id, mcpServers: [] })
    ).resolves.toEqual({});
    await expect(prompt(resumed, id, 'after EOF')).resolves.toEqual({ stopReason: 'end_turn' });
    expect(await resumed.exit()).toBe(0);
  });
});
