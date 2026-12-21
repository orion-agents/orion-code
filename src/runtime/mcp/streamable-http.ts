import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
  UnauthorizedError,
  type OAuthClientProvider,
} from '@modelcontextprotocol/sdk/client/auth.js';
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { MCP_CLIENT_NAME } from '../../product/identity';
import { PACKAGE_VERSION } from '../../product/version';
import { FirstPartyMcpAdapterError } from './adapter-error';
import { mcpOAuthProvider, oauthLoginRequired, type McpOAuthConfig } from './oauth-provider';
import type { McpConnectionV1, McpListedToolV1 } from './types';

export interface StreamableHttpMcpConfig {
  readonly serverId: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly oauth?: McpOAuthConfig;
}

export function streamableHttpMcpUrl(raw: string | undefined, serverId: string): URL {
  let url: URL;
  try {
    url = new URL(raw ?? '');
  } catch {
    throw invalidEndpoint(serverId);
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (
    (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) ||
    url.username ||
    url.password ||
    url.hash
  ) {
    throw invalidEndpoint(serverId);
  }
  return url;
}

function invalidEndpoint(serverId: string): FirstPartyMcpAdapterError {
  return new FirstPartyMcpAdapterError(
    'ORION_MCP_INVALID_ENDPOINT',
    `MCP server ${serverId} requires an HTTPS URL or loopback HTTP URL without user information or a fragment.`
  );
}

const MAX_LIST_PAGES = 64;

export function createHttpTransport(
  config: StreamableHttpMcpConfig,
  authProvider?: OAuthClientProvider,
  lifecycle?: AbortSignal
): StreamableHTTPClientTransport {
  const resource = streamableHttpMcpUrl(config.url, config.serverId);
  const issuer = config.oauth ? new URL(config.oauth.issuer) : undefined;
  return new StreamableHTTPClientTransport(resource, {
    authProvider,
    requestInit: { headers: config.headers, redirect: 'error' },
    fetch: async (input, init) => {
      const url = streamableHttpMcpUrl(input.toString(), config.serverId);
      if (url.origin !== resource.origin && url.origin !== issuer?.origin) {
        throw new FirstPartyMcpAdapterError(
          'ORION_MCP_OAUTH_ISSUER',
          'MCP authentication endpoint is outside the configured origins.'
        );
      }
      const isResource = url.href === resource.href;
      const headers = new Headers(init?.headers);
      if (!isResource) {
        // The SDK applies requestInit to discovery too. Server headers belong only to the MCP endpoint.
        for (const name of Object.keys(config.headers)) headers.delete(name);
        for (const name of ['authorization', 'cookie', 'mcp-session-id']) headers.delete(name);
      }
      const signal =
        lifecycle && init?.signal
          ? AbortSignal.any([lifecycle, init.signal])
          : (lifecycle ?? init?.signal);
      const response = await fetch(url, { ...init, headers, signal, redirect: 'error' });
      if (
        isResource &&
        authProvider &&
        typeof init?.body === 'string' &&
        (response.status === 401 || response.status === 403) &&
        JSON.parse(init.body).method === 'tools/call'
      ) {
        // The SDK may resend a message after authorization succeeds. Never replay a tool call implicitly.
        await response.body?.cancel();
        throw new StreamableHTTPError(response.status, 'MCP tool call requires authorization');
      }
      return response;
    },
  });
}

export async function connectStreamableHttpMcp(
  config: StreamableHttpMcpConfig,
  timeout: number,
  signal: AbortSignal
): Promise<McpConnectionV1> {
  const provider = config.oauth
    ? mcpOAuthProvider(config.serverId, new URL(config.url), config.oauth)
    : undefined;
  const startup = new AbortController();
  const abortStartup = () => startup.abort(signal.reason);
  const transport = createHttpTransport(config, provider, startup.signal);
  const client = new Client({ name: MCP_CLIENT_NAME, version: PACKAGE_VERSION });
  let resolveClosed!: () => void;
  const closed = new Promise<void>(resolve => {
    resolveClosed = resolve;
  });
  client.onclose = resolveClosed;
  const timer = setTimeout(() => {
    startup.abort(new McpError(ErrorCode.RequestTimeout, 'MCP HTTP startup timed out'));
  }, timeout);
  timer.unref();
  try {
    signal.throwIfAborted();
    signal.addEventListener('abort', abortStartup, { once: true });
    // SDK request options cover initialize but not the following initialized notification.
    await client.connect(transport, { signal: startup.signal, timeout });
    startup.signal.throwIfAborted();
  } catch (error) {
    await client.close();
    throw safeError(
      config,
      'connect',
      startup.signal.aborted ? startup.signal.reason : error,
      signal
    );
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abortStartup);
  }

  return {
    closed,
    async listTools(signal) {
      const tools: McpListedToolV1[] = [];
      const seen = new Set<string>();
      const request = { signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]), timeout };
      let cursor: string | undefined;
      try {
        for (let page = 0; page < MAX_LIST_PAGES; page++) {
          const result = await client.listTools(cursor ? { cursor } : undefined, request);
          tools.push(...result.tools);
          cursor = result.nextCursor;
          if (!cursor) return tools;
          if (seen.has(cursor)) break;
          seen.add(cursor);
        }
      } catch (error) {
        throw safeError(config, 'list', error, signal);
      }
      throw new FirstPartyMcpAdapterError(
        'ORION_MCP_DISCOVERY_LIMIT',
        `MCP server ${config.serverId} exceeded the tool discovery page limit.`
      );
    },
    async callTool(name, args, signal) {
      try {
        return await client.callTool({ name, arguments: args }, undefined, { signal, timeout });
      } catch (error) {
        if (error instanceof StreamableHTTPError && [401, 404].includes(error.code ?? 0))
          await client.close();
        throw safeError(config, 'call', error, signal);
      }
    },
    async close() {
      // A DELETE is best effort and must never extend the runtime's shutdown budget.
      try {
        if (transport.sessionId) {
          await Promise.race([
            transport.terminateSession(),
            new Promise<void>(resolve => {
              const timer = setTimeout(resolve, Math.min(timeout, 500));
              timer.unref();
            }),
          ]);
        }
      } catch {
        // Stateless services and some proxies do not support DELETE.
      } finally {
        await client.close();
      }
    },
  };
}

