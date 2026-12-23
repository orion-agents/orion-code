import { join, resolve } from 'path';
import { realpathSync } from 'fs';

import type { Store } from '../framework/store';
import type { ToolContext, ToolResult } from '../framework/tool';
import { parseToolResultEnvelope } from '../framework/tool-serializer';
import { buildSystemPrompt } from '../framework/prompt';
import { createStopDecision, type StopDecision } from '../framework/stop-decision';
import type { OrionCodeCLIConfig } from '../services/config';
import type { CompactCoordinator } from '../services/compact/coordinator';
import { buildMemoryPromptContext } from '../memory/prompt-context';
import type { HarnessState } from '../harness';
import { buildReferencedFilesPrompt } from '../services/file-context';
import { loadGoal } from '../services/goal-storage';
import { LLMService, type Message, type StructuredOutputSchema } from '../services/llm';
import { redactTraceText } from '../services/redaction';
import {
  loadSessionHarnessState,
  readSessionMessages,
  updateSessionThreadReadModel,
} from '../services/session-storage';
import { lookupProfile } from '../services/model-registry';
import { refreshProjectInstructions } from '../services/prompt-context';
import type { ProviderRequestGate } from '../services/provider-resilience/request-gate';
import { estimateTokens } from '../utils/token-estimate';
import { debugError } from '../utils/debug-log';
import { getProjectThreadsV2Dir } from '../product/paths';
import { createBuiltinToolCatalogV1, type BuiltinToolCatalogV1 } from './builtin-tool-provider';
import type { CapabilityToolCandidateV1 } from './capabilities';
import type { GoalLifecycleStateV2 } from './goal-lifecycle-v2';
import type { GoalRuntimeDefinitionV2 } from './goal-runtime-coordinator';
import { resolveRuntimeLoopBudget } from './loop-budget';
import {
  loadThreadCutoverIndexV1,
  materializeLegacyThreadV1,
  openSessionStorageV1,
} from './legacy-thread-materializer';
import { ThreadEventStore } from './thread-event-store';
import { findThreadToolOutputArtifact } from './durable-tool-receipt-reader';
import { shellOutputArtifactRefs } from './tool-detail-repository';
import { FirstPartyMcpAdapterError } from './mcp/adapter-error';
import type {
  LazyMcpRuntimeOptions,
  McpCatalogSnapshotV1,
  McpConnectionV1,
  McpConnectorV1,
  McpRuntimeToolBindingV1,
  McpServerDescriptorInputV1,
} from './mcp';
import {
  createOrionRuntimeV1,
  type OrionCapabilityStepConfigurationV1,
  type OrionPromptCompositionContextV1,
  type OrionRuntimeV1,
  type OrionSubagentCompositionV1,
  type OrionSubagentTurnCapabilityV1,
  type OrionSubagentTurnFactoryInputV1,
} from './orion-runtime-v1';
import { interruptedTurnRecoveryPrompt } from './task-context-recovery';
import type { AgentLoopStepPrepareInputV1 } from './capability-step-factory';
import type { AgentLoopTurnCommitV1 } from './agent-loop';
import {
  digestPromptSource,
  type PromptAssemblyReceiptV1,
  type PromptRegistryV1,
  type PromptSectionInputV1,
} from './prompts';
import { digestRuntimeValue } from './protocol/canonical';
import type {
  LoadedSkillDefinitionV1,
  SkillCatalogV1,
  SkillDescriptorV1,
  SkillAuthorityV1,
  SkillProviderV1,
} from './skills';
import type { FirstPartyApprovalHandlerV1 } from './first-party-tool-services';
import type { ThreadSessionRuntimeActivationV1 } from './thread-session-view';
import type { PlanReviewProjectionV1, ThreadProjectionV1 } from './thread-projection';
import {
  ensurePlanReviewRequestedV1,
  findPlanReceiptForReviewV1,
  isPlanReviewTurnInput,
  recoverResolvedPlanReviewV1,
} from './plan-review';
import { MAX_TODOS, MAX_TODO_TEXT } from '../tools/todo';
import type { TodoItem } from '../framework/tool-state';
import { normalizeSessionModelHistoryV1 } from './session-history-recovery';
import {
  createAuthoritySnapshotV1,
  createExecutionPolicySnapshotV1,
  type AuthoritySnapshotV1,
  type ToolBindingV1,
  type ToolExecutionObserverV1,
  type ToolRiskMetadataV1,
  type WorkspaceMutationCoordinatorV1,
} from './step-snapshot';
import type { SubagentThreadReceiptV1 } from './subagent-thread-runtime';
import { createChildLlmConfig, createProductionSubagentRuntimeV1 } from './subagents/production';
import { createSubagentBundleForTurn, deriveRootLlmConfig } from './subagents/runtime-integration';
import { clampSubagentConfig } from './subagents/policy';
import { ParentThreadStepForkSourceV1 } from './subagents/parent-step-fork';
import { READ_ONLY_INVESTIGATION_TOOLS } from './subagents/presets';
import { DEFAULT_SUBAGENT_CONFIG, type SubagentConfig, type SubagentRole } from './subagents/types';
import {
  parsePlanReceiptV1,
  parseTurnCommitV1,
  type PlanExecutionModeV1,
  type PlanReceiptV1,
  type TurnCommitV1,
} from './turn-commit';

export interface ProductOrionRuntimeOptionsV1 {
  readonly cwd: string;
  readonly config: OrionCodeCLIConfig;
  readonly store: Store;
  readonly llm: LLMService;
  readonly outputSchema?: StructuredOutputSchema;
  /** Runtime-owned coordinator used by automatic and explicit maintenance compaction. */
  readonly compactCoordinator?: CompactCoordinator;
  readonly toolCatalog: BuiltinToolCatalogV1;
  readonly skillProviders?: readonly SkillProviderV1[];
  readonly mcpDescriptors?: readonly McpServerDescriptorInputV1[];
  readonly mcpConnector?: McpConnectorV1;
  readonly approvalHandler?: FirstPartyApprovalHandlerV1;
  readonly workspaceMutationCoordinator?: WorkspaceMutationCoordinatorV1;
  readonly toolObserver?: ToolExecutionObserverV1;
  /** Workspace-scoped provider concurrency/cooldown authority shared by root and child calls. */
  readonly providerRequestGate?: ProviderRequestGate;
  /** Must create a distinct mutable provider client for every child request. */
  readonly createSubagentModelExecutor?: (input: {
    readonly role: SubagentRole;
    readonly objective: string;
    readonly abortSignal: AbortSignal;
  }) => LLMService;
  /** Product telemetry hook; the same receipt is already durable in the child journal. */
  readonly onSubagentReceipt?: (receipt: SubagentThreadReceiptV1) => void | Promise<void>;
}

