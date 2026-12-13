const assert = require('node:assert/strict');
const { test } = require('node:test');
const { modelEnvironment, setupModelProfile } = require('../src/model-setup.js');

test('keeps model credentials out of RPC and preserves the working credential after rejection', async () => {
  const storage = new Map();
  const secrets = {
    get: async name => storage.get(name),
    store: async (name, value) => storage.set(name, value),
  };
  const oldVariable = 'ORION_VSCODE_KEY_' + 'E'.repeat(32);
  const oldKey = 'old fixture key';
  const configured = {
    path: '/fixture/orion.yaml',
    defaultModel: 'fixture',
    models: [{ id: 'fixture', model: 'model-old', providerId: 'fixture-provider' }],
    providers: [{
      id: 'fixture-provider',
      baseUrl: 'https://example.test/v1',
      keyVariable: oldVariable,
      credentialAvailable: true,
    }],
  };
  const native = async (key, shouldReject) => {
    const entered = ['https://example.test/v1', 'model-updated', key];
    const records = [];
    const result = setupModelProfile({
      async showQuickPick(items) {
        return items.find(item => item.profile || item.provider || item.method === 'secret');
      },
      async showInputBox(options) {
        if (entered.length === 1) assert.equal(options.password, true);
        return entered.shift();
      },
    }, secrets, async () => {
      const env = await modelEnvironment(secrets);
      return {
        supportsModelSetup: true,
        dispose() {},
        agent: { async request(method, params) {
          records.push([method, params]);
          if (method === '_orion/model_config/list') return configured;
          assert.equal(method, '_orion/model_config/save');
          assert.equal(env[params.keyVariable], key);
          assert.equal(env[oldVariable], oldKey);
          if (shouldReject) {
            throw Object.assign(new Error('The provider rejected the credential.'), { code: -32600 });
          }
          configured.models[0].model = params.model;
          configured.providers[0].keyVariable = params.keyVariable;
          return {};
        } },
      };
    });
    if (shouldReject) {
      await assert.rejects(result, /rejected the credential/);
      assert.equal(configured.models[0].model, 'model-old');
      assert.equal((await modelEnvironment(secrets))[records.at(-1)[1].keyVariable], undefined);
    } else {
      assert.equal(await result, true);
      assert.equal(records.at(-1)[0], '_orion/model_config/list');
      assert.equal(configured.models[0].model, 'model-updated');
      assert.equal((await modelEnvironment(secrets))[configured.providers[0].keyVariable], key);
    }
    assert.equal(JSON.stringify(records).includes(key), false);
  };
  await secrets.store('orion.model-provider-credentials', JSON.stringify({ [oldVariable]: oldKey }));
  await native('rejected fixture key', true);
  await native('replacement fixture key', false);
});
