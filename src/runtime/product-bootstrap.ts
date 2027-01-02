import { sessionFollowupQueueStore } from './followup-queue-store';
import { resolve } from 'path';

import { buildMemoryPromptContext } from '../memory/prompt-context';
import { Store } from '../framework/store';
import { CompactCoordinator } from '../services/compact';
import { isConfigured, loadConfig, type UIRenderer } from '../services/config';
import {
  getProjectConfig,
  incrementSessionCount,
  loadGlobalConfig,
} from '../services/global-config';
import { LLMService, type StructuredOutputSchema } from '../services/llm';
import { resolveProfileEffort, type ResolvedEffort } from '../services/effort';
import { discoverModelContexts } from '../services/model-context';
import { lookupProfile, type ResolvedModelProfile } from '../services/model-registry';
import { resolveProviderCredential } from '../services/model-client-pool';
import { loadProjectInstructions } from '../services/project-instructions';
import {
  SettingsCoordinatorError,
  type SettingsInvalidationV1,
  type SettingsUpdateContextV1,
} from '../services/settings-coordinator';
import {
  createSession,
  endSession,
  readSessionMessages,
  updateSessionSummary,
  type SessionMeta,
} from '../services/session-storage';
import { appendUsageRecord } from '../services/usage-state';
import { PACKAGE_VERSION } from '../product/version';
import { createProductionFirstPartyToolUniverseV1 } from './first-party-tool-universe';
import {
  createFirstPartyMcpAdapterV1,
  loadFirstPartyMcpConfigurationV1,
  type FirstPartyMcpServerConfigV1,
} from './mcp';
import { ModelCoordinator } from './model-coordinator';
import { SessionComposerControlServiceV1 } from './session-composer-control';
import { OrionSessionRunnerV1 } from './orion-session-runner';
import type { OrionRuntimeV1 } from './orion-runtime-v1';
import type { ThreadSessionRuntimeActivationV1 } from './thread-session-view';
import { createProductOrionRuntimeV1 } from './product-orion-runtime';
import { createProductionFilesystemSkillProviderV1 } from './skills';
import type { OrionCodeUiRuntime } from './ui-events';
import type { ToolExecutionObserverV1, WorkspaceMutationCoordinatorV1 } from './step-snapshot';
import {
  WorkspaceRuntimeKernelV1,
  type WorkspaceSettingsRuntimeParticipantV1,
} from './workspace-runtime-kernel';

export interface CreateWorkspaceRuntimeKernelOptionsV1 {
  readonly cwd: string;
  readonly toolNames?: readonly string[];
  readonly uiRenderer?: UIRenderer;
  readonly sessionMcpServers?: Readonly<Record<string, FirstPartyMcpServerConfigV1>>;
  readonly onSettingsInvalidated?: (event: SettingsInvalidationV1) => void;
}

/**
 * Composition root for one workspace-owned kernel. Web Hosts pool kernels per
 * canonical Workspace so a Context switch can keep running Session actors on
 * the config/Tool/MCP/Settings services they were created with, instead of
 * rebuilding them against whatever Workspace is active at actor-start time.
 */
export function createWorkspaceRuntimeKernelV1(
  options: CreateWorkspaceRuntimeKernelOptionsV1
): WorkspaceRuntimeKernelV1 {
  const canonicalCwd = resolve(options.cwd);
  const kernelConfig = loadConfig(
    options.uiRenderer ? { ui: { renderer: options.uiRenderer } } : {}
  );
  const kernelTools = createProductionFirstPartyToolUniverseV1({
    include: options.toolNames,
    context: {
      cwd: canonicalCwd,
      config: { name: kernelConfig.name, mode: kernelConfig.mode },
    },
  });
  const kernelSkillProvider = createProductionFilesystemSkillProviderV1({
    cwd: canonicalCwd,
    configuredPaths: kernelConfig.skills?.paths,
  });
  const kernelMcpAdapter = createFirstPartyMcpAdapterV1({
    config: loadFirstPartyMcpConfigurationV1(),
    baseDirectory: canonicalCwd,
    sessionServers: options.sessionMcpServers,
  });
  return new WorkspaceRuntimeKernelV1({
    cwd: canonicalCwd,
    config: kernelConfig,
    toolUniverse: kernelTools,
    skillProvider: kernelSkillProvider,
    mcpAdapter: kernelMcpAdapter,
    onSettingsInvalidated: options.onSettingsInvalidated,
  });
}

