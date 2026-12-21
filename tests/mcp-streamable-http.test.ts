import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

import { createFirstPartyMcpAdapterV1, LazyMcpRuntime } from '../src/runtime/mcp';

test.each([
  ['times out', 'ORION_MCP_REQUEST_TIMEOUT'],
  ['is cancelled', 'ORION_MCP_ABORTED'],
])(
  'closes and retries the HTTP handshake when initialized notification %s',
  async (scenario, code) => {
    const requests: string[] = [];
    let notificationReceived!: () => void;
    const notified = new Promise<void>(resolve => {
      notificationReceived = resolve;
    });
    let notificationClosed!: (finished: boolean) => void;
    const disconnected = new Promise<boolean>(resolve => {
      notificationClosed = resolve;
    });
    const cancelled = scenario === 'is cancelled';
    const startupTimeout = cancelled ? 4_000 : 750;
    const server = createServer(async (request, response) => {
      if (request.method !== 'POST') {
        response.writeHead(405).end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const { id, method, params } = JSON.parse(Buffer.concat(chunks).toString());
      if (id === undefined && method !== 'notifications/initialized') {
        response.writeHead(202).end();
        return;
      }
      requests.push(method);
      if (method === 'notifications/initialized') {
        if (requests.length === 2) {
          const fallback = setTimeout(() => response.writeHead(202).end(), 1_700);
          response.once('close', () => {
            clearTimeout(fallback);
            notificationClosed(response.writableFinished);
          });
          notificationReceived();
        } else {
          response.writeHead(202).end();
        }
        return;
      }
      const result =
        method === 'initialize'
          ? {
              protocolVersion: params.protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: 'fixture', version: '1' },
            }
          : method === 'tools/list'
            ? { tools: [{ name: 'echo', inputSchema: { type: 'object' } }] }
            : { content: [{ type: 'text', text: params.arguments.text }] };
      response
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ jsonrpc: '2.0', id, result }));
    });
    await new Promise<void>(ready => server.listen(0, '127.0.0.1', ready));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
    const adapter = createFirstPartyMcpAdapterV1({
      config: { mcpServers: { remote: { type: 'streamable-http', url } } },
      requestTimeoutMs: startupTimeout,
    });
    const { connector } = adapter;
    const [descriptor] = new LazyMcpRuntime(adapter).getCatalog().descriptors;
    try {
      const firstController = new AbortController();
      const first = connector.connect(descriptor, firstController.signal).then(
        async connection => {
          await connection.close('unexpected startup success');
          return { code: 'UNEXPECTED_STARTUP_SUCCESS' };
        },
        (error: unknown) => error
      );
      if (cancelled) {
        await Promise.race([notified, first]);
        firstController.abort();
      }
      await expect(first).resolves.toMatchObject({ code });
      await expect(disconnected).resolves.toBe(false);
      expect(requests).toEqual(['initialize', 'notifications/initialized']);

      const nextController = new AbortController();
      const connection = await connector.connect(descriptor, nextController.signal);
      try {
        nextController.abort();
        if (!cancelled) await delay(startupTimeout + 50);
        const operation = new AbortController();
        await expect(connection.listTools(operation.signal)).resolves.toMatchObject([
          { name: 'echo' },
        ]);
        await expect(
          connection.callTool('echo', { text: 'recovered' }, operation.signal)
        ).resolves.toMatchObject({ content: [{ type: 'text', text: 'recovered' }] });
      } finally {
        await connection.close('test complete');
      }
      expect(requests.slice(2)).toEqual([
        'initialize',
        'notifications/initialized',
        'tools/list',
        'tools/call',
      ]);
    } finally {
      server.closeAllConnections();
      await new Promise<void>(ready => server.close(() => ready()));
    }
  }
);

test('discovers and calls a session-scoped MCP tool through real Streamable HTTP', async () => {
  const requests: { method: string; session?: string }[] = [];
  const server = createServer(async (request, response) => {
    if (request.headers.authorization !== 'Bearer test-mcp-token') {
      response.writeHead(401).end();
      return;
    }
    if (request.method !== 'POST') {
      response.writeHead(405).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const { id, method, params } = JSON.parse(Buffer.concat(chunks).toString());
    requests.push({ method, session: request.headers['mcp-session-id'] as string | undefined });
    if (id === undefined) {
      response.writeHead(202).end();
      return;
    }
    const tool = {
      name: 'echo',
      inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
    };
    const result =
      method === 'initialize'
        ? {
            protocolVersion: params.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: 'fixture', version: '1' },
          }
        : method === 'tools/list'
          ? params?.cursor
            ? { tools: [tool] }
            : { tools: [], nextCursor: 'next' }
          : { content: [{ type: 'text', text: params.arguments.text }] };
    response
      .writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'fixture-session' })
      .end(JSON.stringify({ jsonrpc: '2.0', id, result }));
  });
  await new Promise<void>(ready => server.listen(0, '127.0.0.1', ready));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  const adapter = createFirstPartyMcpAdapterV1({
    config: { mcpServers: { protected: { type: 'streamable-http', url } } },
    sessionServers: {
      remote: { type: 'http', url, headers: { Authorization: 'Bearer test-mcp-token' } },
    },
  });
  const runtime = new LazyMcpRuntime(adapter);
  try {
    expect(requests).toEqual([]);
    const catalog = runtime.getCatalog();
    await expect(
      runtime.acquire({ catalog, serverId: 'protected', ownerId: 'turn:one', reason: 'explicit' })
    ).rejects.toMatchObject({ code: 'ORION_MCP_AUTH_REQUIRED' });
    const lease = await runtime.acquire({
      catalog,
      serverId: 'remote',
      ownerId: 'turn:one',
      reason: 'explicit',
    });
    const tool = lease.binding.tools[0];
    await expect(
      runtime.invoke('turn:one', tool.qualifiedName, { text: '真实 MCP' })
    ).resolves.toMatchObject({
      content: [{ type: 'text', text: '真实 MCP' }],
    });
    expect(requests).toEqual([
      { method: 'initialize', session: undefined },
      { method: 'notifications/initialized', session: 'fixture-session' },
      { method: 'tools/list', session: 'fixture-session' },
      { method: 'tools/list', session: 'fixture-session' },
      { method: 'tools/call', session: 'fixture-session' },
    ]);
  } finally {
    try {
      await runtime.dispose();
    } finally {
      server.closeAllConnections();
      await new Promise<void>(ready => server.close(() => ready()));
    }
  }
});