/** Build one explicit OrionRuntime owner for a legacy Session/v2 Thread identity. */
export function createProductOrionRuntimeV1(
  options: ProductOrionRuntimeOptionsV1,
  sessionId: string,
  activation?: ThreadSessionRuntimeActivationV1
): OrionRuntimeV1 {
  let promptState:
    | {
        readonly turnId: string;
        readonly mode: 'build' | 'plan' | 'auto' | 'goal' | 'maintenance';
        readonly planReturnMode: PlanExecutionModeV1;
        readonly receipt: PromptAssemblyReceiptV1;
        readonly skillCatalog: SkillCatalogV1;
        readonly loadedSkills: readonly LoadedSkillDefinitionV1[];
        readonly explicitSkillIds: readonly string[];
        readonly model: ReturnType<typeof resolveProductModel>;
      }
    | undefined;
  let openedStorage = activation
    ? openedStorageFromActivation(options.cwd, sessionId, activation)
    : openSessionStorageV1(options.cwd, sessionId);
  if (openedStorage.resolution.kind === 'legacy') {
    materializeLegacyThreadV1({ projectPath: options.cwd, sessionId });
    openedStorage = openSessionStorageV1(options.cwd, sessionId);
  }
  const { resolution: storage } = openedStorage;
  if (storage.kind !== 'thread' || !('store' in openedStorage)) {
    throw new Error(`Session ${sessionId} did not cut over to a v2 Thread.`);
  }

  const existingProjection = openedStorage.store.loadProjection();
  const hasDurableTurnCommit = Object.values(existingProjection.turns).some(turn => turn.commit);

  const initialModel = resolveProductModel(options);
  // Legacy sidecars are migration seeds only. Once a TurnCommit exists, its
  // TaskContext and Goal state are the sole durable authority on restart.
  const taskState = hasDurableTurnCommit
    ? undefined
    : (loadSessionHarnessState(sessionId) ?? undefined);
  const goalSeed = hasDurableTurnCommit ? undefined : loadProductGoalSeed(options.cwd, sessionId);
  const executionPolicy = createExecutionPolicySnapshotV1({
    policyId: 'orion-product-policy-v1',
    approvalMode: options.config.toolConfirmation === 'ask' ? 'interactive' : 'never',
    // Workspace file tools provide path containment. Shell sandboxing remains
    // explicitly recorded by FirstPartySandboxService; a project grant may
    // execute with enforcement=none without pretending a sandbox exists.
    sandboxRequired: false,
    sandboxBackend: 'configured-first-party',
    timeoutMs: 120_000,
  });
  const subagents = createProductSubagentCompositionV1(options);

  const runtime = createOrionRuntimeV1({
    modelExecutor: options.llm,
    enableTaskTodos: true,
    toolCatalog: options.toolCatalog,
    toolContext: {
      cwd: options.cwd,
      config: { name: options.config.name, mode: options.config.mode },
      resolveToolOutputArtifact: id => findThreadToolOutputArtifact(openedStorage.store, id),
    },
    eventStore: {
      rootDir: getProjectThreadsV2Dir(options.cwd),
      threadId: storage.threadId,
      store: openedStorage.store,
    },
    projectPath: options.cwd,
    loadImportedHistory: () =>
      legacyHistory(sessionId).filter(message => message.role !== 'system'),
    taskContext: {
      cwd: options.cwd,
      modelId: initialModel.modelId,
      ...(taskState ? { state: taskState } : {}),
    },
    ...(goalSeed ? { goal: goalSeed } : {}),
    goalPolicy: {
      continuation: options.config.agentLoop?.continuation ?? 'agent',
      defaultBudget: options.config.agentLoop?.goalBudget,
    },
    skills: { providers: [...(options.skillProviders ?? [])] },
    mcp: {
      descriptors: [...(options.mcpDescriptors ?? [])],
      connector: options.mcpConnector ?? INERT_MCP_CONNECTOR,
    } satisfies Omit<LazyMcpRuntimeOptions, 'signal'>,
    approvalHandler: options.approvalHandler,
    workspaceMutationCoordinator: options.workspaceMutationCoordinator,
    toolObserver: options.toolObserver,
    ...(subagents ? { subagents } : {}),
    resolveCapabilityConfiguration: async (input, context) => {
      if (!promptState || promptState.turnId !== input.turnId) {
        throw new Error(`Prompt receipt is missing for active turn ${input.turnId}.`);
      }
      const dynamicTools = await resolveMcpToolsForStep(input, context.mcp, context.mcpCatalog);
      return capabilityConfiguration({
        options,
        input,
        ...promptState.model,
        executionPolicy,
        skillCatalog: promptState.skillCatalog,
        loadedSkills: promptState.loadedSkills,
        explicitSkillIds: promptState.explicitSkillIds,
        promptReceipt: promptState.receipt,
        dynamicTools,
      });
    },
    loadBaseMessages: async (store, context, prompts, composition) => {
      const model = resolveProductModel(options);
      if (context.mode === 'build' && !composition.taskContext.hasTaskTodos()) {
        const projection = store.loadProjection();
        const review = projection.planReview;
        if (review?.status === 'approved' && isPlanReviewTurnInput(review, context.input)) {
          const plan = findPlanReceiptForReviewV1(projection, review).plan;
          const steps = planExecutionChecklist(plan);
          if (steps.length) composition.taskContext.updateTaskTodos(steps);
        }
      }
      const assembled = await buildProductMessages(
        options,
        sessionId,
        store,
        prompts,
        composition,
        context.input,
        context.mode,
        model.contextWindow,
        context.abortSignal
      );
      promptState = {
        turnId: context.turnId,
        mode: context.mode,
        planReturnMode: productPlanReturnMode(options.store),
        receipt: assembled.receipt,
        skillCatalog: assembled.skillCatalog,
        loadedSkills: assembled.loadedSkills,
        explicitSkillIds: assembled.explicitSkillIds,
        model,
      };
      return assembled.messages;
    },
    loop: {
      outputSchema: options.outputSchema,
      resolveLoopBudget: (context, goal) =>
        resolveRuntimeLoopBudget(
          context.mode === 'goal' ? (goal.state?.objective ?? '') : context.input,
          options.config
        ),
      ...(options.compactCoordinator ? { compactCoordinator: options.compactCoordinator } : {}),
      onContextUsage: usage => options.store.setContextUsage(usage),
      prepareTurnCommit: commit => {
        const active = promptState;
        if (
          !active ||
          active.turnId !== commit.turnId ||
          active.mode !== 'plan' ||
          commit.queryComplete.stats?.finishReason !== 'completed'
        )
          return {};
        const plan = extractDecisionCompletePlan(commit);
        return {
          stopDecision: createPlanStopDecision(commit, active.receipt.digest),
          plan: {
            plan,
            returnMode: active.planReturnMode,
            promptReceiptDigest: active.receipt.digest,
          },
        };
      },
      onTurnCommitted: (commit, durableCommit) => {
        if (promptState?.turnId === commit.turnId) promptState = undefined;
        if (commit.queryComplete.stats) {
          options.store.setLastLoopStats({
            ...commit.queryComplete.stats,
            ...(durableCommit.stopDecision
              ? { stopDecision: JSON.parse(durableCommit.stopDecision) as StopDecision }
              : {}),
          });
        }
        options.store.setState({
          harnessState: commit.taskContextState,
          conversationHistory: commit.history.map(message => ({ ...message })),
        });
        synchronizeSessionThreadReadModel(sessionId, storage.generation, runtime.graph.eventStore);
        const planReceipt = planReceiptFromCommit(durableCommit);
        if (planReceipt) {
          const review = ensurePlanReviewRequestedV1(
            runtime.graph.eventStore,
            planReceipt,
            options.store.getSnapshot().currentModel
          );
          projectPlanReceipt(options.store, planReceipt, review.status);
        } else {
          const projection = runtime.graph.eventStore.loadProjection();
          const review = projection.planReview;
          const currentPlan =
            review && review.status !== 'cancelled'
              ? findPlanReceiptForReviewV1(projection, review).plan
              : null;
          if (options.store.getSnapshot().currentPlan !== currentPlan) {
            options.store.setState({ currentPlan });
          }
        }
      },
      onRuntimeStarted: ({ restoredCommit, eventStore }) => {
        synchronizeSessionThreadReadModel(sessionId, storage.generation, eventStore);
        if (restoredCommit) projectRestoredTurnCommit(options.store, restoredCommit);
        const planReceipt = latestDurablePlanReceipt(eventStore);
        if (!planReceipt) {
          if (options.store.getSnapshot().currentPlan !== null) {
            options.store.setState({ currentPlan: null });
          }
          return;
        }
        const review = ensurePlanReviewRequestedV1(
          eventStore,
          planReceipt,
          options.store.getSnapshot().currentModel
        );
        projectPlanReceipt(options.store, planReceipt, review.status);
        recoverResolvedPlanReviewV1(runtime);
      },
    },
  });
  return runtime;
}