export interface ProductUiRuntimeBootstrapOptions {
  readonly cwd: string;
  readonly uiRenderer?: UIRenderer;
  readonly outputSchema?: StructuredOutputSchema;
  readonly sessionSource?: SessionMeta['source'];
  /** Model already recorded for an explicitly selected saved Session. */
  readonly initialSessionModel?: string;
  readonly sessionMcpServers?: Readonly<Record<string, FirstPartyMcpServerConfigV1>>;
  /** Renderer-specific shutdown label used in durable diagnostics. */
  readonly shutdownReason?: string;
  readonly onActiveSessionRuntime?: (
    runtime: OrionRuntimeV1,
    sessionId: string,
    activation?: ThreadSessionRuntimeActivationV1
  ) => void | (() => void);
  /** Secret-free Settings invalidations projected by the renderer-owned host. */
  readonly onSettingsInvalidated?: (event: SettingsInvalidationV1) => void;
  /** Optional Web-hosted FIFO for side effects shared by concurrent Session actors. */
  readonly workspaceMutationCoordinator?: WorkspaceMutationCoordinatorV1;
  readonly toolObserver?: ToolExecutionObserverV1;
  /** Workspace-owned resources reused by Web Session actors. */
  readonly workspaceRuntimeKernel?: WorkspaceRuntimeKernelV1;
}

/**
 * Shared product composition root for TUI, terminal, print and Web surfaces.
 *
 * Renderers receive the same Store, session runner, OrionRuntime and permission
 * bridge. Presentation layers must not construct an alternate agent loop.
 */
