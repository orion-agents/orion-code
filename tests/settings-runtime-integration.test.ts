import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { createServer } from 'node:http';
import { tmpdir } from 'os';
import { join } from 'path';
import { findCommand } from '../src/commands';
import type { CommandContext } from '../src/commands/types';
import { Store } from '../src/framework/store';
import { createProductUiRuntime } from '../src/runtime/product-bootstrap';
import type { UiEventSink } from '../src/runtime/ui-events';
import {
  WorkspaceRuntimeKernelV1,
  type WorkspaceSettingsRuntimeParticipantV1,
} from '../src/runtime/workspace-runtime-kernel';
import { loadConfig } from '../src/services/config';
import { loadGlobalConfig, updateGlobalConfig } from '../src/services/global-config';
import { SettingsCoordinatorV1 } from '../src/services/settings-coordinator';
import type { SettingsOperationV1 } from '../src/services/settings-document-repository';
import {
  createSession,
  loadSessionMeta,
  updateSessionEffort,
  updateSessionModel,
} from '../src/services/session-storage';

describe('Settings runtime integration', () => {
  let root: string;
  let configRoot: string;
  let previousConfigRoot: string | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'orion-settings-runtime-project-'));
    configRoot = mkdtempSync(join(tmpdir(), 'orion-settings-runtime-config-'));
    previousConfigRoot = process.env.ORION_CODE_CONFIG_DIR;
    process.env.ORION_CODE_CONFIG_DIR = configRoot;
  });

  afterEach(() => {
    if (previousConfigRoot === undefined) delete process.env.ORION_CODE_CONFIG_DIR;
    else process.env.ORION_CODE_CONFIG_DIR = previousConfigRoot;
    rmSync(root, { recursive: true, force: true });
    rmSync(configRoot, { recursive: true, force: true });
  });

  it('updates only the model field in locked Session metadata', () => {
    const session = createSession(root, 'model-before');
    expect(updateSessionEffort(session.id, 'high')).toMatchObject({ effortPreference: 'high' });

    const updated = updateSessionModel(session.id, ' model-after ');

    expect(updated).toMatchObject({ model: 'model-after', effortPreference: 'high' });
    expect(loadSessionMeta(session.id)).toMatchObject({
      model: 'model-after',
      effortPreference: 'high',
    });
    expect(() => updateSessionModel(session.id, '   ')).toThrow('must not be empty');
    expect(loadSessionMeta(session.id)?.model).toBe('model-after');
  });

  it('keeps ordinary /model Session-scoped and leaves the global default unchanged', async () => {
    updateGlobalConfig({ defaultModel: 'glm-5' });
    const config = loadConfig({ apiKey: 'test-key', model: 'glm-5' });
    const store = new Store({ config, tools: [], currentModel: 'glm-5' });
    const session = createSession(root, 'glm-5');
    const setModel = jest.fn();
    const ctx: CommandContext = {
      cwd: root,
      config,
      store,
      llm: { getModel: jest.fn(() => 'glm-5'), setModel } as unknown as CommandContext['llm'],
      getSession: () => session,
      ensureSession: () => session,
    };

    const result = await findCommand('model')!.execute(ctx, 'opus');

    expect(result).toMatchObject({ success: true });
    expect(setModel).toHaveBeenCalledWith('claude-opus-4-8');
    expect(store.getSnapshot().currentModel).toBe('claude-opus-4-8');
    expect(session.model).toBe('claude-opus-4-8');
    expect(loadSessionMeta(session.id)?.model).toBe('claude-opus-4-8');
    expect(loadGlobalConfig().defaultModel).toBe('glm-5');
  });

  it('bootstraps and restores effort as session > project > global > model default', async () => {
    writeRuntimeConfig({ globalEffort: 'low', projectEffort: 'high' });
    const projectRuntime = await createProductUiRuntime({ cwd: root });
    expect(projectRuntime.store.getSnapshot()).toMatchObject({
      effortPreference: 'high',
      resolvedEffort: { requested: 'high', effective: 'high', source: 'project' },
    });

    const session = createSession(root, 'reasoner');
    updateSessionEffort(session.id, 'minimal');
    projectRuntime.setSession(loadSessionMeta(session.id));
    expect(projectRuntime.store.getSnapshot()).toMatchObject({
      effortPreference: 'minimal',
      resolvedEffort: { requested: 'minimal', effective: 'minimal', source: 'session' },
    });
    projectRuntime.setSession(null);
    await projectRuntime.shutdown();

    writeRuntimeConfig({ globalEffort: 'low' });
    const globalRuntime = await createProductUiRuntime({ cwd: root });
    expect(globalRuntime.store.getSnapshot()).toMatchObject({
      effortPreference: 'low',
      resolvedEffort: { requested: 'low', effective: 'low', source: 'global' },
    });
    await globalRuntime.shutdown();

    writeRuntimeConfig({});
    const modelRuntime = await createProductUiRuntime({ cwd: root });
    expect(modelRuntime.store.getSnapshot()).toMatchObject({
      effortPreference: 'auto',
      resolvedEffort: { requested: 'auto', effective: 'medium', source: 'model-default' },
    });
    await modelRuntime.shutdown();
  });

  it('keeps default-model changes separate from current Sessions and restores the internal default on unset', async () => {
    writeRuntimeConfig({});
    const runtime = await createProductUiRuntime({ cwd: root });
    const current = runtime.ensureSession();
    expect(current.model).toBe('reasoner');

    const ctx: CommandContext = {
      cwd: root,
      config: runtime.config,
      store: runtime.store,
      llm: runtime.llm,
      compactCoordinator: runtime.compactCoordinator,
      modelCoordinator: runtime.modelCoordinator,
      getSession: runtime.getSession,
      ensureSession: runtime.ensureSession,
      describeSettings: runtime.describeSettings,
      updateSettings: runtime.updateSettings,
    };
    const changed = await findCommand('model')!.execute(ctx, 'alternate --default');

    expect(changed).toMatchObject({ success: true });
    expect(current.model).toBe('reasoner');
    expect(runtime.store.getSnapshot().currentModel).toBe('reasoner');
    expect(runtime.describeSettings!().sections.defaults.model.effectiveValue).toBe('alternate');

    runtime.setSession(null);
    const next = runtime.ensureSession();
    expect(next.model).toBe('alternate');

    const beforeReset = runtime.describeSettings!();
    await runtime.updateSettings!({
      requestId: 'test:default-model:unset',
      expectedRevision: beforeReset.revision,
      operations: [{ op: 'unset', key: 'defaults.model' }],
    });
    expect(next.model).toBe('alternate');
    expect(runtime.store.getSnapshot().currentModel).toBe('alternate');

    runtime.setSession(null);
    expect(runtime.ensureSession().model).toBe('gpt-4o');
    await runtime.shutdown();
  });

  it('uses the internal default immediately and after restart when an explicit default is unset', async () => {
    writeRuntimeConfig({ defaultModel: 'alternate' });
    const runtime = await createProductUiRuntime({ cwd: root });
    expect(runtime.describeSettings!().sections.defaults.model.effectiveValue).toBe('alternate');

    const before = runtime.describeSettings!();
    await runtime.updateSettings!({
      requestId: 'test:default-model:baseline-unset',
      expectedRevision: before.revision,
      operations: [{ op: 'unset', key: 'defaults.model' }],
    });

    expect(runtime.config.model).toBe('gpt-4o');
    expect(runtime.ensureSession().model).toBe('gpt-4o');
    await runtime.shutdown();

    const restarted = await createProductUiRuntime({ cwd: root });
    expect(restarted.config.model).toBe('gpt-4o');
    expect(restarted.ensureSession().model).toBe('gpt-4o');
    await restarted.shutdown();
  });

  it('validates a same-batch effort against the candidate default model before persistence', async () => {
    writeRuntimeConfig({ alternateSupportedLevels: ['low'] });
    const documentPath = join(configRoot, 'orion.yaml');
    const runtime = await createProductUiRuntime({ cwd: root });
    const before = runtime.describeSettings!();
    const originalBytes = readFileSync(documentPath, 'utf8');

    await expect(
      runtime.updateSettings!({
        requestId: 'test:model-effort:candidate-validation',
        expectedRevision: before.revision,
        operations: [
          { op: 'set', key: 'defaults.model', value: 'alternate' },
          { op: 'set', key: 'defaults.effort', value: 'high' },
        ],
      })
    ).rejects.toMatchObject({ status: 422, code: 'settings_rejected' });
    expect(readFileSync(documentPath, 'utf8')).toBe(originalBytes);
    expect(runtime.describeSettings!().sections.defaults.model.effectiveValue).toBe('reasoner');
    await runtime.shutdown();
  });

  it('fails startup closed without overwriting invalid configuration bytes', async () => {
    const documentPath = join(configRoot, 'orion.yaml');
    const invalidBytes = '{"apiKey":"must-not-be-overwritten"';
    writeFileSync(documentPath, invalidBytes);

    await expect(createProductUiRuntime({ cwd: root })).rejects.toThrow(
      'Invalid Orion configuration field'
    );
    expect(readFileSync(documentPath, 'utf8')).toBe(invalidBytes);
  });

  it('routes project and global effort mutations through the product Settings coordinator', async () => {
    writeRuntimeConfig({});
    const runtime = await createProductUiRuntime({ cwd: root });
    const session = runtime.ensureSession();
    const ctx: CommandContext = {
      cwd: root,
      config: runtime.config,
      store: runtime.store,
      llm: runtime.llm,
      getSession: () => session,
      ensureSession: () => session,
      describeSettings: runtime.describeSettings,
      updateSettings: runtime.updateSettings,
    };

    expect(await findCommand('effort')!.execute(ctx, 'high --project')).toMatchObject({
      success: true,
    });
    expect(loadGlobalConfig().projects?.[root]?.defaultEffort).toBe('high');
    expect(runtime.store.getSnapshot().resolvedEffort).toMatchObject({
      requested: 'high',
      source: 'project',
    });

    expect(await findCommand('effort')!.execute(ctx, 'auto --project')).toMatchObject({
      success: true,
    });
    expect(await findCommand('effort')!.execute(ctx, 'low --global')).toMatchObject({
      success: true,
    });
    expect(loadGlobalConfig().projects?.[root]?.defaultEffort).toBeUndefined();
    expect(loadGlobalConfig().defaultEffort).toBe('low');
    expect(runtime.store.getSnapshot().resolvedEffort).toMatchObject({
      requested: 'low',
      source: 'global',
    });
    await runtime.shutdown();
  });

  it('rejects a retired tool policy through Settings without writing the profile', async () => {
    writeRuntimeConfig({});
    const documentPath = join(configRoot, 'orion.yaml');
    const runtime = await createProductUiRuntime({ cwd: root });

    try {
      const originalBytes = readFileSync(documentPath, 'utf8');
      const before = runtime.describeSettings!();
      const retiredOperation = {
        op: 'set',
        key: 'permissions.toolConfirmation',
        value: 'deny',
      } as unknown as SettingsOperationV1;
      await expect(
        runtime.updateSettings!({
          requestId: 'test:retired-tool-policy',
          expectedRevision: before.revision,
          operations: [retiredOperation],
        })
      ).rejects.toMatchObject({ status: 400, code: 'settings_invalid_operation' });
      expect(readFileSync(documentPath, 'utf8')).toBe(originalBytes);
      expect(runtime.config.toolConfirmation).toBe('allow');
    } finally {
      await runtime.shutdown();
    }
  });

  it('restores pre-write live effort when applying the new Settings state fails', async () => {
    writeRuntimeConfig({ globalEffort: 'low' });
    const documentPath = join(configRoot, 'orion.yaml');
    const runtime = await createProductUiRuntime({ cwd: root });
    runtime.ensureSession();
    const setEffort = jest.spyOn(runtime.store, 'setEffort').mockImplementationOnce(() => {
      throw new Error('controlled effort apply failure');
    });
    const originalBytes = readFileSync(documentPath, 'utf8');
    const before = runtime.describeSettings!();

    await expect(
      runtime.updateSettings!({
        requestId: 'test:runtime-rollback:effort',
        expectedRevision: before.revision,
        operations: [{ op: 'set', key: 'defaults.effort', value: 'high' }],
      })
    ).rejects.toMatchObject({ status: 422, code: 'settings_rejected' });

    expect(setEffort).toHaveBeenCalledTimes(2);
    expect(readFileSync(documentPath, 'utf8')).toBe(originalBytes);
    expect(runtime.store.getSnapshot().resolvedEffort).toMatchObject({
      requested: 'low',
      source: 'global',
    });
    await runtime.shutdown();
  });

  it('shares one Workspace kernel, Settings watcher, model pool, and provider gate across Session runtimes', async () => {
    writeRuntimeConfig({ globalEffort: 'low' });
    const workspaceRuntime = await createProductUiRuntime({ cwd: root });
    const kernel = workspaceRuntime.workspaceRuntimeKernel;
    expect(kernel).toBeDefined();
    const sessionRuntime = await createProductUiRuntime({
      cwd: root,
      workspaceRuntimeKernel: kernel!,
    });
    const releaseBusyProbe = sessionRuntime.bindSettingsRuntimeIdleProbe!(() => false);

    try {
      expect(sessionRuntime.workspaceRuntimeKernel).toBe(kernel);
      expect(sessionRuntime.settingsCoordinator).toBe(workspaceRuntime.settingsCoordinator);
      expect(sessionRuntime.config.modelClientPool).toBe(workspaceRuntime.config.modelClientPool);
      expect(sessionRuntime.llm?.resilience).toBe(workspaceRuntime.llm?.resilience);
      expect(kernel!.diagnostics()).toMatchObject({
        participantCount: 2,
        ownerReleased: false,
        closed: false,
      });

      const before = workspaceRuntime.describeSettings!();
      expect(before.sections.defaults.effort).toMatchObject({
        writable: false,
        blockedReason: 'runtime_busy',
      });
      await workspaceRuntime.updateSettings!({
        requestId: 'test:workspace-kernel:default-model',
        expectedRevision: before.revision,
        operations: [{ op: 'set', key: 'defaults.model', value: 'alternate' }],
      });
      expect(workspaceRuntime.config.model).toBe('alternate');
      expect(sessionRuntime.config.model).toBe('alternate');

      await expect(
        workspaceRuntime.updateSettings!({
          requestId: 'test:workspace-kernel:busy-effort',
          expectedRevision: workspaceRuntime.describeSettings!().revision,
          operations: [{ op: 'set', key: 'defaults.effort', value: 'high' }],
        })
      ).rejects.toMatchObject({ status: 409, code: 'runtime_busy' });
    } finally {
      releaseBusyProbe();
      await sessionRuntime.shutdown();
      expect(kernel!.diagnostics()).toMatchObject({ participantCount: 1, closed: false });
      await workspaceRuntime.shutdown();
    }

    expect(kernel!.diagnostics()).toMatchObject({
      participantCount: 0,
      ownerReleased: true,
      closed: true,
    });
  });

  it('allows an independent Session to finish during shared-provider retry backoff', async () => {
    const requests: string[] = [];
    let markFirstResponse!: () => void;
    const firstResponse = new Promise<void>(ready => (markFirstResponse = ready));
    const provider = createServer(async (request, response) => {
      if (request.method === 'GET') {
        response.writeHead(200, { 'content-type': 'application/json' }).end('{"data":[]}');
        return;
      }
      let body = '';
      for await (const bytes of request) body += bytes;
      const { messages } = JSON.parse(body) as { messages: { role: string; content: string }[] };
      const prompt = messages.filter(message => message.role === 'user').at(-1)?.content ?? '';
      requests.push(prompt);
      if (prompt === 'Wait for retry.') {
        // A request-local retry delay lets another Session use the same provider.
        response
          .writeHead(500, {
            'content-type': 'application/json',
            'retry-after': '8',
          })
          .end('{"error":{"message":"Fixture request failed transiently"}}');
        markFirstResponse();
        return;
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const event = {
        id: 'peer-reply',
        model: 'reasoner-wire',
        choices: [{ index: 0, delta: { content: 'Peer completed.' }, finish_reason: 'stop' }],
      };
      response.end(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`);
    });
    await new Promise<void>(ready => provider.listen(0, '127.0.0.1', ready));
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('No fixture provider port.');
    writeRuntimeConfig({ baseUrl: `http://127.0.0.1:${address.port}/v1` });

    const owner = await createProductUiRuntime({ cwd: root });
    const kernel = owner.workspaceRuntimeKernel!;
    const peer = await createProductUiRuntime({ cwd: root, workspaceRuntimeKernel: kernel });
    // Model five concurrent requests so the two Sessions contend for the last slot.
    const busy = await Promise.all(
      Array.from({ length: 5 }, () =>
        kernel.providerRequestGate.acquire({ priority: 0, providerKey: 'fixture-load' })
      )
    );
    const firstAbort = new AbortController();
    const runnerOptions = { approvalHandler: async () => false };
    const firstRunner = owner.createAgentRunner!(createUiEvents(), runnerOptions);
    const peerUi = createUiEvents();
    const peerRunner = peer.createAgentRunner!(peerUi, runnerOptions);
    let firstFinished = false;
    const firstRun = firstRunner
      .runInput('Wait for retry.', { abortSignal: firstAbort.signal })
      .finally(() => (firstFinished = true));
    try {
      await Promise.race([
        firstResponse,
        firstRun.then(() => {
          throw new Error('The first Session ended before the HTTP fixture responded.');
        }),
      ]);
      await peerRunner.runInput('Finish independently.', {
        abortSignal: AbortSignal.timeout(2500),
      });
      expect(requests).toEqual(['Wait for retry.', 'Finish independently.']);
      expect(peerUi.finalize).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ content: 'Peer completed.' })
      );
      expect(firstFinished).toBe(false);
      expect(kernel.providerRequestGate.snapshot()).toMatchObject({
        activeCount: 5,
        waitingCount: 0,
      });
    } finally {
      firstAbort.abort();
      await Promise.allSettled([firstRun]);
      busy.forEach(lease => lease.release());
      try {
        await peer.shutdown();
        await owner.shutdown();
      } finally {
        provider.closeAllConnections();
        await new Promise<void>(closed => provider.close(() => closed()));
      }
    }
  });

  it('does not turn a failed product shutdown into success on retry', async () => {
    writeRuntimeConfig({});
    const runtime = await createProductUiRuntime({ cwd: root });
    const runner = runtime.createAgentRunner!(createUiEvents(), {
      approvalHandler: async () => false,
    });
    const close = jest
      .spyOn(runner, 'close')
      .mockRejectedValue(new Error('controlled close failure'));

    const first = runtime.shutdown();
    const retry = runtime.shutdown();
    expect(retry).toBe(first);
    await expect(first).rejects.toThrow('controlled close failure');
    await expect(retry).rejects.toThrow('controlled close failure');
    expect(close).toHaveBeenCalledTimes(1);
    expect(runtime.workspaceRuntimeKernel?.diagnostics()).toMatchObject({
      participantCount: 0,
      ownerReleased: true,
      closed: true,
    });
  });

  it('fails Workspace Settings recovery closed when an actor compensation fails', async () => {
    writeRuntimeConfig({ globalEffort: 'low' });
    const runtime = await createProductUiRuntime({ cwd: root });
    const kernel = runtime.workspaceRuntimeKernel!;
    const participant = (
      runtimeApply: WorkspaceSettingsRuntimeParticipantV1['runtimeApply']
    ): WorkspaceSettingsRuntimeParticipantV1 => ({
      runtimeIdle: () => true,
      runtimePrepare: () => undefined,
      runtimeApply,
    });
    const releaseCompensationFailure = kernel.registerSettingsRuntime(
      participant(() => () => {
        throw new Error('controlled actor compensation failure');
      })
    );
    const releaseApplyFailure = kernel.registerSettingsRuntime(
      participant(() => {
        throw new Error('controlled later actor apply failure');
      })
    );

    try {
      const before = runtime.describeSettings!();
      await expect(
        runtime.updateSettings!({
          requestId: 'test:workspace-kernel:compensation-failure',
          expectedRevision: before.revision,
          operations: [{ op: 'set', key: 'defaults.globalEffort', value: 'high' }],
        })
      ).rejects.toMatchObject({ status: 503, code: 'settings_recovery_required' });
      expect(runtime.describeSettings!()).toMatchObject({
        state: 'unavailable',
        writable: false,
        diagnostic: { code: 'settings_recovery_required' },
      });
    } finally {
      releaseApplyFailure();
      releaseCompensationFailure();
      await runtime.shutdown();
    }
  });

  it('releases a newly owned Workspace kernel when product bootstrap fails', async () => {
    writeRuntimeConfig({ globalEffort: 'low' });
    let capturedKernel: WorkspaceRuntimeKernelV1 | undefined;
    const originalRegister = WorkspaceRuntimeKernelV1.prototype.registerSettingsRuntime;
    const registerSpy = jest
      .spyOn(WorkspaceRuntimeKernelV1.prototype, 'registerSettingsRuntime')
      .mockImplementation(function (
        this: WorkspaceRuntimeKernelV1,
        participant: WorkspaceSettingsRuntimeParticipantV1
      ) {
        capturedKernel = this;
        return originalRegister.call(this, participant);
      });
    const describeSpy = jest
      .spyOn(SettingsCoordinatorV1.prototype, 'describe')
      .mockImplementationOnce(() => {
        throw new Error('controlled bootstrap failure');
      });

    try {
      await expect(createProductUiRuntime({ cwd: root })).rejects.toThrow(
        'controlled bootstrap failure'
      );
      expect(capturedKernel?.diagnostics()).toMatchObject({
        participantCount: 0,
        ownerReleased: true,
        closed: true,
      });
    } finally {
      describeSpy.mockRestore();
      registerSpy.mockRestore();
    }
  });

  function writeRuntimeConfig(options: {
    globalEffort?: 'low';
    projectEffort?: 'high';
    defaultModel?: 'reasoner' | 'alternate';
    baseUrl?: string;
    alternateSupportedLevels?: Array<'minimal' | 'low' | 'medium' | 'high'>;
  }): void {
    writeFileSync(
      join(configRoot, 'orion.yaml'),
      JSON.stringify(
        {
          schemaVersion: 1,
          defaultModel: options.defaultModel ?? 'reasoner',
          ...(options.globalEffort ? { defaultEffort: options.globalEffort } : {}),
          providers: [
            {
              id: 'test-provider',
              baseUrl: options.baseUrl ?? 'https://example.invalid/v1',
              apiKey: 'test-key',
              protocol: 'openai-completions',
            },
          ],
          models: [
            {
              id: 'gpt-4o',
              provider: 'test-provider',
              model: 'gpt-4o-wire',
            },
            {
              id: 'reasoner',
              provider: 'test-provider',
              model: 'reasoner-wire',
              reasoningEffort: {
                supportedLevels: ['minimal', 'low', 'medium', 'high'],
                defaultLevel: 'medium',
              },
            },
            {
              id: 'alternate',
              provider: 'test-provider',
              model: 'alternate-wire',
              reasoningEffort: {
                supportedLevels: options.alternateSupportedLevels ?? [
                  'minimal',
                  'low',
                  'medium',
                  'high',
                ],
                defaultLevel: 'low',
              },
            },
          ],
          ...(options.projectEffort
            ? { projects: { [root]: { defaultEffort: options.projectEffort } } }
            : {}),
        },
        null,
        2
      )
    );
  }

  function createUiEvents(): UiEventSink {
    return {
      append: jest.fn(() => 'entry'),
      update: jest.fn(),
      finalize: jest.fn(),
      remove: jest.fn(),
      replaceTranscript: jest.fn(),
      clearTranscript: jest.fn(),
      setStatus: jest.fn(),
      showSessionPicker: jest.fn(),
      showEditPreview: jest.fn(),
      setProcessing: jest.fn(),
    };
  }
});