function openedStorageFromActivation(
  projectPath: string,
  sessionId: string,
  activation: ThreadSessionRuntimeActivationV1
): Extract<ReturnType<typeof openSessionStorageV1>, { readonly store: ThreadEventStore }> {
  if (
    activation.version !== 1 ||
    realpathSync(resolve(activation.projectPath)) !== realpathSync(resolve(projectPath)) ||
    activation.sessionId !== sessionId ||
    activation.store.threadId !== activation.threadId
  ) {
    throw new Error(`Session ${sessionId} Runtime activation does not match its target identity.`);
  }

  const index = loadThreadCutoverIndexV1(projectPath);
  const entry = index.sessions[sessionId];
  if (!entry || entry.threadId !== activation.threadId) {
    throw new Error(`Session ${sessionId} Runtime activation no longer matches the cutover index.`);
  }
  const projection = activation.store.loadProjection();
  if (
    projection.cursor < activation.cursor ||
    (projection.cursor === activation.cursor && projection.digest !== activation.projectionDigest)
  ) {
    throw new Error(`Session ${sessionId} Runtime activation moved behind its verified edge.`);
  }
  return Object.freeze({
    resolution: Object.freeze({
      kind: 'thread' as const,
      sessionId,
      threadId: activation.threadId,
      cursor: projection.cursor,
      projectionDigest: projection.digest,
      generation: index.generation,
    }),
    store: activation.store,
  });
}

function synchronizeSessionThreadReadModel(
  sessionId: string,
  cutoverGeneration: number,
  eventStore: ThreadEventStore
): void {
  try {
    const head = eventStore.captureReadModelHead();
    const { projection } = head;
    updateSessionThreadReadModel(sessionId, {
      threadId: projection.threadId,
      cursor: projection.cursor,
      projectionDigest: projection.digest,
      cutoverGeneration,
      lastRecordHash: head.lastRecordHash,
      logDevice: head.log.device,
      logInode: head.log.inode,
      logMtimeNs: head.log.mtimeNs,
      logCtimeNs: head.log.ctimeNs,
      messageCount: Object.values(projection.items).filter(
        item => item.kind === 'message' && item.status !== 'started'
      ).length,
      historySizeBytes: head.log.bytes,
      updatedAt: head.lastEventTimestamp,
    });
  } catch (error) {
    // Session-list metadata is a rebuildable read model. A projection refresh
    // must never turn a committed agent turn into a reported failure.
    debugError('product-orion-runtime.sessionReadModel', error, sessionId);
  }
}

function resolveProductModel(options: ProductOrionRuntimeOptionsV1) {
  const registry = options.config.modelRegistry;
  const selector = options.store.getSnapshot().currentModel;
  const profile = registry ? (lookupProfile(registry, selector) ?? registry.defaultProfile) : null;
  const provider = profile ? registry?.providers.get(profile.provider) : undefined;
  return {
    profile,
    selector,
    modelId: profile?.model ?? options.llm.getModel(),
    providerId: provider?.id ?? 'configured-provider',
    protocol: provider?.protocol ?? 'openai-compatible',
    providerProtocol: provider?.protocol,
    contextWindow: profile?.resolvedContextWindow ?? options.llm.getContextWindow?.() ?? 128_000,
    maxOutputTokens: profile?.resolvedMaxOutputTokens ?? options.llm.getMaxTokens?.(),
  };
}

