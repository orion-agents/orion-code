import { readFileSync } from 'node:fs';
import OpenAI from 'openai';
import { ensureConfigDir, getGlobalConfigPath } from '../product/paths';
import { atomicWriteFileSync } from './atomic-write';
import { withFileLockSync } from './file-lock';
import {
  parseGlobalConfigDocumentStrict,
  serializeGlobalConfigDocumentStrict,
  type GlobalConfigDocument,
} from './global-config';
import { ModelClientPool, resolveProviderCredential } from './model-client-pool';
import type { ModelProfile, ProviderConfig } from './model-registry';

const MODEL_PROBE_TIMEOUT_MS = 10_000;

export function isModelProviderUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      (url.protocol === 'https:' || url.protocol === 'http:') &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    );
  } catch {
    return false;
  }
}

function readConfigSource(path: string): Buffer | undefined {
  try {
    return readFileSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function parseDocument(source: Buffer | undefined): GlobalConfigDocument {
  return source ? parseGlobalConfigDocumentStrict(source) : {};
}

export async function testModelProviderConnection(
  provider: ProviderConfig,
  model: string,
  signal?: AbortSignal
): Promise<void> {
  signal?.throwIfAborted();
  const deadline = new AbortController();
  const probeSignal = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
  // The SDK fetch timeout ends at headers. The probe also needs the complete JSON body.
  const timer = setTimeout(() => deadline.abort(), MODEL_PROBE_TIMEOUT_MS);
  try {
    const result = await new ModelClientPool().getClient(provider).chat.completions.create(
      {
        model,
        messages: [{ role: 'user', content: 'Reply with OK.' }],
        max_tokens: 32,
      },
      { timeout: MODEL_PROBE_TIMEOUT_MS, maxRetries: 0, signal: probeSignal }
    );
    if (!result.choices?.length) throw new Error('Empty model response');
  } catch (error) {
    signal?.throwIfAborted();
    const hasHttpStatus = error instanceof OpenAI.APIError && error.status !== undefined;
    if (deadline.signal.aborted && !hasHttpStatus) throw new OpenAI.APIConnectionTimeoutError();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export interface ModelProfileEdit {
  readonly id: string;
  readonly model: string;
  readonly providerId: string;
  readonly baseUrl: string;
  readonly keyVariable?: string;
  readonly makeDefault: boolean;
}

export function listModelProfileSettings() {
  const path = getGlobalConfigPath();
  const document = parseDocument(readConfigSource(path));
  return {
    path,
    defaultModel: document.defaultModel,
    models: ((document.models as ModelProfile[] | undefined) ?? []).map(model => ({
      id: model.id,
      model: model.model,
      providerId: model.provider,
    })),
    providers: ((document.providers as ProviderConfig[] | undefined) ?? []).map(provider => ({
      id: provider.id,
      baseUrl: isModelProviderUrl(provider.baseUrl) ? provider.baseUrl : '',
      keyVariable: /^\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))$/u
        .exec(provider.apiKey)
        ?.slice(1)
        .find(Boolean),
      credentialAvailable: Boolean(resolveProviderCredential(provider.apiKey).apiKey),
    })),
  };
}

export async function saveModelProfileSettings(
  edit: ModelProfileEdit,
  signal?: AbortSignal
): Promise<void> {
  const { id, model, providerId, baseUrl, keyVariable, makeDefault } = edit;
  if (![id, model, providerId].every(value => value && value.trim() === value)) {
    throw new Error('Enter a profile name, a provider name, and the model ID.');
  }
  if (!isModelProviderUrl(baseUrl)) {
    throw new Error('Use an HTTP or HTTPS API URL without credentials, a query, or a fragment.');
  }
  if (keyVariable !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(keyVariable)) {
    throw new Error('Enter the name of the API key environment variable.');
  }
  const path = getGlobalConfigPath();
  const source = readConfigSource(path);
  const document = parseDocument(source);
  const providers = (document.providers as ProviderConfig[] | undefined) ?? [];
  const models = (document.models as ModelProfile[] | undefined) ?? [];
  const previousProvider = providers.find(provider => provider.id === providerId);
  const previousModel = models.find(profile => profile.id === id);
  if (
    !keyVariable &&
    previousProvider &&
    new URL(previousProvider.baseUrl).origin !== new URL(baseUrl).origin
  ) {
    throw new Error('Set a credential explicitly when changing the provider origin.');
  }
  const apiKey = keyVariable ? '$' + keyVariable : previousProvider?.apiKey;
  if (!apiKey) throw new Error('Configure an API key for this provider.');
  const credential = resolveProviderCredential(apiKey);
  if (!credential.apiKey) throw new Error(credential.error);
  const provider: ProviderConfig = {
    ...previousProvider,
    id: providerId,
    baseUrl: baseUrl.replace(/\/$/u, ''),
    apiKey,
    protocol: previousProvider?.protocol ?? 'openai-completions',
  };
  const profile: ModelProfile = { ...previousModel, id, model, provider: providerId };
  const serialized = serializeGlobalConfigDocumentStrict({
    ...document,
    providers: previousProvider
      ? providers.map(item => (item.id === providerId ? provider : item))
      : [...providers, provider],
    models: previousModel
      ? models.map(item => (item.id === id ? profile : item))
      : [...models, profile],
    ...(makeDefault || !models.length ? { defaultModel: id } : {}),
  });

  try {
    await testModelProviderConnection(provider, model, signal);
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof OpenAI.APIConnectionTimeoutError) {
      throw new Error('Model connection test timed out. Check the provider URL and try again.');
    }
    const status = (error as { status?: unknown } | null)?.status;
    if (status === 401 || status === 403) {
      throw new Error('The provider rejected the credential. Check the API key and model access.');
    }
    if (status === 404) {
      throw new Error(
        'The provider could not find the model. Check the API base URL and model ID.'
      );
    }
    const statusDetail = typeof status === 'number' ? ` (HTTP ${status})` : '';
    throw new Error(`Model connection failed${statusDetail}. Check the provider URL and model ID.`);
  }
  signal?.throwIfAborted();
  ensureConfigDir();
  withFileLockSync(
    path,
    () => {
      const latest = readConfigSource(path);
      if (source !== latest && !(source && latest?.equals(source))) {
        throw new Error(
          'Configuration changed during the connection test. Reopen Configure Models.'
        );
      }
      atomicWriteFileSync(path, serialized, { mode: 0o600, fsync: true });
    },
    { waitMs: 10_000 }
  );
}
