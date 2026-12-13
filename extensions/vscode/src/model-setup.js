const { randomUUID } = require('node:crypto');

const KEYS = 'orion.model-provider-credentials';
const MANAGED_VARIABLE = /^ORION_VSCODE_KEY_[A-F0-9]{32}$/;

async function readKeys(secrets) {
  const saved = await secrets?.get(KEYS);
  return Object.fromEntries(Object.entries(saved ? JSON.parse(saved) : {}).filter(([name, value]) =>
    MANAGED_VARIABLE.test(name) && typeof value === 'string' && value.length > 0));
}

async function modelEnvironment(secrets) {
  return { ...process.env, ...await readKeys(secrets) };
}

async function setupModelProfile(window, secrets, openConnection) {
  const request = async (method, input) => {
    const link = await openConnection();
    try {
      if (!link.supportsModelSetup) throw new Error('Update Orion CLI for in-editor model configuration.');
      return await link.agent.request(method, input, {
        cancellationSignal: AbortSignal.timeout(20000), stopWaitingOnCancel: true,
      });
    } finally {
      link.dispose();
    }
  };
  const config = await request('_orion/model_config/list', {});
  const selected = await window.showQuickPick([
    { label: 'Add a model profile' },
    ...config.models.map(profile => ({
      label: profile.id, description: profile.id === config.defaultModel ? 'Default' : profile.providerId, profile,
    })),
  ], { title: 'Orion Code · Configure Models', placeHolder: config.path });
  if (!selected) return false;
  const previous = selected.profile;
  const input = (prompt, value, validateInput, password = false) => window.showInputBox({
    title: 'Orion Code · Configure Models', prompt, value, validateInput, password, ignoreFocusOut: true,
  });
  const required = value => value.trim() ? undefined : 'A value is required.';
  const id = previous?.id ?? await input('Profile name shown in Orion', undefined, required);
  if (!id) return false;
  if (!previous && config.models.some(profile => profile.id === id.trim())) {
    throw new Error('This profile already exists. Select it from Configure Models to edit it.');
  }
  const providers = [
    ...config.providers.map(provider => ({ label: provider.id, description: provider.baseUrl, provider })),
    { label: 'Add a provider' },
  ];
  const choice = config.providers.length
    ? await window.showQuickPick(providers, {
      title: 'Orion Code · Model Provider',
      placeHolder: previous ? 'Current provider: ' + previous.providerId : 'Select a provider',
    })
    : providers[0];
  if (!choice) return false;
  const provider = choice.provider;
  const providerId = provider?.id ?? await input('Provider name', undefined, required);
  if (!providerId) return false;
  if (!provider && config.providers.some(item => item.id === providerId.trim())) {
    throw new Error('This provider already exists. Select it from the provider list.');
  }
  const baseUrl = await input('OpenAI-compatible API base URL', provider?.baseUrl || 'https://api.openai.com/v1', required);
  if (!baseUrl) return false;
  const model = await input('Model ID sent to the provider', previous?.model, required);
  if (!model) return false;

  const methods = [
    { label: 'Save an API key in VS Code', method: 'secret' },
    { label: 'Use an environment variable', method: 'environment' },
  ];
  if (provider?.credentialAvailable) methods.unshift({ label: 'Keep the current credential', method: 'keep' });
  const credential = await window.showQuickPick(methods, { title: 'Orion Code · Provider Credential' });
  if (!credential) return false;
  let keyVariable;
  let key;
  if (credential.method === 'environment') {
    keyVariable = await input('API key environment variable name', provider?.keyVariable,
      value => /^[A-Za-z_][A-Za-z0-9_]*$/.test(value) ? undefined : 'Enter a variable name such as OPENAI_API_KEY.');
    if (!keyVariable) return false;
  } else if (credential.method === 'secret') {
    key = await input('API key for this provider', undefined, required, true);
    if (!key) return false;
    keyVariable = 'ORION_VSCODE_KEY_' + randomUUID().replaceAll('-', '').toUpperCase();
  }

  let makeDefault = !config.models.length || id === config.defaultModel;
  if (!makeDefault) {
    const decision = await window.showQuickPick([
      { label: 'Test and save without changing the default model', makeDefault: false },
      { label: 'Test, save and make this the default model', makeDefault: true },
    ], { title: 'Orion Code · Save Model Profile' });
    if (!decision) return false;
    makeDefault = decision.makeDefault;
  }
  // The key goes to SecretStorage and the agent environment, never to the Webview or RPC parameters.
  if (key) {
    const keys = await readKeys(secrets);
    await secrets.store(KEYS, JSON.stringify({ ...keys, [keyVariable]: key.trim() }));
  }
  try {
    await request('_orion/model_config/save', {
      id: id.trim(), model: model.trim(), providerId: providerId.trim(), baseUrl: baseUrl.trim(), keyVariable, makeDefault,
    });
  } catch (error) {
    // Invalid parameters are a definite rejection. Keep the credential if delivery is uncertain.
    if (key && [-32600, -32602].includes(error.code)) {
      const keys = await readKeys(secrets);
      delete keys[keyVariable];
      await secrets.store(KEYS, JSON.stringify(keys));
    }
    throw error;
  }
  const readback = await request('_orion/model_config/list', {});
  const profile = readback.models.find(item => item.id === id.trim());
  if (!profile || profile.model !== model.trim() || profile.providerId !== providerId.trim() ||
      (makeDefault && readback.defaultModel !== profile.id)) {
    throw new Error('Model profile was saved but changed before readback. Reopen Configure Models.');
  }
  return true;
}

module.exports = { modelEnvironment, setupModelProfile };