function createProductSubagentCompositionV1(
  options: ProductOrionRuntimeOptionsV1
): OrionSubagentCompositionV1 | undefined {
  const config = clampSubagentConfig(options.config.subagents ?? DEFAULT_SUBAGENT_CONFIG);
  if (config.mode === 'off') return undefined;

  const allowedNames = new Set<string>(READ_ONLY_INVESTIGATION_TOOLS);
  const childTools = options.toolCatalog.entries
    .filter(
      entry =>
        allowedNames.has(entry.candidate.descriptor.name) &&
        entry.candidate.descriptor.risk.readOnly &&
        !entry.candidate.descriptor.risk.destructive &&
        entry.candidate.descriptor.risk.network === 'none'
    )
    .map(entry => entry.tool);
  const toolContext: ToolContext = {
    cwd: options.cwd,
    config: { name: options.config.name, mode: options.config.mode },
  };
  const childCatalog = createBuiltinToolCatalogV1(childTools, { context: toolContext });
  const childExecutionPolicy = createExecutionPolicySnapshotV1({
    policyId: 'orion-product-subagent-readonly-v1',
    approvalMode: 'never',
    sandboxRequired: false,
    sandboxBackend: 'workspace-path-containment',
    timeoutMs: config.timeoutMs,
  });
  const rolePolicies = createProductSubagentRolePolicies(options, config);
  const issuedModels = new WeakSet<LLMService>();
  const childRuntimeServicesDigest = digestRuntimeValue({
    version: 1,
    owner: 'product-subagent-composition-v1',
    loop: 'agent-loop-v1',
    gateway: 'tool-gateway-v1',
    toolCatalog: childCatalog.digest,
  });
  const emptySkillCatalogDigest = digestRuntimeValue({ version: 1, skills: [] });
  const emptyMcpCatalogDigest = digestRuntimeValue({ version: 1, servers: [] });

  return Object.freeze({
    serviceId: 'product-subagent-composition-v1',
    createTurn: async (
      input: OrionSubagentTurnFactoryInputV1
    ): Promise<OrionSubagentTurnCapabilityV1 | null> => {
      if (input.abortSignal.aborted) return null;
      const model = resolveProductModel(options);
      const rootLlmConfig = deriveRootLlmConfig(options.config, model.selector);
      if (!rootLlmConfig.apiKey) return null;
      const parentForkSource = new ParentThreadStepForkSourceV1({
        store: input.store,
        flush: input.flush,
      });
      let productionRuntime: ReturnType<typeof createProductionSubagentRuntimeV1> | undefined;
      try {
        productionRuntime = createProductionSubagentRuntimeV1({
          childStoreRootDir: join(getProjectThreadsV2Dir(options.cwd), 'subagents'),
          receiptRootDir: join(getProjectThreadsV2Dir(options.cwd), 'subagent-receipts'),
          toolCatalog: childCatalog,
          treeLimits: {
            maxConcurrent: config.maxParallel,
            maxQueued: config.maxTasksPerTurn,
            maxModelRequests: config.maxModelRequestsPerTurn,
            maxToolCalls: config.maxToolCallsPerTask * config.maxTasksPerTurn,
          },
          rolePolicies,
          createModelExecutor: childInput => {
            const executor = options.createSubagentModelExecutor
              ? options.createSubagentModelExecutor(childInput)
              : createProductChildModelExecutor(options, rootLlmConfig, model);
            if (executor === options.llm || issuedModels.has(executor)) {
              throw new Error(
                'Subagent model factory must return a distinct LLMService for every child request.'
              );
            }
            issuedModels.add(executor);
            return executor;
          },
          resolveCapabilityConfiguration: (step, context) => ({
            taskEpoch: 1,
            model: {
              providerId: model.providerId,
              modelId: context.modelId,
              protocol: model.protocol,
              contextWindow: model.contextWindow,
              ...(model.maxOutputTokens === undefined
                ? {}
                : { maxOutputTokens: model.maxOutputTokens }),
            },
            executionPolicy: childExecutionPolicy,
            environment: {
              cwd: context.authority.projectRoot,
              platform: process.platform,
              arch: process.arch,
              environmentDigest: digestRuntimeValue({
                cwd: context.authority.projectRoot,
                platform: process.platform,
                arch: process.arch,
              }),
            },
            compiler: {
              task: { objective: context.objective },
              model: { toolCalling: true },
              authority: context.authority,
              budgets: {
                maxDirectTools: Math.max(1, childCatalog.candidates.length),
                maxToolSchemaBytes: Math.max(1, childCatalog.toolSchemaBytes),
                maxDeferredTools: 0,
                maxExpansionTools: 0,
              },
              tools: childCatalog.candidates,
              runtimeServicesDigest: childRuntimeServicesDigest,
              executionPolicyDigest: childExecutionPolicy.digest,
              skillCatalogDigest: emptySkillCatalogDigest,
              mcpCatalogDigest: emptyMcpCatalogDigest,
              estimatedInputTokens: estimateTokens(step.input),
            },
          }),
          toolContext: (_request, authority) => ({
            ...toolContext,
            cwd: authority.projectRoot,
          }),
          runtimeServicesDigest: childRuntimeServicesDigest,
          onReceipt: options.onSubagentReceipt,
          parentAbortSignal: input.abortSignal,
        });
        const bundle = createSubagentBundleForTurn({
          config,
          cwd: options.cwd,
          rootLlmConfig,
          productionRuntime,
          parentForkSource,
          parentAuthority: input.authority,
          modelLabel: model.modelId,
          rootObjectiveSummary: input.input,
          abortSignal: input.abortSignal,
          sharedGate: options.providerRequestGate,
        });
        if (!bundle) {
          productionRuntime.close('subagent_turn_unavailable');
          parentForkSource.close('subagent_turn_unavailable');
          return null;
        }
        const catalog = createBuiltinToolCatalogV1([bundle.tool], { context: toolContext });
        const capability: OrionSubagentTurnCapabilityV1 = {
          serviceId: `product-subagent-turn-v1:${input.turnId}`,
          turnId: input.turnId,
          catalog,
          publishCommitted: (stepBundle, commit) => {
            parentForkSource.publishCommitted(stepBundle, commit);
          },
          close: (reason?: string) => bundle.close(reason),
        };
        return Object.freeze(capability);
      } catch (error) {
        productionRuntime?.close('subagent_turn_start_failed');
        parentForkSource.close('subagent_turn_start_failed');
        throw error;
      }
    },
  });
}

function createProductSubagentRolePolicies(
  options: ProductOrionRuntimeOptionsV1,
  config: SubagentConfig
): Readonly<Partial<Record<SubagentRole, AuthoritySnapshotV1>>> {
  const entries = config.roles.map(
    role =>
      [
        role,
        createAuthoritySnapshotV1({
          authorityId: `subagent-role:${role}:${digestRuntimeValue(options.cwd).slice(0, 16)}`,
          projectRoot: options.cwd,
          confirmation: 'allow',
          filesystem: 'workspace',
          network: 'deny',
        }),
      ] as const
  );
  return Object.freeze(Object.fromEntries(entries));
}

function createProductChildModelExecutor(
  options: ProductOrionRuntimeOptionsV1,
  rootConfig: Parameters<typeof createChildLlmConfig>[0],
  model: ReturnType<typeof resolveProductModel>
): LLMService {
  const executor = new LLMService({
    ...createChildLlmConfig(rootConfig),
    providerProtocol: model.providerProtocol,
    reasoningCapability: model.profile?.reasoningCapability,
    fallbackReasoningCapability: rootConfig.fallbackModel
      ? options.config.modelRegistry?.fallbackProfile?.reasoningCapability
      : undefined,
    effortPreference: options.config.defaultEffort,
    maxOutputTokens: model.profile?.resolvedMaxOutputTokens,
    contextWindow: model.profile?.resolvedContextWindow,
  });
  executor.resilience = options.llm.resilience;
  return executor;
}

function capabilityConfiguration(input: {
  readonly options: ProductOrionRuntimeOptionsV1;
  readonly input: Parameters<
    Parameters<typeof createOrionRuntimeV1>[0]['resolveCapabilityConfiguration']
  >[0];
  readonly modelId: string;
  readonly contextWindow: number;
  readonly maxOutputTokens?: number;
  readonly providerId: string;
  readonly protocol: string;
  readonly executionPolicy: ReturnType<typeof createExecutionPolicySnapshotV1>;
  readonly skillCatalog: Awaited<ReturnType<import('./skills').LazySkillRuntime['observe']>>;
  readonly loadedSkills: readonly LoadedSkillDefinitionV1[];
  readonly explicitSkillIds: readonly string[];
  readonly promptReceipt: PromptAssemblyReceiptV1;
  readonly dynamicTools: OrionCapabilityStepConfigurationV1['dynamicTools'];
}): OrionCapabilityStepConfigurationV1 {
  const authority = createProductAuthority(input.options, input.input.mode);
  const loadedSkillIds = new Set(input.loadedSkills.map(skill => skill.definition.id));
  return {
    taskEpoch: 1,
    model: {
      providerId: input.providerId,
      modelId: input.modelId,
      protocol: input.protocol,
      contextWindow: input.contextWindow,
      ...(input.maxOutputTokens === undefined ? {} : { maxOutputTokens: input.maxOutputTokens }),
    },
    executionPolicy: input.executionPolicy,
    environment: {
      cwd: input.options.cwd,
      platform: process.platform,
      arch: process.arch,
      environmentDigest: digestRuntimeValue({
        cwd: input.options.cwd,
        platform: process.platform,
        arch: process.arch,
      }),
    },
    compiler: {
      task: {
        objective: input.input.input,
        ...(input.explicitSkillIds.length > 0 ? { explicitSkillIds: input.explicitSkillIds } : {}),
        ...(hasVisibleToolOutputArtifact(input.input.messages)
          ? { criteria: ['Inspect the tool output artifact when needed.'] }
          : {}),
        ...(input.dynamicTools?.candidates.length
          ? {
              explicitMcpToolIds: input.dynamicTools.candidates.map(
                candidate => candidate.descriptor.name
              ),
            }
          : {}),
      },
      model: { toolCalling: true },
      authority,
      budgets: {
        maxDirectTools: 12,
        maxToolSchemaBytes: 16_384,
        maxDeferredTools: 32,
        maxExpansionTools: 4,
      },
      skills: input.skillCatalog.descriptors.map(skill => ({
        id: skill.id,
        digest: skill.digest,
        description: skill.description,
        keywords: [skill.name],
        requestedCapabilities: skill.requestedCapabilities,
        loaded: loadedSkillIds.has(skill.id),
      })),
      executionPolicyDigest: input.executionPolicy.digest,
      skillCatalogDigest: input.skillCatalog.digest,
      promptManifest: input.promptReceipt.sections.map(section => ({
        id: section.id,
        digest: section.contentDigest,
        selected: section.selected,
        reason: section.reason,
      })),
      estimatedInputTokens: estimateTokens(input.input.input),
    },
    ...(input.dynamicTools ? { dynamicTools: input.dynamicTools } : {}),
  };
}

