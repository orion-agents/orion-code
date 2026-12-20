import { createHash, randomBytes } from 'node:crypto';
import {
  constants,
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import { OAuthTokensSchema, type OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import { getConfigDir } from '../../product/paths';
import { atomicWriteFileSync } from '../../services/atomic-write';
import { FirstPartyMcpAdapterError } from './adapter-error';

export interface McpOAuthConfig {
  readonly clientId: string;
  readonly issuer: string;
  readonly redirectPort: number;
}

export function oauthLoginRequired(serverId: string): FirstPartyMcpAdapterError {
  return new FirstPartyMcpAdapterError(
    'ORION_MCP_AUTH_REQUIRED',
    `MCP server ${serverId} requires login. Run orion mcp login ${serverId}, then reconnect.`
  );
}

export function mcpOAuthProvider(
  serverId: string,
  resource: URL,
  config: McpOAuthConfig,
  onAuthorizationUrl?: (url: URL) => void
): OAuthClientProvider {
  const issuer = new URL(config.issuer);
  const redirectUrl = `http://127.0.0.1:${config.redirectPort}/callback`;
  const state = randomBytes(32).toString('base64url');
  const directory = join(getConfigDir(), 'mcp-credentials');
  const identity = createHash('sha256')
    .update(JSON.stringify([serverId, resource.href, issuer.href, config.clientId]))
    .digest('hex');
  const file = join(directory, identity + '.json');
  let verifier: string | undefined;
  let readToken: string | undefined;

  function privateDirectory(create: boolean): void {
    if (create) mkdirSync(directory, { recursive: true, mode: 0o700 });
    const stat = lstatSync(directory);
    if (!stat.isDirectory() || (process.platform !== 'win32' && (stat.mode & 0o077) !== 0)) {
      throw new Error('Insecure MCP credentials directory');
    }
  }

  function readRecord(): string | undefined {
    try {
      privateDirectory(false);
      const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const stat = fstatSync(fd);
        if (
          !stat.isFile() ||
          stat.size > 64 * 1024 ||
          (process.platform !== 'win32' && (stat.mode & 0o077) !== 0)
        ) {
          throw new Error('Insecure MCP credentials file');
        }
        return readFileSync(fd, 'utf8');
      } finally {
        closeSync(fd);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw new FirstPartyMcpAdapterError(
        'ORION_MCP_CREDENTIAL_STORE',
        `Could not read private credentials for MCP server ${serverId}.`
      );
    }
  }

  return {
    redirectUrl,
    clientMetadata: { redirect_uris: [redirectUrl], token_endpoint_auth_method: 'none' },
    state: () => state,
    clientInformation: () => ({ client_id: config.clientId, issuer: issuer.href }),
    tokens() {
      readToken = readRecord();
      if (readToken === undefined) return undefined;
      try {
        return OAuthTokensSchema.parse(JSON.parse(readToken));
      } catch {
        throw oauthLoginRequired(serverId);
      }
    },
    saveTokens(tokens: OAuthTokens) {
      try {
        privateDirectory(true);
        atomicWriteFileSync(file, JSON.stringify(tokens), { mode: 0o600, fsync: true });
      } catch {
        throw new FirstPartyMcpAdapterError(
          'ORION_MCP_CREDENTIAL_STORE',
          `Could not save private credentials for MCP server ${serverId}.`
        );
      }
    },
    invalidateCredentials(scope) {
      if (scope === 'verifier' || scope === 'all') verifier = undefined;
      if ((scope === 'tokens' || scope === 'all') && readToken && readRecord() === readToken) {
        try {
          unlinkSync(file);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      }
    },
    saveCodeVerifier(value) {
      verifier = value;
    },
    codeVerifier() {
      if (!verifier) throw oauthLoginRequired(serverId);
      return verifier;
    },
    redirectToAuthorization(url) {
      if (!onAuthorizationUrl) throw oauthLoginRequired(serverId);
      if (url.origin !== issuer.origin || url.username || url.password || url.hash) {
        throw new FirstPartyMcpAdapterError(
          'ORION_MCP_OAUTH_ISSUER',
          `MCP server ${serverId} returned an authorization URL outside the configured issuer.`
        );
      }
      onAuthorizationUrl(url);
    },
  };
}
