import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { Store } from '../src/framework/store';
import { createBuiltinToolCatalogV1 } from '../src/runtime/builtin-tool-provider';
import { ModelCoordinator, resolveProfileSafeInputBudget } from '../src/runtime/model-coordinator';
import { OrionSessionRunnerV1 } from '../src/runtime/orion-session-runner';
import { createProductOrionRuntimeV1 } from '../src/runtime/product-orion-runtime';
import { SessionComposerControlServiceV1 } from '../src/runtime/session-composer-control';
import type { UiEventSink } from '../src/runtime/ui-events';
import { CompactCoordinator } from '../src/services/compact';
import { loadConfig } from '../src/services/config';
import type { LLMService, Message } from '../src/services/llm';
import { ModelClientPool } from '../src/services/model-client-pool';
import { buildRegistry } from '../src/services/model-registry';
import {
  appendSessionMessages,
  createSession,
  loadSessionCompactCheckpoint,
  loadSessionRestoreBundle,
} from '../src/services/session-storage';
import { estimateMessagesTokens } from '../src/utils/token-estimate';
import { coreTool as readFileTool } from '../src/tools/core/read-file';

describe('model switch durable compaction (#282)', () => {
  test('restores compacted history and the same pending checklist after switching models', async () => {
    const root = mkdtempSync(join(tmpdir(), 'orion-model-switch-durable-'));
    const previousConfig = process.env.ORION_CODE_CONFIG_DIR;
    process.env.ORION_CODE_CONFIG_DIR = join(root, 'config');
    const runners: OrionSessionRunnerV1[] = [];
    try {
      const cwd = join(root, 'project');
      mkdirSync(cwd);
      writeFileSync(join(cwd, 'notes.txt'), 'INSPECTION_EVIDENCE_BEFORE_COMPACT\n');
      const registry = buildRegistry({
        providers: [
          {
            id: 'fixture',
            baseUrl: 'http://127.0.0.1:1/v1',
            apiKey: 'unused',
            protocol: 'openai-completions',
          },
        ],
        models: [
          {
            id: 'source',
            provider: 'fixture',
            model: 'source-api',
            contextWindow: 100_000,
            maxOutputTokens: 4_000,
          },
          {
            id: 'target',
            provider: 'fixture',
            model: 'target-api',
            contextWindow: 60_000,
            maxOutputTokens: 4_000,
          },
        ],
        defaultModel: 'source',
      }).registry!;
      const config = loadConfig({ apiKey: 'unused', model: 'source' });
      config.modelRegistry = registry;
      config.modelClientPool = new ModelClientPool();
      const session = createSession(cwd, 'source');
      appendSessionMessages(
        session.id,
        Array.from({ length: 40 }, (_, index) => ({
          role: index % 2 ? ('assistant' as const) : ('user' as const),
          content: `ORIGINAL_HISTORY_${index} ${'context '.repeat(625)}`,
          timestamp: Date.now() + index,
        }))
      );
      let model = 'source-api';
      const requests: { model: string; history: Message[] }[] = [];
      const steps = [
        { content: 'Inspect notes.txt', activeForm: 'Inspecting notes', status: 'in_progress' },
        { content: 'Check the report', activeForm: 'Checking the report', status: 'pending' },
      ];
      const work = [
        ['todo_write', { todos: steps }],
        ['read_file', { path: 'notes.txt' }],
        ['todo_write', { todos: [{ ...steps[0], status: 'completed' }, steps[1]] }],
      ] as const;
      const llm = {
        chat: jest.fn(async () => ({
          content: 'Earlier discussion covered the context fixture.',
          model,
        })),
        chatStream: jest.fn(async (messages: Message[]) => {
          requests.push({ model, history: structuredClone(messages) });
          const action = work[requests.length - 1];
          if (action) {
            return {
              content: '',
              model,
              toolCalls: [
                {
                  id: `compact-plan-${requests.length}`,
                  type: 'function',
                  function: { name: action[0], arguments: JSON.stringify(action[1]) },
                },
              ],
            };
          }
          return { content: 'Completed locally.', model };
        }),
        getModel: () => model,
        setModel: (value: string) => {
          model = value;
        },
        getMaxTokens: () => 4_000,
        getConfigSummary: () => ({ model }),
        setProviderRequestPreflight: () => undefined,
      } as unknown as LLMService;
      let store = new Store({ config, tools: [], currentModel: 'source' });
      const compactCoordinator = new CompactCoordinator({ modelId: 'source-api', llm });
      const createRunner = (): OrionSessionRunnerV1 => {
        const runner = new OrionSessionRunnerV1({
          getSessionId: () => session.id,
          mode: 'build',
          eventSink: sink(),
          createRuntime: id =>
            createProductOrionRuntimeV1(
              {
                cwd,
                config,
                store,
                llm,
                compactCoordinator,
                toolCatalog: createBuiltinToolCatalogV1([readFileTool], {
                  context: { cwd, config: { name: config.name, mode: config.mode } },
                }),
              },
              id
            ),
        });
        runners.push(runner);
        return runner;
      };
      const runner = createRunner();
      await runner.runInput('Continue with the existing context');
      const checklist = store.getSnapshot().harnessState?.taskTodos;
      const evidence = store.getSnapshot().harnessState?.taskTodoReceipts;
      expect(checklist).toMatchObject([{ status: 'completed' }, { status: 'pending' }]);
      expect(evidence).toHaveLength(1);
      const originalTokens = estimateMessagesTokens([
        ...loadSessionRestoreBundle(session.id).history.messages,
      ]);
      const safeInputBudget = resolveProfileSafeInputBudget(registry.profiles.get('target')!);
      expect(originalTokens).toBeGreaterThan(safeInputBudget);
      const modelCoordinator = new ModelCoordinator();
      modelCoordinator.bind(registry, config.modelClientPool);
      modelCoordinator.initModel('source');
      const controls = new SessionComposerControlServiceV1({
        cwd,
        config,
        store,
        llm,
        compactCoordinator,
        modelCoordinator,
        getSession: () => session,
        ensureSession: () => session,
        applySessionState: value => {
          if (value) {
            store.setState({ currentModel: value.model });
            llm.setModel(registry.profiles.get(value.model)!.model);
          }
        },
        rebindSessionRuntime: async () => undefined,
        runtimeIdle: () => true,
        compactForModelSwitch: request => runner.compactForModelSwitch(request),
      });
      const receipt = await controls.selectModel({ modelId: 'target' });
      expect(receipt).toMatchObject({ compacted: true, compactPreflight: 'committed' });
      const restored = loadSessionRestoreBundle(session.id);
      const compactedTokens = estimateMessagesTokens([...restored.history.messages]);
      expect(compactedTokens).toBeLessThanOrEqual(Math.floor(safeInputBudget * 0.65));
      expect(restored.history.messages).toEqual(store.getSnapshot().conversationHistory);
      expect(restored.transcriptMessages.map(message => message.content).join('\n')).toContain(
        'ORIGINAL_HISTORY_0'
      );
      expect(loadSessionCompactCheckpoint(session.id)).toBeNull();

      await runner.close('restart after compact');
      store = new Store({ config, tools: [], currentModel: 'target' });
      const restarted = createRunner();
      await restarted.restoreSession();
      expect(store.getSnapshot().harnessState?.taskTodos).toEqual(checklist);
      expect(store.getSnapshot().harnessState?.taskTodoReceipts).toEqual(evidence);
      expect(loadSessionRestoreBundle(session.id).history.messages).toEqual(
        restored.history.messages
      );
      await restarted.runInput('Continue after switching models');
      const next = requests.at(-1)!;
      expect(next.model).toBe('target-api');
      expect(estimateMessagesTokens(next.history)).toBeLessThan(safeInputBudget);
      expect(next.history.map(message => message.content).join('\n')).toContain(
        '[Context Summary]'
      );
      expect(next.history.map(message => message.content).join('\n')).toContain(
        '[pending] Check the report'
      );
      expect(
        next.history.some(
          message => message.content === `ORIGINAL_HISTORY_0 ${'context '.repeat(625)}`
        )
      ).toBe(false);
    } finally {
      await Promise.allSettled(runners.map(runner => runner.close('fixture cleanup')));
      if (previousConfig === undefined) delete process.env.ORION_CODE_CONFIG_DIR;
      else process.env.ORION_CODE_CONFIG_DIR = previousConfig;
      rmSync(root, { recursive: true, force: true });
    }
  });
});

function sink(): UiEventSink {
  return {
    append: () => 'test',
    update: () => undefined,
    finalize: () => undefined,
    remove: () => undefined,
    replaceTranscript: () => undefined,
    clearTranscript: () => undefined,
    setStatus: () => undefined,
    showSessionPicker: () => undefined,
    showEditPreview: () => undefined,
    setProcessing: () => undefined,
  };
}