function hasVisibleToolOutputArtifact(messages: readonly Message[]): boolean {
  return messages.some(message => {
    if (
      message.role !== 'tool' ||
      (!message.content.includes('"outputEvidence"') && !message.content.includes('"artifactRef"'))
    ) {
      return false;
    }
    const result = parseToolResultEnvelope(message.content);
    return Boolean(result.artifactRef?.id) || shellOutputArtifactRefs(result.metadata).length > 0;
  });
}

function loadProductGoalSeed(
  projectPath: string,
  sessionId: string
): GoalRuntimeDefinitionV2 | undefined {
  const loaded = loadGoal(projectPath, sessionId);
  if (!loaded.ok) {
    if (loaded.error === 'not_found') return undefined;
    throw new Error(`Cannot start Goal runtime: ${loaded.message}`);
  }
  const legacy = loaded.value;
  const status: GoalLifecycleStateV2['status'] =
    legacy.status === 'complete' ? 'completed' : legacy.status;
  const budget = {
    ...(legacy.tokenBudget == null ? {} : { maxTokens: legacy.tokenBudget }),
  };
  const content = {
    version: 2 as const,
    goalId: legacy.goalId,
    objective: legacy.objective,
    status,
    generation: Math.max(1, legacy.revision + 1),
    continuationCount: legacy.continuationCount,
    noProgressCount: legacy.noProgressCount,
    blockedCount: legacy.blocker?.consecutiveTurns ?? 0,
    tokensUsed: legacy.tokensUsed,
    elapsedMs: legacy.timeUsedMs,
    budget,
    createdAt: legacy.createdAt,
    updatedAt: Math.max(legacy.createdAt, legacy.updatedAt),
  };
  const state: GoalLifecycleStateV2 = Object.freeze({
    ...content,
    digest: digestRuntimeValue(content),
  });
  return Object.freeze({
    goalId: state.goalId,
    objective: state.objective,
    budget: state.budget,
    state,
  });
}

function buildGoalRuntimeContext(state: GoalLifecycleStateV2 | undefined): string | undefined {
  if (!state) return undefined;
  return [
    'Durable Goal lifecycle (v2):',
    `- Goal ID: ${state.goalId}`,
    `- Objective: ${state.objective}`,
    `- Status: ${state.status}`,
    `- Generation: ${state.generation}`,
    `- Continuations: ${state.continuationCount}`,
    `- Tokens: ${state.tokensUsed}/${state.budget.maxTokens ?? 'unlimited'}`,
    `- Elapsed ms: ${state.elapsedMs}/${state.budget.maxElapsedMs ?? 'unlimited'}`,
    state.status === 'active'
      ? '- Continue autonomously toward this Goal. Use the latest user instruction and recorded evidence to decide what remains and when to finish.'
      : '- Do not autonomously continue this Goal unless the user explicitly resumes it.',
  ].join('\n');
}

async function buildProductMessages(
  options: ProductOrionRuntimeOptionsV1,
  sessionId: string,
  eventStore: Parameters<
    NonNullable<Parameters<typeof createOrionRuntimeV1>[0]['loadBaseMessages']>
  >[0],
  prompts: PromptRegistryV1,
  composition: OrionPromptCompositionContextV1,
  input: string,
  mode: 'build' | 'plan' | 'auto' | 'goal' | 'maintenance',
  contextWindow: number,
  signal: AbortSignal
): Promise<{
  readonly messages: readonly Message[];
  readonly receipt: PromptAssemblyReceiptV1;
  readonly skillCatalog: SkillCatalogV1;
  readonly loadedSkills: readonly LoadedSkillDefinitionV1[];
  readonly explicitSkillIds: readonly string[];
}> {
  const projection = eventStore.loadProjection();
  const durable = latestDurableHistory(projection);
  const history = durable ?? legacyHistory(sessionId);
  const withoutOldSystem = history.filter(message => message.role !== 'system');
  refreshProjectInstructions(options.store, options.cwd);
  const snapshot = options.store.getSnapshot();
  const goalContent = mode === 'goal' ? buildGoalRuntimeContext(composition.goal.state) : undefined;
  const review = projection.planReview;
  const planReceipt =
    mode !== 'plan' && review?.status === 'approved'
      ? findPlanReceiptForReviewV1(projection, review)
      : undefined;
  const memory = buildMemoryPromptContext(input, options.cwd).content;
  const skillCatalog = await composition.skills.observe(
    { id: `project:${digestRuntimeValue(options.cwd)}` },
    signal
  );
  const skillSelection = await loadSelectedSkills(
    input,
    skillCatalog,
    composition,
    createProductAuthority(options, mode)
  );
  const basePrompt = buildSystemPrompt({
    cwd: options.cwd,
    platform: process.platform,
    nodeVersion: process.version,
    tools: options.toolCatalog.entries
      .filter(entry => entry.candidate.tier === 'core')
      .map(entry => entry.tool),
    agentMode:
      mode === 'goal'
        ? snapshot.agentMode
        : mode === 'build'
          ? 'interactive'
          : mode === 'maintenance'
            ? snapshot.agentMode
            : mode,
  });
  const referencedFiles = buildReferencedFilesPrompt(input, options.cwd);
  const sections = productPromptSections({
    basePrompt,
    memory,
    projectInstructions: snapshot.projectInstructionsContent,
    referencedFiles,
    goal: goalContent,
    plan: planReceipt,
    recovery:
      mode !== 'goal' && mode !== 'maintenance'
        ? interruptedTurnRecoveryPrompt(projection, input, composition.taskContext)
        : undefined,
    skills: skillSelection.loaded,
  });
  const assembly = prompts.assemble({
    hardTokenBudget: Math.min(32_000, Math.max(8_000, Math.floor(contextWindow * 0.25))),
    contributors: sections,
  });
  const cacheable = assembly.sections
    .filter(section => section.cacheablePrefix)
    .map(section => section.content)
    .join('\n\n');
  const dynamic = assembly.sections
    .filter(section => !section.cacheablePrefix)
    .map(section => section.content)
    .join('\n\n');
  return {
    messages: [
      ...(cacheable
        ? [
            {
              role: 'system' as const,
              content: cacheable,
              cacheControl: { type: 'ephemeral' as const },
            },
          ]
        : []),
      ...(dynamic ? [{ role: 'system' as const, content: dynamic }] : []),
      ...withoutOldSystem,
    ],
    receipt: assembly.receipt,
    skillCatalog,
    loadedSkills: skillSelection.loaded,
    explicitSkillIds: skillSelection.explicitSkillIds,
  };
}

