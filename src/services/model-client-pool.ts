/**
 * orion code — Model Client Pool v0.2.26
 *
 * Manages per-provider OpenAI client instances so that /model switching
 * can atomically change endpoint, API key, and model ID without leaking
 * the previous client's configuration into the next request.
 *
 * Slice 3 of v0.2.26 plan.
 */

import OpenAI from 'openai';
import type { ProviderConfig } from './model-registry';

// ============================================================================
// Pool
// ============================================================================

export interface PooledClient {
  provider: ProviderConfig;
  client: OpenAI;
  createdAt: number;
}

export class ModelClientPool {
  private clients = new Map<string, PooledClient>();

  /** Get or create an OpenAI client for a provider. */
  getClient(provider: ProviderConfig): OpenAI {
    const credential = resolveProviderCredential(provider.apiKey);
    if (!credential.apiKey) throw new Error(credential.error);
    const existing = this.clients.get(provider.id);
    if (
      existing?.provider.baseUrl === provider.baseUrl &&
      existing.client.apiKey === credential.apiKey
    ) {
      return existing.client;
    }

    const client = new OpenAI({
      baseURL: provider.baseUrl,
      apiKey: credential.apiKey,
      maxRetries: 0,
      timeout: 60_000,
      // No default model — callers must pass the resolved model ID
    });

    this.clients.set(provider.id, { provider, client, createdAt: Date.now() });
    return client;
  }

  /** Invalidate and recreate a provider's client (e.g. after key rotation). */
  invalidate(providerId: string): void {
    this.clients.delete(providerId);
  }

  /** Get the provider config for a client. */
  getProvider(providerId: string): ProviderConfig | undefined {
    return this.clients.get(providerId)?.provider;
  }

  /** Clear all cached clients. */
  clear(): void {
    this.clients.clear();
  }

  get size(): number {
    return this.clients.size;
  }
}

// ============================================================================
// Helpers
// ============================================================================

export function resolveProviderCredential(
  value: string
):
  | { apiKey: string; source: 'environment' | 'literal'; error?: never }
  | { apiKey: ''; source: 'environment' | 'literal'; error: string } {
  if (value.startsWith('$')) {
    const reference = /^\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))$/.exec(value);
    const variable = reference?.[1] ?? reference?.[2];
    if (!variable) {
      return {
        apiKey: '',
        source: 'environment',
        error: 'Invalid provider API key environment reference.',
      };
    }
    const apiKey = process.env[variable]?.trim();
    return apiKey
      ? { apiKey, source: 'environment' }
      : {
          apiKey: '',
          source: 'environment',
          error: `Missing environment variable ${variable} for the provider API key.`,
        };
  }
  const apiKey = value.trim();
  return apiKey
    ? { apiKey, source: 'literal' }
    : {
        apiKey: '',
        source: 'literal',
        error: 'Missing API key. Set it in ~/.orion-code/orion.yaml.',
      };
}