export async function createProductUiRuntime(
  options: ProductUiRuntimeBootstrapOptions
): Promise<OrionCodeUiRuntime> {
  const canonicalCwd = resolve(options.cwd);
  const cwd = canonicalCwd;
  const ownsWorkspaceRuntimeKernel = options.workspaceRuntimeKernel === undefined;
  let workspaceRuntimeKernel = options.workspaceRuntimeKernel;
  if (!workspaceRuntimeKernel) {
    workspaceRuntimeKernel = createWorkspaceRuntimeKernelV1({
      cwd: canonicalCwd,
      uiRenderer: options.uiRenderer,
      sessionMcpServers: options.sessionMcpServers,
      onSettingsInvalidated: options.onSettingsInvalidated,
    });
  } else if (workspaceRuntimeKernel.cwd !== canonicalCwd) {
    throw new Error('Workspace Runtime kernel does not match the requested working directory.');
  }

  let releaseSettingsRuntime: (() => void) | undefined;
  try {
    const config = workspaceRuntimeKernel.createRuntimeConfig();
    const memoryContent = buildMemoryPromptContext('', cwd).content;
    const projectInstructionsContent = loadProjectInstructions(cwd);
    const toolCatalog = workspaceRuntimeKernel.toolUniverse.catalog;
    const skillProvider = workspaceRuntimeKernel.skillProvider;
    const mcpAdapter = workspaceRuntimeKernel.mcpAdapter;

    const profileFor = (selector: string): ResolvedModelProfile | undefined =>
      config.modelRegistry
        ? (lookupProfile(config.modelRegistry, selector) ?? undefined)
        : undefined;
    // `config.model` is already resolved through the explicit durable
    // `defaultModel`. Keep the product default separate so unset agrees with
    // loadConfig() on the next Host bootstrap.
    const internalDefaultModelSelector = 'gpt-4o';
    const { initialSessionModel } = options;
    const initialProfile =
      initialSessionModel === undefined
        ? (profileFor(config.model) ?? config.modelRegistry?.defaultProfile ?? undefined)
        : config.modelRegistry?.profiles.get(initialSessionModel);
    let defaultModelSelector = config.modelRegistry?.defaultProfile?.id ?? config.model;
    const resolveRuntimeEffort = (session?: SessionMeta | null) => {
      const settings = loadGlobalConfig();
      return resolveProfileEffort(
        profileFor(session?.model ?? defaultModelSelector) ?? initialProfile,
        {
          session: session?.effortPreference,
          project: settings.projects?.[cwd]?.defaultEffort,
          global: settings.defaultEffort ?? config.defaultEffort,
        }
      );
    };
    const initialEffort = resolveRuntimeEffort();

    const store = new Store({
      config,
      tools: toolCatalog.entries.map(entry => entry.tool),
      currentModel: initialSessionModel ?? config.model,
      effortPreference: initialEffort.requested,
      resolvedEffort: initialEffort,
      memoryContent,
      skillsContent: '',
      projectInstructionsContent,
    });

    let llm: LLMService | null = null;
    let modelCoordinator: ModelCoordinator | undefined;
    const initialProvider = initialProfile
      ? config.modelRegistry?.providers.get(initialProfile.provider)
      : undefined;
    const credential = resolveProviderCredential(initialProvider?.apiKey ?? config.apiKey);
    const configured =
      initialSessionModel === undefined
        ? isConfigured(config)
        : Boolean(
            initialProfile &&
            initialProfile.enabled !== false &&
            initialProvider &&
            credential.apiKey
          );
    if (configured) {
      const baseUrl = initialProvider?.baseUrl ?? config.apiBaseUrl;
      llm = new LLMService({
        apiKey: credential.apiKey,
        baseUrl,
        model: initialProfile?.model ?? config.model,
        fallbackModel: config.modelRegistry?.fallbackProfile?.model ?? config.fallbackModel,
        providerProtocol: initialProvider?.protocol,
        reasoningCapability: initialProfile?.reasoningCapability,
        fallbackReasoningCapability: config.modelRegistry?.fallbackProfile?.reasoningCapability,
        effortPreference: initialEffort.requested,
      });
      llm.resilience = workspaceRuntimeKernel.providerResilience;

      modelCoordinator = new ModelCoordinator();
      if (config.modelRegistry && config.modelClientPool) {
        if (initialProfile) {
          config.modelClientPool.bindModel(
            llm,
            config.modelRegistry,
            initialProfile,
            initialEffort.requested
          );
        }
        modelCoordinator.bind(config.modelRegistry, config.modelClientPool);
        modelCoordinator.initModel(initialProfile?.id ?? config.model);
      }

      const discoveryUrl = initialSessionModel === undefined ? config.apiBaseUrl : baseUrl;
      if (discoveryUrl) {
        discoverModelContexts(
          discoveryUrl,
          initialSessionModel === undefined ? config.apiKey : credential.apiKey
        ).catch(() => undefined);
      }
    }

    const compactCoordinator = new CompactCoordinator({
      modelId: llm?.getModel() ?? config.model,
      llm,
      outputReserveTokens: llm?.getMaxTokens?.(),
      compactInstructions: getProjectConfig(cwd).compactInstructions,
      backgroundSummaryTransport: llm
        ? () => llm?.captureCompactSummaryTransport(workspaceRuntimeKernel.providerRequestGate)
        : undefined,
      onBackgroundStatus: backgroundCompact => store.setState({ backgroundCompact }),
      getContextCapsule: () => store.getSnapshot().harnessState?.capsule,
      getHarnessState: () => store.getSnapshot().harnessState,
    });

    let currentSession: SessionMeta | null = null;
    let sessionRunner: OrionSessionRunnerV1 | undefined;
    let settingsRuntimeIdleProbe = (): boolean => true;
    let shutdownResult: Promise<void> | undefined;

    const applySessionState = (
      session: SessionMeta | null,
      resolvedEffortOverride?: ResolvedEffort
    ): void => {
      const selector = session?.model ?? defaultModelSelector;
      const profile = profileFor(selector);
      const effort = resolvedEffortOverride ?? resolveRuntimeEffort(session);

      if (profile) {
        modelCoordinator?.initModel(profile.id);
        if (llm && config.modelClientPool && config.modelRegistry) {
          config.modelClientPool.bindModel(llm, config.modelRegistry, profile, effort.requested);
        }
      } else {
        llm?.setModel(selector);
      }
      store.setState({ currentModel: profile?.id ?? selector });
      store.setEffort(effort.requested, effort);
      compactCoordinator.configure({
        modelId: profile?.model ?? selector,
        llm,
        outputReserveTokens: llm?.getMaxTokens?.(),
      });
    };
    const setSession = (session: SessionMeta | null): void => {
      if (currentSession?.id !== session?.id) {
        compactCoordinator.cancelBackground('session_changed');
        store.setState({
          conversationHistory: [],
          tokenUsage: null,
          contextUsage: null,
          backgroundCompact: undefined,
          harnessState: undefined,
          lastLoopStats: undefined,
          currentPlan: null,
          todos: [],
        });
      }
      applySessionState(session);
      currentSession = session;
    };
    const currentSessionSettings = () => {
      if (!currentSession) return undefined;
      return {
        model: currentSession.model,
        effort: resolveRuntimeEffort(currentSession).requested,
        overridesProjectEffort: currentSession.effortPreference !== undefined,
      } as const;
    };
    const createFreshSession = (): SessionMeta => {
      defaultModelSelector =
        settingsCoordinator.describe().sections.defaults.model.effectiveValue ??
        defaultModelSelector;
      const created = createSession(
        cwd,
        defaultModelSelector,
        options.sessionSource ? { source: options.sessionSource } : undefined
      );
      incrementSessionCount();
      return created;
    };
    const ensureSession = (): SessionMeta => {
      if (currentSession) return currentSession;
      const created = createFreshSession();
      setSession(created);
      return created;
    };
    const getSession = (): SessionMeta | null => currentSession;

    const prepareSettingsRuntime = (context: Omit<SettingsUpdateContextV1, 'document'>): void => {
      const defaultModelOperation = context.operations.find(
        operation => operation.key === 'defaults.model'
      );
      const candidateDefaultModelSelector =
        defaultModelOperation?.op === 'set'
          ? defaultModelOperation.value
          : defaultModelOperation?.op === 'unset'
            ? internalDefaultModelSelector
            : defaultModelSelector;
      const effortModelSelector = currentSession?.model ?? candidateDefaultModelSelector;

      for (const operation of context.operations) {
        if (operation.key === 'defaults.model') {
          const candidate = operation.op === 'set' ? operation.value : internalDefaultModelSelector;
          const configured = config.modelRegistry?.enabledProfiles.some(
            profile => profile.id === candidate
          );
          if (config.modelRegistry && !configured) {
            throw new Error(`Model ${candidate} is not enabled in the configured registry.`);
          }
        }
        if (
          (operation.key === 'defaults.effort' || operation.key === 'defaults.globalEffort') &&
          operation.op === 'set' &&
          operation.value !== 'auto'
        ) {
          const profile = profileFor(effortModelSelector);
          const resolved = resolveProfileEffort(profile, { request: operation.value });
          if (!resolved.supported) {
            throw new Error(
              `Effort ${operation.value} is unavailable for ${profile?.id ?? 'the active model'}.`
            );
          }
        }
      }
    };

    const applySettingsRuntime: WorkspaceSettingsRuntimeParticipantV1['runtimeApply'] =
      async context => {
        const previousDefaultModel = defaultModelSelector;
        const previousConfigModel = config.model;
        const previousGlobalEffort = config.defaultEffort;
        const previousEffortField = context.before.sections.defaults.effort;
        const previousResolvedEffort = resolveProfileEffort(
          profileFor(currentSession?.model ?? previousDefaultModel) ?? initialProfile,
          {
            session: currentSession?.effortPreference,
            ...(previousEffortField.source === 'project'
              ? { project: previousEffortField.effectiveValue }
              : previousEffortField.source === 'global'
                ? { global: previousEffortField.effectiveValue }
                : {}),
          }
        );
        const changesDefaultModel = context.operations.some(
          operation => operation.key === 'defaults.model'
        );
        const changesEffort = context.operations.some(
          operation =>
            operation.key === 'defaults.effort' || operation.key === 'defaults.globalEffort'
        );
        let restored = false;
        const restore = async (): Promise<void> => {
          if (restored) return;
          restored = true;
          defaultModelSelector = previousDefaultModel;
          config.model = previousConfigModel;
          config.defaultEffort = previousGlobalEffort;
          // Restore the live effort from the pre-write view instead of rereading
          // the still-new project/global bytes during the coordinator rollback.
          applySessionState(currentSession, previousResolvedEffort);
        };

        try {
          if (changesDefaultModel) {
            defaultModelSelector = context.document.sections.defaults.model.effectiveValue;
            config.model = defaultModelSelector;
          }
          const globalEffortOperation = context.operations.find(
            operation => operation.key === 'defaults.globalEffort'
          );
          if (globalEffortOperation) {
            config.defaultEffort =
              globalEffortOperation.op === 'set' ? globalEffortOperation.value : undefined;
          }
          if (changesDefaultModel || changesEffort) {
            applySessionState(currentSession);
          }
          return restore;
        } catch (error) {
          try {
            await restore();
          } catch {
            throw new SettingsCoordinatorError(
              503,
              'settings_recovery_required',
              'The Session runtime could not restore its previous Settings state.'
            );
          }
          throw error;
        }
      };

    const settingsCoordinator = workspaceRuntimeKernel.settingsCoordinator;
    releaseSettingsRuntime = workspaceRuntimeKernel.registerSettingsRuntime({
      runtimeIdle: () => settingsRuntimeIdleProbe(),
      runtimePrepare: prepareSettingsRuntime,
      runtimeApply: applySettingsRuntime,
    });
    const initialSettingsDocument = settingsCoordinator.describe();
    defaultModelSelector = initialSettingsDocument.sections.defaults.model.effectiveValue;

    const describeSettings: NonNullable<OrionCodeUiRuntime['describeSettings']> = () =>
      settingsCoordinator.describe({
        currentSession: currentSessionSettings(),
        runtime: { busy: !workspaceRuntimeKernel.runtimeIdle() },
      });
    const updateSettings: NonNullable<OrionCodeUiRuntime['updateSettings']> = input =>
      settingsCoordinator.update({
        ...input,
        currentSession: currentSessionSettings(),
        runtime: { busy: !workspaceRuntimeKernel.runtimeIdle() },
      });
    const synchronizeSettings: NonNullable<OrionCodeUiRuntime['synchronizeSettings']> = () =>
      settingsCoordinator.synchronizeExternalChanges({
        currentSession: currentSessionSettings(),
        runtime: { busy: !workspaceRuntimeKernel.runtimeIdle() },
      });
    const bindSettingsRuntimeIdleProbe: NonNullable<
      OrionCodeUiRuntime['bindSettingsRuntimeIdleProbe']
    > = probe => {
      settingsRuntimeIdleProbe = probe;
      return () => {
        if (settingsRuntimeIdleProbe === probe) settingsRuntimeIdleProbe = () => true;
      };
    };

    const costTracker = store.getSnapshot().costTracker;
    costTracker.setRecordSink(record => {
      appendUsageRecord(record, { sessionId: currentSession?.id, projectPath: cwd });
    });
    const unsubscribeLlmUsage = llm?.subscribeUsage(event => {
      costTracker.record(event.usage, { model: event.model, requestKind: event.operation });
    });

    const shutdown = (): Promise<void> => {
      if (shutdownResult) return shutdownResult;
      shutdownResult = (async () => {
        releaseSettingsRuntime?.();
        compactCoordinator.cancelBackground('shutdown');
        try {
          await sessionRunner?.close(options.shutdownReason ?? 'Orion product runtime shutdown');
          if (currentSession) {
            const messages = readSessionMessages(currentSession.id);
            if (messages.length > 0) updateSessionSummary(currentSession.id, messages);
            endSession(currentSession.id);
          }
        } finally {
          unsubscribeLlmUsage?.();
          if (ownsWorkspaceRuntimeKernel) workspaceRuntimeKernel.releaseOwner();
        }
      })();
      return shutdownResult;
    };

    const createAgentRunner: OrionCodeUiRuntime['createAgentRunner'] = llm
      ? (events, runnerOptions) => {
          if (sessionRunner) return sessionRunner;
          sessionRunner = new OrionSessionRunnerV1({
            eventSink: events,
            getSessionId: () => ensureSession().id,
            createRuntime: (sessionId, activation) =>
              createProductOrionRuntimeV1(
                {
                  cwd,
                  config,
                  store,
                  llm: llm as LLMService,
                  outputSchema: options.outputSchema,
                  compactCoordinator,
                  toolCatalog,
                  skillProviders: [skillProvider],
                  mcpDescriptors: mcpAdapter.descriptors,
                  mcpConnector: mcpAdapter.connector,
                  approvalHandler: runnerOptions.approvalHandler,
                  workspaceMutationCoordinator: options.workspaceMutationCoordinator,
                  toolObserver: options.toolObserver,
                  providerRequestGate: workspaceRuntimeKernel.providerRequestGate,
                },
                sessionId,
                activation
              ),
            mode: () => {
              const mode = store.getSnapshot().agentMode;
              return mode === 'plan' ? 'plan' : mode === 'auto' ? 'auto' : 'build';
            },
            onActiveRuntime: options.onActiveSessionRuntime,
            replayHistoryOnRestore: runnerOptions.replayHistoryOnRestore,
          });
          return sessionRunner;
        }
      : undefined;

    const inspectSkills: NonNullable<OrionCodeUiRuntime['inspectSkills']> = async () => {
      const controller = new AbortController();
      const observation = await skillProvider.list(
        { id: `product:${cwd}`, sourceScopeOrder: undefined },
        controller.signal
      );
      return observation.descriptors;
    };

    const rebindSessionRuntime = async (): Promise<void> => {
      if (sessionRunner && currentSession) await sessionRunner.restoreSession();
    };
    const sessionComposerControls = new SessionComposerControlServiceV1({
      cwd,
      config,
      store,
      llm,
      compactCoordinator,
      modelCoordinator,
      getSession,
      ensureSession,
      applySessionState,
      rebindSessionRuntime,
      runtimeIdle: () => settingsRuntimeIdleProbe(),
      compactForModelSwitch: request => {
        if (!sessionRunner) {
          return Promise.resolve({
            status: 'rejected',
            error: 'The Session runtime is unavailable.',
          });
        }
        return sessionRunner.compactForModelSwitch(request);
      },
    });

    return {
      cwd,
      version: PACKAGE_VERSION,
      config,
      store,
      llm,
      compactCoordinator,
      modelCoordinator,
      sessionComposerControls,
      workspaceRuntimeKernel,
      followupQueueStore: sessionFollowupQueueStore,
      createAgentRunner,
      getHarnessDiagnostics: async () => sessionRunner?.diagnostics(),
      inspectSkills,
      inspectMcp: () => mcpAdapter.descriptors,
      rebindSessionRuntime,
      settingsCoordinator,
      describeSettings,
      updateSettings,
      synchronizeSettings,
      bindSettingsRuntimeIdleProbe,
      isConfigured: configured,
      createFreshSession,
      ensureSession,
      setSession,
      getSession,
      shutdown,
    };
  } catch (error) {
    releaseSettingsRuntime?.();
    if (ownsWorkspaceRuntimeKernel) workspaceRuntimeKernel.releaseOwner();
    throw error;
  }
}
