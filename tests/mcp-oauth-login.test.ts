import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createFirstPartyMcpAdapterV1 } from '../src/runtime/mcp';

async function listen(server: Server): Promise<number> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

async function close(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
}

test('CLI MCP login exchanges a callback code, stores a private token and refreshes it on reconnect', async () => {
  const probe = createServer();
  const redirectPort = await listen(probe);
  await close(probe);
  const profile = mkdtempSync(join(tmpdir(), 'orion-oauth-test-'));
  const previous = process.env.ORION_CODE_CONFIG_DIR;
  process.env.ORION_CODE_CONFIG_DIR = profile;
  const grants: string[] = [];
  let origin: string;
  let challenge: string | null;
  let activeAccessToken = 'access-one';
  const fixture = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', origin);
    const json = (data: unknown, status = 200) =>
      response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data));
    if (url.pathname === '/.well-known/oauth-protected-resource') {
      return json({ resource: origin + '/mcp', authorization_servers: [origin] });
    }
    if (url.pathname === '/.well-known/oauth-authorization-server') {
      return json({
        issuer: origin,
        authorization_endpoint: origin + '/authorize',
        token_endpoint: origin + '/token',
        response_types_supported: ['code'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
      });
    }
    if (url.pathname === '/authorize') {
      challenge = url.searchParams.get('code_challenge');
      if (
        url.searchParams.get('client_id') !== 'orion-fixture' ||
        !challenge ||
        url.searchParams.get('redirect_uri') !== `http://127.0.0.1:${redirectPort}/callback`
      ) {
        return response.writeHead(400).end();
      }
      const callback = new URL(url.searchParams.get('redirect_uri')!);
      callback.searchParams.set('code', 'fixture-code');
      callback.searchParams.set('state', url.searchParams.get('state')!);
      return response.writeHead(302, { location: callback.href }).end();
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString('utf8');
    if (url.pathname === '/token') {
      const params = new URLSearchParams(body);
      const grant = params.get('grant_type') ?? '';
      grants.push(grant);
      if (grant === 'authorization_code') {
        const verifier = params.get('code_verifier') ?? '';
        if (
          params.get('code') !== 'fixture-code' ||
          createHash('sha256').update(verifier).digest('base64url') !== challenge
        ) {
          return json({ error: 'invalid_grant' }, 400);
        }
      } else if (grant !== 'refresh_token' || params.get('refresh_token') !== 'fixture-refresh') {
        return json({ error: 'invalid_grant' }, 400);
      }
      return json({
        token_type: 'bearer',
        access_token: activeAccessToken,
        refresh_token: 'fixture-refresh',
      });
    }
    if (url.pathname !== '/mcp' || request.method !== 'POST') return response.writeHead(405).end();
    if (request.headers.authorization !== `Bearer ${activeAccessToken}`) {
      return response
        .writeHead(401, {
          'www-authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
        })
        .end();
    }
    const { method, id, params } = JSON.parse(body);
    if (id === undefined) return response.writeHead(202).end();
    return json({
      jsonrpc: '2.0',
      id,
      result:
        method === 'initialize'
          ? {
              protocolVersion: params.protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: 'oauth-fixture', version: '1' },
            }
          : { tools: [] },
    });
  });
  origin = `http://127.0.0.1:${await listen(fixture)}`;
  const config = {
    mcpServers: {
      remote: {
        type: 'streamable-http' as const,
        url: origin + '/mcp',
        oauth: { issuer: origin, clientId: 'orion-fixture', redirectPort },
      },
    },
  };
  writeFileSync(join(profile, 'mcp.json'), JSON.stringify(config));
  const child = spawn(
    process.execPath,
    [join(__dirname, '../dist/cli.js'), 'mcp', 'login', 'remote'],
    {
      env: { ...process.env, ORION_CODE_DISABLE_ENV_FILES: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  try {
    let transcript = '';
    let browser: Promise<void> | undefined;
    child.stderr.on('data', data => {
      transcript += data.toString();
    });
    child.stdout.on('data', data => {
      transcript += data.toString();
      const match = transcript.match(/(http:\/\/127\.0\.0\.1:[0-9]+\/authorize\?[^\r\n]+)\r?\n/);
      if (!browser && match) {
        browser = (async () => {
          const invalid = await fetch(
            `http://127.0.0.1:${redirectPort}/callback?code=invalid&state=invalid`
          );
          expect(invalid.status).toBe(400);
          expect((await fetch(match[1])).status).toBe(200);
        })();
        void browser.catch(() => child.kill());
      }
    });
    const exit = await new Promise<number | null>(resolve => child.once('close', resolve));
    await browser;
    expect({ exit, transcript: transcript.split('\n').at(-2) }).toEqual({
      exit: 0,
      transcript: 'MCP authentication ready.',
    });
    expect(transcript).not.toMatch(/access-one|fixture-refresh/);
    const credentialDir = join(profile, 'mcp-credentials');
    const tokenFiles = readdirSync(credentialDir);
    expect(tokenFiles).toHaveLength(1);
    if (process.platform !== 'win32')
      expect(statSync(join(credentialDir, tokenFiles[0])).mode & 0o777).toBe(0o600);
    activeAccessToken = 'access-two';
    const adapter = createFirstPartyMcpAdapterV1({ config });
    const { LazyMcpRuntime } = await import('../src/runtime/mcp');
    const runtime = new LazyMcpRuntime(adapter);
    try {
      await runtime.acquire({
        catalog: runtime.getCatalog(),
        serverId: 'remote',
        ownerId: 'turn:verify',
        reason: 'explicit',
      });
    } finally {
      await runtime.dispose();
    }
    expect(grants).toEqual(['authorization_code', 'refresh_token']);
  } finally {
    child.kill();
    await close(fixture);
    if (previous === undefined) delete process.env.ORION_CODE_CONFIG_DIR;
    else process.env.ORION_CODE_CONFIG_DIR = previous;
    rmSync(profile, { recursive: true, force: true });
  }
}, 20_000);
