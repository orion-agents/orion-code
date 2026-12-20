import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { createFirstPartyMcpAdapterV1, LazyMcpRuntime } from '../src/runtime/mcp';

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
