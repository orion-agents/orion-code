import { createServer } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js';
import { MCP_CLIENT_NAME } from '../../product/identity';
import { PACKAGE_VERSION } from '../../product/version';
import { FirstPartyMcpAdapterError } from './adapter-error';
import { mcpOAuthProvider } from './oauth-provider';
import { createHttpTransport, type StreamableHttpMcpConfig } from './streamable-http';

export async function authorizeMcpServer(
  config: StreamableHttpMcpConfig,
  showUrl: (url: URL) => void,
  signal: AbortSignal
): Promise<void> {
  if (!config.oauth)
    throw new FirstPartyMcpAdapterError(
      'ORION_MCP_OAUTH_CONFIG',
      `Configure OAuth for MCP server ${config.serverId} before logging in.`
    );
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(180_000)]);
  let awaitingCallback = false;
  let authorizationStarted = false;
  const provider = mcpOAuthProvider(config.serverId, new URL(config.url), config.oauth, url => {
    awaitingCallback = true;
    authorizationStarted = true;
    showUrl(url);
  });
  const state = await provider.state?.();
  const redirect = new URL(String(provider.redirectUrl));
  const transport = createHttpTransport(config, provider, deadline);
  const client = new Client({ name: MCP_CLIENT_NAME, version: PACKAGE_VERSION });
  let receiveCode!: (code: string | undefined) => void;
  const callback = new Promise<string | undefined>(resolve => {
    receiveCode = resolve;
  });
  const listener = createServer((request, response) => {
    const target = new URL(request.url ?? '/', redirect);
    if (
      !awaitingCallback ||
      request.method !== 'GET' ||
      request.headers.host !== redirect.host ||
      target.origin !== redirect.origin ||
      target.pathname !== redirect.pathname ||
      target.searchParams.getAll('state').length !== 1 ||
      target.searchParams.get('state') !== state
    ) {
      response.writeHead(400).end('Invalid OAuth callback.');
      return;
    }
    const code = target.searchParams.getAll('code');
    const accepted = code.length === 1 && Boolean(code[0]) && !target.searchParams.has('error');
    awaitingCallback = false;
    response
      .writeHead(accepted ? 200 : 400, {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
      })
      .end(
        accepted
          ? 'Authorization received. Return to Orion to see the result.'
          : 'Authorization declined. Return to Orion.'
      );
    receiveCode(accepted ? code[0] : undefined);
  });
  const abort = () => receiveCode(undefined);
  deadline.addEventListener('abort', abort, { once: true });
  try {
    deadline.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      listener.once('error', reject);
      listener.listen(Number(redirect.port), '127.0.0.1', resolve);
    });
    try {
      await client.connect(transport, { signal: deadline, timeout: 30_000 });
      // The existing credentials still work, including after SDK refresh.
      return;
    } catch (error) {
      if (!(error instanceof UnauthorizedError) || !authorizationStarted) throw error;
    }
    const code = await callback;
    if (!code || deadline.aborted)
      throw new FirstPartyMcpAdapterError(
        'ORION_MCP_LOGIN_CANCELLED',
        'MCP login was declined, cancelled, or timed out.'
      );
    await transport.finishAuth(code);
  } catch (error) {
    if (error instanceof FirstPartyMcpAdapterError) throw error;
    throw new FirstPartyMcpAdapterError(
      'ORION_MCP_LOGIN_FAILED',
      `Could not authorize MCP server ${config.serverId}. Check the configured issuer, client ID and callback port.`
    );
  } finally {
    deadline.removeEventListener('abort', abort);
    await client.close();
    listener.closeAllConnections();
    if (listener.listening)
      await new Promise<void>(resolve => {
        listener.close(() => resolve());
      });
  }
}