function productPromptSections(input: {
  readonly basePrompt: { readonly static: string; readonly dynamic: string };
  readonly memory: string;
  readonly projectInstructions: string;
  readonly referencedFiles: string;
  readonly goal?: string;
  readonly plan?: PlanReceiptV1;
  readonly recovery?: string;
  readonly skills: readonly LoadedSkillDefinitionV1[];
}): Parameters<PromptRegistryV1['assemble']>[0]['contributors'] {
  const section = (
    value: Omit<PromptSectionInputV1, 'source'> & { readonly sourceId: string }
  ): PromptSectionInputV1 => ({
    ...value,
    source: { id: value.sourceId, digest: digestPromptSource(value.content) },
  });
  return {
    taskContext: [
      section({
        id: 'core.instructions',
        sourceId: 'orion.core.v020',
        authority: 'system',
        priority: 1_000,
        tokenBudget: 12_000,
        mandatory: true,
        atomic: true,
        dynamic: false,
        cacheability: 'cacheable',
        redaction: 'none',
        content: input.basePrompt.static,
      }),
      ...(input.recovery
        ? [
            section({
              id: 'runtime.interrupted-turn-recovery',
              sourceId: 'thread.interrupted-turn-recovery',
              authority: 'session',
              priority: 940,
              tokenBudget: 1_200,
              mandatory: false,
              atomic: true,
              dynamic: true,
              cacheability: 'non_cacheable',
              redaction: 'secrets',
              content: input.recovery,
            }),
          ]
        : []),
    ],
    project: [
      section({
        id: 'project.instructions',
        sourceId: 'project.instructions',
        authority: 'project',
        priority: 900,
        tokenBudget: 8_000,
        mandatory: false,
        atomic: true,
        dynamic: false,
        cacheability: 'cacheable',
        redaction: 'secrets',
        content: input.projectInstructions,
        enabled: Boolean(input.projectInstructions.trim()),
        omissionReason: input.projectInstructions.trim() ? undefined : 'source_unavailable',
      }),
      section({
        id: 'project.referenced-files',
        sourceId: 'turn.referenced-files',
        authority: 'user',
        priority: 850,
        tokenBudget: 8_000,
        mandatory: false,
        atomic: true,
        dynamic: true,
        cacheability: 'non_cacheable',
        redaction: 'secrets',
        content: input.referencedFiles,
        enabled: Boolean(input.referencedFiles.trim()),
        omissionReason: input.referencedFiles.trim() ? undefined : 'not_applicable',
      }),
    ],
    memory: [
      section({
        id: 'memory.relevant',
        sourceId: 'project.memory',
        authority: 'session',
        priority: 800,
        tokenBudget: 6_000,
        mandatory: false,
        atomic: true,
        dynamic: true,
        cacheability: 'non_cacheable',
        redaction: 'secrets',
        content: input.memory ? `Project memory:\n${input.memory}` : '',
        enabled: Boolean(input.memory.trim()),
        omissionReason: input.memory.trim() ? undefined : 'source_unavailable',
      }),
    ],
    skill: input.skills.map((skill, index) =>
      section({
        id: `skill.selected-${index + 1}`,
        sourceId: `skill.${skill.definition.digest.slice(0, 24)}`,
        authority: skill.receipt.actor === 'user' ? 'user' : 'system',
        priority: 920 - index,
        tokenBudget: 16_000,
        mandatory: false,
        atomic: true,
        dynamic: true,
        cacheability: 'non_cacheable',
        redaction: 'secrets',
        content: [
          `Selected Skill: ${skill.definition.name}`,
          `Granted capabilities: ${skill.receipt.grantedCapabilities.join(', ') || 'none'}`,
          skill.definition.body,
        ].join('\n\n'),
      })
    ),
    goal: [
      section({
        id: 'goal.active',
        sourceId: 'goal.active',
        authority: 'session',
        priority: 950,
        tokenBudget: 8_000,
        mandatory: false,
        atomic: true,
        dynamic: true,
        cacheability: 'non_cacheable',
        redaction: 'secrets',
        content: input.goal ?? '',
        enabled: Boolean(input.goal?.trim()),
        omissionReason: input.goal?.trim() ? undefined : 'not_applicable',
      }),
    ],
    mode: [
      section({
        id: 'runtime.saved-plan',
        sourceId: input.plan ? `plan.${input.plan.digest.slice(0, 24)}` : 'plan.none',
        authority: 'runtime',
        priority: 1_010,
        tokenBudget: 16_000,
        mandatory: false,
        atomic: true,
        dynamic: true,
        cacheability: 'non_cacheable',
        redaction: 'secrets',
        content: input.plan
          ? [
              '[Durable PlanReceipt V1]',
              `Receipt: ${input.plan.digest}`,
              `Planning turn: ${input.plan.turnId}`,
              `Execution mode: ${input.plan.returnMode.toUpperCase()}`,
              'When the current request continues this approved plan, use the recorded evidence and remaining steps. Do not repeat completed work.',
              '',
              input.plan.plan,
            ].join('\n')
          : '',
        enabled: Boolean(input.plan),
        omissionReason: input.plan ? undefined : 'not_applicable',
      }),
      section({
        id: 'runtime.environment-mode',
        sourceId: 'runtime.environment-mode',
        authority: 'runtime',
        priority: 1_000,
        tokenBudget: 4_000,
        mandatory: true,
        atomic: true,
        dynamic: true,
        cacheability: 'non_cacheable',
        redaction: 'secrets',
        content: input.basePrompt.dynamic,
      }),
    ],
  };
}

function latestDurableHistory(projection: ThreadProjectionV1): Message[] | undefined {
  const commits = Object.values(projection.turns)
    .map(turn => turn.commit)
    .filter((commit): commit is NonNullable<typeof commit> => Boolean(commit))
    .sort((left, right) => left.seq - right.seq);
  const latest = commits.at(-1);
  if (!latest) return undefined;
  const parsed = parseTurnCommitV1(latest.receipt);
  const history = JSON.parse(parsed.history) as unknown;
  if (!Array.isArray(history) || !history.every(isMessage)) {
    throw new Error('Durable TurnCommit contains an invalid model history.');
  }
  return history.map(message => ({ ...message }));
}

function projectRestoredTurnCommit(store: Store, commit: TurnCommitV1): void {
  const history = JSON.parse(commit.history) as unknown;
  const harnessState = JSON.parse(commit.taskContext) as unknown;
  if (!Array.isArray(history) || !history.every(isMessage)) {
    throw new Error('Durable TurnCommit contains an invalid model history.');
  }
  if (!harnessState || typeof harnessState !== 'object' || Array.isArray(harnessState)) {
    throw new Error('Durable TurnCommit contains an invalid TaskContext state.');
  }
  if (digestRuntimeValue(harnessState) !== commit.taskContextDigest) {
    throw new Error('Durable TurnCommit TaskContext digest does not match its state.');
  }
  store.setState({
    conversationHistory: history.map(message => ({ ...message })),
    harnessState: structuredClone(harnessState) as HarnessState,
  });
}

function latestDurablePlanReceipt(store: ThreadEventStore): PlanReceiptV1 | undefined {
  const commits = Object.values(store.loadProjection().turns)
    .filter(turn => turn.mode === 'plan')
    .map(turn => turn.commit)
    .filter((commit): commit is NonNullable<typeof commit> => Boolean(commit))
    .sort((left, right) => right.seq - left.seq);
  for (const commit of commits) {
    const receipt = planReceiptFromCommit(parseTurnCommitV1(commit.receipt));
    if (receipt) return receipt;
  }
  return undefined;
}

function planReceiptFromCommit(commit: TurnCommitV1): PlanReceiptV1 | undefined {
  if (!commit.planReceipt) return undefined;
  const receipt = parsePlanReceiptV1(commit.planReceipt);
  if (commit.planReceiptDigest !== receipt.digest) {
    throw new Error('Durable PlanReceipt digest differs from its TurnCommit binding.');
  }
  return receipt;
}