function safeError(
  config: StreamableHttpMcpConfig,
  phase: 'connect' | 'list' | 'call',
  error: unknown,
  signal: AbortSignal
): Error {
  if (signal.aborted)
    return new FirstPartyMcpAdapterError('ORION_MCP_ABORTED', `MCP ${phase} cancelled.`);
  if (error instanceof FirstPartyMcpAdapterError) return error;
  const status = error instanceof StreamableHTTPError ? error.code : undefined;
  const prefix = `MCP server ${config.serverId}`;
  if (status === 401 || error instanceof UnauthorizedError) {
    if (config.oauth) return oauthLoginRequired(config.serverId);
    return new FirstPartyMcpAdapterError(
      'ORION_MCP_AUTH_REQUIRED',
      `${prefix} requires valid credentials. Check this server's authentication settings.`
    );
  }
  if (status === 403) {
    return new FirstPartyMcpAdapterError(
      'ORION_MCP_ACCESS_DENIED',
      `${prefix} denied access. Check this account's server permissions.`
    );
  }
  if (status === 404 && phase === 'call') {
    return new FirstPartyMcpAdapterError(
      'ORION_MCP_SESSION_LOST',
      `${prefix} lost the remote session. The call outcome is unknown. Verify its effects before retrying.`
    );
  }
  if (
    (error instanceof McpError && error.code === ErrorCode.RequestTimeout) ||
    (error instanceof Error && error.name === 'TimeoutError')
  ) {
    return new FirstPartyMcpAdapterError(
      'ORION_MCP_REQUEST_TIMEOUT',
      `${prefix} timed out during ${phase}.${phase === 'call' ? ' Verify its effects before retrying.' : ''}`
    );
  }
  // SDK errors may embed URLs, response bodies or server-supplied messages.
  return new FirstPartyMcpAdapterError(
    'ORION_MCP_HTTP_ERROR',
    `${prefix} failed during ${phase}.${phase === 'call' ? ' The call outcome is unknown. Verify its effects before retrying.' : ''}`
  );
}
