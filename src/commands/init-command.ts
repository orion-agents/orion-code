import { lstatSync } from 'node:fs';
import { createInterface, type Interface } from 'node:readline/promises';
import { atomicWriteFileSync } from '../services/atomic-write';
import { ensureConfigDir, getGlobalConfigPath } from '../services/config-dir';
import { withFileLockSync } from '../services/file-lock';
import { serializeGlobalConfigDocumentStrict } from '../services/global-config';
import { ModelClientPool, resolveProviderCredential } from '../services/model-client-pool';
import type { ProviderConfig } from '../services/model-registry';

function isProviderUrl(value: string): boolean {
  try {
    const url = new URL(value.trim());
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

function exists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function existingProfile(path: string): number {
  console.error(`Configuration already exists at ${path}. Edit that file to change the model.`);
  return 1;
}

async function ask(
  terminal: Interface,
  signal: AbortSignal,
  prompt: string,
  validate: (value: string) => string | undefined
): Promise<string> {
  for (;;) {
    const value = (await terminal.question(`${prompt}: `, { signal })).trim();
    const error = validate(value);
    if (!error) return value;
    console.error(error);
  }
}

/** Configure the first model without changing an existing profile or storing a literal key. */
export async function runInitCommand(): Promise<number> {
  const path = getGlobalConfigPath();
  if (exists(path)) return existingProfile(path);
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.error('Run orion init in an interactive terminal, or create orion.yaml directly.');
    return 1;
  }

  console.log('Set up Orion Code');
  const terminal = createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: true,
  });
  const cancellation = new AbortController();
  const cancelSetup = () => cancellation.abort();
  terminal.once('SIGINT', cancelSetup);
  terminal.once('close', cancelSetup);
  const { signal } = cancellation;
  try {
    const endpoint = await ask(
      terminal,
      signal,
      'OpenAI-compatible provider URL [https://api.openai.com/v1]',
      value =>
        value && !isProviderUrl(value)
          ? 'Enter an HTTP or HTTPS API base URL without credentials, a query, or a fragment.'
          : undefined
    );
    const model = await ask(terminal, signal, 'Model ID', value =>
      value ? undefined : 'Enter the model ID given by your provider.'
    );
    const variable = await ask(
      terminal,
      signal,
      'API key environment variable name [for example OPENAI_API_KEY]',
      value =>
        /^[A-Za-z_][A-Za-z0-9_]*$/u.test(value)
          ? undefined
          : 'Enter the variable name that contains your key.'
    );
    const provider: ProviderConfig = {
      id: 'provider',
      protocol: 'openai-completions',
      baseUrl: (endpoint || 'https://api.openai.com/v1').replace(/\/$/u, ''),
      apiKey: `$${variable}`,
    };
    const credential = resolveProviderCredential(provider.apiKey);
    if (!credential.apiKey) {
      console.error(credential.error);
      return 1;
    }

    const document = serializeGlobalConfigDocumentStrict({
      providers: [provider],
      models: [{ id: model, provider: provider.id, model }],
      defaultModel: model,
    });
    const checkConnection = await ask(
      terminal,
      signal,
      'Test the connection with one model request before saving? [y/N]',
      value => (/^(?:y(?:es)?|n(?:o)?)?$/iu.test(value) ? undefined : 'Enter yes or no.')
    );
    if (/^y/iu.test(checkConnection)) {
      try {
        const result = await new ModelClientPool().getClient(provider).chat.completions.create(
          {
            model,
            messages: [{ role: 'user', content: 'Reply with OK.' }],
            max_tokens: 32,
          },
          { timeout: 10_000, maxRetries: 0, signal }
        );
        if (!result.choices?.length) throw new Error('Empty model response');
      } catch (error) {
        signal.throwIfAborted();
        const status = (error as { status?: unknown } | null)?.status;
        console.error(
          `Connection test failed${typeof status === 'number' ? ` (HTTP ${status})` : ''}. Check the provider URL, model ID and ${variable}.`
        );
        return 1;
      }
    }

    signal.throwIfAborted();
    ensureConfigDir();
    withFileLockSync(path, () => {
      atomicWriteFileSync(path, document, { mode: 0o600, fsync: true, createOnly: true });
    });
  } catch (error) {
    if (signal.aborted) {
      console.log('Setup cancelled.');
      return 130;
    }
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return existingProfile(path);
    throw error;
  } finally {
    terminal.close();
  }
  console.log(`Configuration saved to ${path}. Run orion to start.`);
  return 0;
}
