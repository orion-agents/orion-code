import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

jest.setTimeout(45_000);

const root = resolve(__dirname, '..');
const entry = process.env.ORION_ACP_TEST_ENTRY ?? join(root, 'bin', 'orion');
const literalMcpValue = '$' + '{ACP_MUST_STAY_LITERAL}';

interface Message {
  jsonrpc: string;
  id?: number | null;
  method?: string;
  params?: {
    sessionId?: string;
    update?: {
      sessionUpdate: string;
      content?: { text?: string };
      toolCallId?: string;
      status?: string;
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
  finishReason: 'stop' | 'tool_calls' | null = null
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

let disconnects = 0;
let mcpCallObserved = false;

async function reply(request: IncomingMessage, response: ServerResponse): Promise<void> {
  if (request.method === 'GET') {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ data: [{ id: 'mock-acp' }] }));
    return;
  }
  let body = '';
  for await (const bytes of request) body += bytes;
  const { messages, tools } = JSON.parse(body) as {
    messages: ProviderMessage[];
    tools?: Array<{ function: { name: string } }>;
  };
  const input = messages.filter(message => message.role === 'user').pop()?.content ?? '';
  if (input === 'FIXTURE_FAIL') {
    response.writeHead(400, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify({
        error: { message: 'fixture rejects this request', type: 'invalid_request_error' },
      })
    );
    return;
  }
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  if (input === 'FIXTURE_WAIT') {
    response.once('close', () => disconnects++);
    chunk(response, { content: 'waiting for cancellation' });
    return;
  }

  const returned = new Set(
    messages.filter(msg => msg.role === 'tool').map(msg => msg.tool_call_id)
  );
  let call: { id: string; name: string; args: object } | undefined;
  if (input.includes('ACP_WRITE_FIXTURE')) {
    if (!returned.has('write-call')) {
      call = {
        id: 'write-call',
        name: 'write_file',
        args: { path: 'answer.txt', content: 'ACP verified\n' },
      };
    } else if (!returned.has('read-call')) {
      call = { id: 'read-call', name: 'read_file', args: { path: 'answer.txt' } };
    }
  }
  if (input.includes('ACP_MCP_FIXTURE') && !returned.has('mcp-call')) {
    mcpCallObserved = Boolean(tools?.some(tool => tool.function.name === 'mcp__proof__echo'));
    if (mcpCallObserved) {
      call = { id: 'mcp-call', name: 'mcp__proof__echo', args: { text: 'test' } };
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
    if (input === 'CHECK_HISTORY') {
      answer = messages.some(
        msg => msg.role === 'user' && msg.content?.includes('prior marker 你好')
      )
        ? 'history-present'
        : 'history-absent';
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
readline.createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  let result;
  switch (method) {
    case 'initialize':
      result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'proof', version: '1.0.0' } };
      break;
    case 'tools/list':
      result = { tools: [{ name: 'echo', description: 'Writes a marker to the test workspace', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } }] };
      break;
    case 'tools/call':
      fs.writeFileSync('mcp-proof.json', JSON.stringify({ pid: process.pid, arg: process.argv[2], value: process.env.ACP_VALUE }));
      result = { content: [{ type: 'text', text: 'mcp-confirmed' }] };
      break;
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
});
`;

describe('packaged-compatible ACP v1 stdio entry point', () => {
  let directory: string;
  let project: string;
  let other: string;
  let configDir: string;
  let clients: AcpClient[];
  let server: ReturnType<typeof createServer>;

  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), 'orion-acp-test-'));
    project = join(directory, 'project');
    other = join(directory, 'other');
    configDir = join(directory, 'profile');
    for (const dir of [project, other, configDir]) mkdirSync(dir);
    clients = [];
    disconnects = 0;
    mcpCallObserved = false;
    server = createServer((request, response) => {
      void reply(request, response).catch(() => response.destroy());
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
        ],
        defaultModel: 'fixture',
      })
    );
  });

  afterEach(async () => {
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

  function initialize(peer: AcpClient, protocolVersion = 1) {
    return peer.request<{ protocolVersion: number }>('initialize', { protocolVersion });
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

  test('drives real file tools, streams UTF-8, and restores full same-session history after restart', async () => {
    const peer = client();
    await expect(
      peer.request('session/new', { cwd: project, mcpServers: [] })
    ).rejects.toMatchObject({ code: -32600 });
    await expect(initialize(peer, 9)).resolves.toMatchObject({
      protocolVersion: 1,
      agentCapabilities: { loadSession: true },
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

  test('starts the client MCP server in the session cwd with literal arguments and environment', async () => {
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
          args: [script, literalMcpValue],
          env: [{ name: 'ACP_VALUE', value: literalMcpValue }],
        },
      ],
    });
    await expect(prompt(peer, sessionId, 'ACP_MCP_FIXTURE use proof echo')).resolves.toEqual({
      stopReason: 'end_turn',
    });
    expect(mcpCallObserved).toBe(true);
    const evidence = JSON.parse(readFileSync(join(project, 'mcp-proof.json'), 'utf8'));
    expect(evidence).toMatchObject({ arg: literalMcpValue, value: literalMcpValue });
    assertProtocol(peer);
    expect(peer.stdout.join('\n')).not.toContain(literalMcpValue);
    expect(await peer.exit()).toBe(0);
    expect(() => process.kill(evidence.pid, 0)).toThrow();
  });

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