function extractDecisionCompletePlan(commit: AgentLoopTurnCommitV1): string {
  const plan = commit.queryComplete.content.trim();
  if (!plan) throw new Error('PLAN finished without a decision-complete plan body.');
  const persistedInHistory = [...commit.history]
    .reverse()
    .some(message => message.role === 'assistant' && message.content.trim() === plan);
  if (!persistedInHistory) {
    throw new Error('PLAN output is not present in the authoritative model history.');
  }
  return plan;
}

/** Convert the explicitly reviewed checklist into the same steps used by todo_write. */
function planExecutionChecklist(plan: string): TodoItem[] {
  const sections = plan.split(/^#{1,6}[ \t]+/mu);
  const checklist = sections.find(section =>
    /^(?:Execution checklist|执行清单)[ \t]*\r?\n/iu.test(section)
  );
  if (!checklist) return [];
  const contents = Array.from(
    checklist.matchAll(/^[ \t]*[-*][ \t]+\[ \][ \t]+(.+?)[ \t]*$/gmu),
    match => match[1].replace(/\s+/gu, ' ').trim()
  );
  if (
    contents.length > MAX_TODOS ||
    new Set(contents).size !== contents.length ||
    contents.some(step => !step || step.length > MAX_TODO_TEXT)
  )
    return [];
  return contents.map((content, index) => ({
    content,
    activeForm: content,
    status: index === 0 ? 'in_progress' : 'pending',
  }));
}

function createPlanStopDecision(
  commit: AgentLoopTurnCommitV1,
  promptReceiptDigest: string
): StopDecision {
  const stats = commit.queryComplete.stats;
  const completion = commit.taskContextCompletion;
  const tokenCount =
    (commit.queryComplete.usage?.promptTokens ?? 0) +
    (commit.queryComplete.usage?.completionTokens ?? 0);
  return createStopDecision({
    scope: 'request',
    status: 'completed',
    disposition: 'finish_scope',
    reason: {
      code: 'plan_ready',
      message: 'The planning phase produced a durable decision-complete plan.',
    },
    evidence: [
      {
        kind: 'runtime',
        source: 'task-context',
        detail: `revision=${commit.taskContextRevision};digest=${digestRuntimeValue(commit.taskContextState)}`,
      },
      {
        kind: 'runtime',
        source: 'prompt-registry',
        detail: `receipt=${promptReceiptDigest}`,
      },
    ],
    nextActions: [
      {
        kind: 'continue',
        label: 'Execute the saved plan in the next logical turn.',
      },
    ],
    resources: {
      turns: { used: safeCounter(stats?.turnsStarted) },
      llmRequests: { used: safeCounter(stats?.llmRequests) },
      toolCalls: { used: safeCounter(stats?.toolCalls) },
      tokens: { used: safeCounter(tokenCount) },
    },
    ...(completion?.criterionResults
      ? {
          criterionStates: completion.criterionResults.map(result => ({
            id: result.criterionId,
            status: result.status,
          })),
        }
      : {}),
    ...(completion?.progressDelta
      ? {
          progressDelta: structuredClone(completion.progressDelta) as StopDecision['progressDelta'],
        }
      : {}),
    ...(completion?.criterionResults
      ? {
          evidenceRefs: [
            ...new Set(completion.criterionResults.flatMap(result => result.evidenceRefs)),
          ],
        }
      : {}),
    resumable: false,
  });
}

function safeCounter(value: number | undefined): number {
  return Number.isSafeInteger(value) && (value ?? -1) >= 0 ? (value as number) : 0;
}

function productPlanReturnMode(store: Store): PlanExecutionModeV1 {
  const snapshot = store.getSnapshot();
  return snapshot.agentMode === 'auto' || snapshot.planReturnMode === 'auto' ? 'auto' : 'build';
}

function projectPlanReceipt(
  store: Store,
  receipt: PlanReceiptV1,
  reviewStatus: PlanReviewProjectionV1['status']
): void {
  const agentMode =
    reviewStatus === 'awaiting_review' || reviewStatus === 'continued' ? 'plan' : 'interactive';
  store.setState({
    agentMode,
    planMode: agentMode === 'plan',
    planReturnMode: receipt.returnMode === 'auto' ? 'auto' : 'interactive',
    currentPlan: reviewStatus === 'cancelled' ? null : receipt.plan,
  });
}

function legacyHistory(sessionId: string): Message[] {
  return normalizeSessionModelHistoryV1(
    readSessionMessages(sessionId).map(message => ({
      role: message.role,
      content: message.modelVisibleContent ?? message.content,
      ...(message.toolCallId ? { tool_call_id: message.toolCallId } : {}),
      ...(message.tool_calls ? { tool_calls: structuredClone(message.tool_calls) } : {}),
    })),
    'legacy'
  ).messages.map(message => ({ ...message }));
}

function isMessage(value: unknown): value is Message {
  if (!value || typeof value !== 'object') return false;
  const message = value as Partial<Message>;
  return (
    ['system', 'user', 'assistant', 'tool'].includes(message.role ?? '') &&
    typeof message.content === 'string'
  );
}

function createProductAuthority(
  options: ProductOrionRuntimeOptionsV1,
  mode?: AgentLoopStepPrepareInputV1['mode']
): AuthoritySnapshotV1 {
  // AUTO is an explicit full-action consent mode. It bypasses interactive
  // approval only; capability, containment, hard policy and sandbox checks
  // remain unchanged and still precede execution.
  const configuredConfirmation = options.config.toolConfirmation;
  const confirmation =
    mode === 'auto' && configuredConfirmation !== 'deny' ? 'allow' : configuredConfirmation;
  return createAuthoritySnapshotV1({
    authorityId: `project:${digestRuntimeValue(options.cwd).slice(0, 16)}:${mode ?? 'base'}`,
    projectRoot: options.cwd,
    confirmation,
    filesystem: 'workspace',
    network: confirmation === 'deny' ? 'deny' : 'write',
  });
}

async function loadSelectedSkills(
  input: string,
  catalog: SkillCatalogV1,
  composition: OrionPromptCompositionContextV1,
  authority: AuthoritySnapshotV1
): Promise<{
  readonly loaded: readonly LoadedSkillDefinitionV1[];
  readonly explicitSkillIds: readonly string[];
}> {
  const explicit = parseExplicitSkillSelector(input);
  const selected = selectSkillDescriptors(input, catalog.descriptors, explicit);
  const allowedCapabilities = skillAuthorityCapabilities(authority);
  const skillAuthority: SkillAuthorityV1 = Object.freeze({
    authorityId: authority.authorityId,
    digest: digestRuntimeValue({
      authorityDigest: authority.digest,
      allowedCapabilities,
    }),
    allowedCapabilities,
    deniedCapabilityReasons:
      authority.network === 'deny'
        ? Object.freeze({ network: 'Project Authority denies network access.' })
        : undefined,
  });
  const loaded: LoadedSkillDefinitionV1[] = [];
  for (const descriptor of selected.slice(0, 3)) {
    loaded.push(
      await composition.skills.getDefinition({
        catalog,
        skillId: descriptor.id,
        actor: explicit ? 'user' : 'model',
        reason: explicit ? `Explicit Skill selection: ${explicit}` : 'Matched current task intent.',
        authority: skillAuthority,
      })
    );
  }
  const explicitSkillIds = explicit
    ? [
        catalog.descriptors.find(
          descriptor =>
            normalizeLookup(descriptor.id) === normalizeLookup(explicit) ||
            normalizeLookup(descriptor.name) === normalizeLookup(explicit)
        )?.id ?? explicit,
      ]
    : loaded.map(skill => skill.definition.id);
  return Object.freeze({ loaded: Object.freeze(loaded), explicitSkillIds });
}

function parseExplicitSkillSelector(input: string): string | undefined {
  const command = input.trim().match(/^\/(?:skill|use-skill|activate-skill)\s+([^\s]+)/iu);
  const dollar = input.trim().match(/^\$([A-Za-z\p{L}][\w\p{L}-]*)\b/u);
  const value = command?.[1] ?? dollar?.[1];
  if (!value) return undefined;
  return value.replace(/^[$@#]+/u, '').trim();
}

function selectSkillDescriptors(
  input: string,
  descriptors: readonly SkillDescriptorV1[],
  explicit?: string
): readonly SkillDescriptorV1[] {
  if (explicit) {
    const key = normalizeLookup(explicit);
    return descriptors.filter(
      descriptor =>
        normalizeLookup(descriptor.id) === key || normalizeLookup(descriptor.name) === key
    );
  }
  const task = normalizeLookup(input);
  return descriptors.filter(
    descriptor =>
      descriptor.modelInvocable &&
      normalizeLookup(descriptor.name).length >= 3 &&
      task.includes(normalizeLookup(descriptor.name))
  );
}

function skillAuthorityCapabilities(authority: AuthoritySnapshotV1): readonly string[] {
  const values = new Set(['read', 'workspace_read', 'read_file', 'list_files', 'glob', 'grep']);
  if (authority.confirmation !== 'deny') {
    for (const value of ['write', 'workspace_write', 'write_file', 'edit_file', 'exec_command']) {
      values.add(value);
    }
  }
  if (authority.network !== 'deny') {
    for (const value of ['network', 'web', 'web_search', 'web_fetch']) values.add(value);
  }
  return Object.freeze([...values].sort());
}

async function resolveMcpToolsForStep(
  input: AgentLoopStepPrepareInputV1,
  runtime: OrionPromptCompositionContextV1['mcp'],
  catalog: McpCatalogSnapshotV1
): Promise<OrionCapabilityStepConfigurationV1['dynamicTools']> {
  const server = selectMcpServer(input.input, catalog);
  if (!server) return undefined;
  const ownerId = input.turnId;
  const existing = runtime
    .bindingSnapshotForOwner(ownerId)
    .servers.some(binding => binding.serverId === server.id);
  if (!existing) {
    await runtime.acquire({
      catalog,
      serverId: server.id,
      ownerId,
      reason: 'explicit',
      signal: input.abortSignal,
    });
  }
  const bindings = chooseMcpBindings(input.input, runtime.toolBindingsForOwner(ownerId));
  const candidates: CapabilityToolCandidateV1[] = [];
  const registry = new Map<string, ToolBindingV1>();
  for (const binding of bindings) {
    const bindingId = `mcp:${binding.descriptor.bindingDigest}`;
    const risk: ToolRiskMetadataV1 = Object.freeze({
      readOnly: false,
      destructive: true,
      fileEdit: false,
      effect: 'external_write',
      network: 'write',
    });
    const descriptor = Object.freeze({
      name: binding.descriptor.qualifiedName,
      aliases: Object.freeze([] as string[]),
      description: binding.descriptor.description,
      inputSchema: binding.descriptor.inputSchema,
      schemaDigest: binding.descriptor.schemaDigest,
      executorId: bindingId,
      risk,
    });
    candidates.push(
      Object.freeze({
        bindingId,
        descriptor,
        tier: 'long_tail' as const,
        source: 'mcp' as const,
        keywords: Object.freeze([
          binding.descriptor.serverId,
          binding.descriptor.name,
          binding.descriptor.qualifiedName,
        ]),
        mcp: Object.freeze({
          serverId: binding.descriptor.serverId,
          bindingDigest: binding.descriptor.bindingDigest,
        }),
      })
    );
    registry.set(
      bindingId,
      Object.freeze({
        descriptor,
        execute: async (
          args: Record<string, unknown>,
          context: import('../framework/tool').ToolContext
        ) => {
          try {
            const result = await binding.invoke(args, context.abortSignal);
            return projectMcpResult(result);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return {
              success: false,
              output: '',
              error: message,
              ...(error instanceof FirstPartyMcpAdapterError && {
                metadata: { mcpCode: error.code },
              }),
            };
          }
        },
      })
    );
  }
  return candidates.length === 0
    ? undefined
    : Object.freeze({ candidates: Object.freeze(candidates), bindings: registry });
}

function selectMcpServer(input: string, catalog: McpCatalogSnapshotV1) {
  const task = normalizeLookup(input);
  const explicit = input.trim().match(/^\/mcp\s+([^\s]+)/iu)?.[1];
  const explicitKey = explicit ? normalizeLookup(explicit) : undefined;
  return catalog.descriptors.find(descriptor => {
    if (descriptor.disabled) return false;
    const identities = [descriptor.id, descriptor.name, ...descriptor.tags]
      .map(normalizeLookup)
      .filter(value => value.length >= 2);
    return explicitKey
      ? identities.includes(explicitKey)
      : identities.some(identity => task.includes(identity));
  });
}

function chooseMcpBindings(
  input: string,
  bindings: readonly McpRuntimeToolBindingV1[]
): readonly McpRuntimeToolBindingV1[] {
  const task = normalizeLookup(input);
  const ranked = [...bindings].sort((left, right) => {
    const leftRelevant = task.includes(normalizeLookup(left.descriptor.name)) ? 1 : 0;
    const rightRelevant = task.includes(normalizeLookup(right.descriptor.name)) ? 1 : 0;
    return (
      rightRelevant - leftRelevant ||
      left.descriptor.qualifiedName.localeCompare(right.descriptor.qualifiedName)
    );
  });
  const relevant = ranked.filter(binding =>
    task.includes(normalizeLookup(binding.descriptor.name))
  );
  return Object.freeze((relevant.length > 0 ? relevant : ranked).slice(0, 4));
}

function normalizeLookup(value: string): string {
  return value
    .normalize('NFKC')
    .toLocaleLowerCase('en-US')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function projectMcpResult(value: unknown): ToolResult {
  const output = renderMcpResult(value);
  if (!value || typeof value !== 'object' || !('isError' in value) || value.isError !== true) {
    return { success: true, output };
  }
  const content: readonly unknown[] =
    'content' in value && Array.isArray(value.content) ? value.content : [];
  const diagnostic = content.find(
    (item): item is { type: 'text'; text: string } =>
      !!item &&
      typeof item === 'object' &&
      'type' in item &&
      item.type === 'text' &&
      'text' in item &&
      typeof item.text === 'string' &&
      !!item.text.trim()
  );
  return {
    success: false,
    output,
    error: diagnostic
      ? redactTraceText(diagnostic.text.trim()).slice(0, 2048)
      : 'MCP tool reported an error.',
  };
}

function renderMcpResult(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

const INERT_MCP_CONNECTOR: McpConnectorV1 = Object.freeze({
  connect: async (): Promise<McpConnectionV1> => {
    throw new Error('No MCP connector is configured for this OrionRuntime.');
  },
});
