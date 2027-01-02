import {
  RequestError,
  type AgentContext,
  type ContentBlock,
  type NewSessionRequest,
  type PromptResponse,
  type SessionConfigOption,
} from '@agentclientprotocol/sdk';
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

import { CONFIG_FILE_NAME } from '../product/identity';
import { parseTargetCommand } from '../commands/target-command';
import { getConfigDir } from '../product/paths';
import { isStopDecisionResumable, type StopDecision } from '../framework/stop-decision';
import type { WorkspaceFileReview } from '../framework/tool';
import type { AgentRuntimeRunnerV1 } from '../runtime/agent-runtime-runner';
import { OrionRuntimeV1Error } from '../runtime/orion-runtime-v1';
import { FirstPartyMcpAdapterError, type FirstPartyMcpServerConfigV1 } from '../runtime/mcp';
import { createProductUiRuntime } from '../runtime/product-bootstrap';
import type { RuntimeEventEnvelopeV1 } from '../runtime/protocol/runtime-protocol-v1';
import type { ThreadRuntimeV1 } from '../runtime/thread-runtime';
import { goalUiSnapshot } from '../runtime/thread-ui-adapter';
import { parseTurnCommitV1 } from '../runtime/turn-commit';
import type { OrionCodeUiRuntime } from '../runtime/ui-events';
import { acquireFileLockSync, FileLockBusyError } from '../services/file-lock';
import { redactTraceText } from '../services/redaction';
import { loadSessionMeta, resolveProjectPath, resumeSession } from '../services/session-storage';
import { acpPausedOutcome, AcpSessionUpdates } from './session-updates';

const PERMISSIONS = [
  { value: 'ask', name: 'Ask before sensitive actions' },
  { value: 'deny', name: 'Read only' },
  { value: 'allow', name: 'Allow workspace actions' },
] as const;

const SESSION_UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

function diagnostic(error: unknown): string {
  return redactTraceText(error instanceof Error ? error.message : String(error)).slice(0, 512);
}

function acpStopDetails(decision: StopDecision): { reasonCode: string; resumable: boolean } {
  return { reasonCode: decision.reason.code, resumable: isStopDecisionResumable(decision) };
}

async function workspaceDirectory(cwd: string): Promise<string> {
  if (isAbsolute(cwd)) {
    try {
      const directory = await realpath(cwd);
      if ((await stat(directory)).isDirectory()) return directory;
    } catch {
      // Keep system paths and platform-specific errors out of the protocol.
    }
  }
  throw RequestError.invalidParams(undefined, 'cwd must be an existing absolute directory');
}

function sessionMcpServers(
  servers: NewSessionRequest['mcpServers'],
  cwd: string
): Readonly<Record<string, FirstPartyMcpServerConfigV1>> {
  const configs = new Map<string, FirstPartyMcpServerConfigV1>();
  for (const server of servers) {
    const name = server.name.trim();
    if (!name || configs.has(name)) {
      throw RequestError.invalidParams(undefined, 'MCP server names must be nonempty and unique');
    }
    if ('type' in server && server.type === 'http') {
      const headers = new Map<string, string>();
      for (const header of server.headers) {
        const key = header.name.toLowerCase();
        if (headers.has(key))
          throw RequestError.invalidParams(undefined, 'Duplicate MCP HTTP header');
        headers.set(key, header.value);
      }
      configs.set(name, { type: 'http', url: server.url, headers: Object.fromEntries(headers) });
      continue;
    }
    if (!('command' in server) || typeof server.command !== 'string') {
      throw RequestError.invalidParams(undefined, 'MCP supports stdio and Streamable HTTP servers');
    }
    if (!isAbsolute(server.command) || server.command.includes('\0')) {
      throw RequestError.invalidParams(undefined, 'MCP commands must be absolute executable paths');
    }
    if (server.args.some(value => value.includes('\0'))) {
      throw RequestError.invalidParams(undefined, 'Malformed MCP command arguments');
    }

    const env = new Map<string, string>();
    for (const variable of server.env) {
      if (
        !variable.name ||
        /[=\0]/.test(variable.name) ||
        variable.value.includes('\0') ||
        env.has(variable.name)
      ) {
        throw RequestError.invalidParams(undefined, 'Malformed or duplicate MCP environment name');
      }
      env.set(variable.name, variable.value);
    }
    configs.set(name, {
      type: 'stdio',
      command: server.command,
      args: server.args,
      env: Object.fromEntries(env),
      cwd,
    });
  }
  return Object.fromEntries(configs);
}

function promptText(blocks: readonly ContentBlock[]): string {
  const parts: string[] = [];
  for (const block of blocks) {
    switch (block.type) {
      case 'text':
        parts.push(block.text);
        break;
      case 'resource_link':
        parts.push(
          '[ACP resource link] ' +
            JSON.stringify({
              uri: block.uri,
              name: block.name,
              description: block.description,
              mimeType: block.mimeType,
            })
        );
        break;
      default:
        throw RequestError.invalidParams(
          undefined,
          'Supported prompt blocks are text and resource_link'
        );
    }
  }
  const text = parts.join('\n\n').trim();
  if (!text) throw RequestError.invalidParams(undefined, 'Prompt is empty');
  return text;
}

interface ActiveTurn {
  readonly abort: AbortController;
  id?: string;
  terminal?: 'completed' | 'interrupted' | 'failed';
  error?: string;
  stopDecision?: StopDecision;
}

class AcpSession {
  private readonly updates: AcpSessionUpdates;
  private readonly runner: AgentRuntimeRunnerV1;
  private active?: ActiveTurn;
  private configuring = false;
  private thread?: ThreadRuntimeV1;
  private goalFlight?: Promise<void>;
  private goalTurnId?: string;
  private closed = false;

  constructor(
    readonly id: string,
    private readonly runtime: OrionCodeUiRuntime,
    createRunner: NonNullable<OrionCodeUiRuntime['createAgentRunner']>,
    client: AgentContext,
    private readonly releaseLease: () => void,
    private readonly workspaceReviews: boolean,
    private readonly goalControls: boolean
  ) {
    this.updates = new AcpSessionUpdates(
      id,
      client,
      () => this.cancel(),
      workspaceReviews,
      goalControls
    );
    this.runner = createRunner(this.updates, {
      approvalHandler: request => this.updates.confirm(request),
      replayHistoryOnRestore: true,
    });
  }

  async restore(): Promise<void> {
    if (!this.runner.restoreSession) throw new Error('Session restore is unavailable');
    this.updates.setReplaying(true);
    try {
      await this.runner.restoreSession();
      await this.updates.flush();
    } finally {
      this.updates.setReplaying(false);
    }
  }

  get model(): string | undefined {
    return this.workspaceReviews ? this.runtime.llm?.getModel() : undefined;
  }

  configOptions(): SessionConfigOption[] {
    if (!this.workspaceReviews || !this.runtime.sessionComposerControls) return [];
    const controls = this.runtime.sessionComposerControls;
    const currentValue = controls.describe().model.modelId;
    const { models, unavailableProviders } = controls.catalog();
    const options = models
      .filter(
        model =>
          model.id === currentValue || !unavailableProviders.some(p => p.id === model.providerId)
      )
      .map(model => ({ value: model.id, name: model.label, description: model.providerLabel }));
    return [
      { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue, options },
      {
        id: 'permission',
        name: 'Permissions',
        category: '_orion_permission',
        type: 'select',
        currentValue: this.runtime.config.toolConfirmation,
        options: PERMISSIONS.map(option => ({ ...option })),
      },
    ];
  }

  async configure(configId: string, value: unknown): Promise<SessionConfigOption[]> {
    const controls = this.runtime.sessionComposerControls;
    if (!this.workspaceReviews || !controls)
      throw RequestError.methodNotFound('session/set_config_option');
    if (this.active || this.configuring || this.goalFlight) {
      throw RequestError.invalidRequest(undefined, 'Change conversation settings between turns.');
    }
    const permission = PERMISSIONS.find(option => option.value === value);
    if (
      (configId !== 'model' || typeof value !== 'string') &&
      (configId !== 'permission' || !permission)
    ) {
      throw RequestError.invalidParams(undefined, 'Unsupported conversation setting');
    }
    this.configuring = true;
    this.updates.setMuted(true);
    try {
      if (configId === 'model' && typeof value === 'string') {
        await controls.selectModel({ modelId: value, effort: 'auto' });
      } else if (permission) {
        const previous = this.runtime.config.toolConfirmation;
        if (previous !== permission.value) {
          this.runtime.config.toolConfirmation = permission.value;
          try {
            await this.runtime.rebindSessionRuntime?.();
          } catch (error) {
            this.runtime.config.toolConfirmation = previous;
            throw error;
          }
        }
      }
      return this.configOptions();
    } catch (error) {
      throw RequestError.invalidParams(undefined, diagnostic(error));
    } finally {
      this.updates.setMuted(false);
      this.configuring = false;
    }
  }

  bindThread(thread: ThreadRuntimeV1): void {
    this.thread = thread;
  }

  async goal(params: { readonly command?: string; readonly objective?: string }) {
    if (!this.goalControls || !this.runner.controlGoal) {
      throw RequestError.methodNotFound('_orion/goal');
    }
    const parsed = params.objective
      ? ({ ok: true, input: { action: 'create', objective: params.objective } } as const)
      : parseTargetCommand(params.command ?? '');
    if (!parsed.ok) throw RequestError.invalidParams(undefined, parsed.error);
    const { action } = parsed.input;
    const reading = action === 'status';
    const stopping = action === 'pause' || action === 'clear';
    if (!reading && (this.active || this.configuring || (this.goalFlight && !stopping))) {
      throw RequestError.invalidRequest(
        undefined,
        'Wait for the active turn, or pause the running Goal.'
      );
    }
    if (!reading) this.configuring = true;
    try {
      if (stopping && this.goalTurnId) this.runner.interrupt?.(`Goal ${action}`);
      const result = await this.runner.controlGoal(parsed.input);
      if (result.scheduleContinuation) this.trackGoal();
      await this.updates.flush();
      return {
        accepted: result.accepted,
        message: result.message,
        snapshot: result.state ? goalUiSnapshot(result.state) : null,
        running: Boolean(this.goalFlight),
      };
    } catch (error) {
      throw RequestError.internalError(undefined, diagnostic(error));
    } finally {
      if (!reading) this.configuring = false;
    }
  }

  private trackGoal(): void {
    const thread = this.thread;
    if (!thread || this.goalFlight || this.closed) return;
    this.updates.goalUpdate({ running: true });
    let snapshot: ReturnType<typeof goalUiSnapshot> | null | undefined;
    this.goalFlight = thread
      .waitForIdle()
      .then(async () => {
        if (this.closed) return;
        const result = await this.runner.controlGoal?.({ action: 'status' });
        snapshot = result?.state ? goalUiSnapshot(result.state) : null;
      })
      .catch(() => {
        // A failed refresh must still release the running indicator.
      })
      .finally(() => {
        this.goalFlight = undefined;
        if (!this.closed)
          this.updates.goalUpdate({
            running: false,
            ...(snapshot !== undefined ? { snapshot } : {}),
          });
      });
  }

  steer(turnId: string, text: string): void {
    if (!this.workspaceReviews) throw RequestError.methodNotFound('_orion/steer');
    if (!this.thread || this.active?.id !== turnId || this.active.abort.signal.aborted) {
      throw RequestError.invalidRequest(undefined, 'The selected turn can no longer be steered.');
    }
    const result = this.thread.dispatch({
      type: 'turn.steer',
      data: { input: promptText([{ type: 'text', text }]) },
    });
    if (result.status !== 'steered') {
      throw RequestError.invalidRequest(undefined, 'The selected turn can no longer be steered.');
    }
  }

  reviewWorkspaceWrite(turnId: string, callId: string, review: WorkspaceFileReview): void {
    // Publishing is deferred until the corresponding successful, committed tool event.
    if (this.active?.id === turnId || this.goalTurnId === turnId)
      this.updates.retainReview(callId, review);
  }

  toolRunning(turnId: string, callId: string, name: string, command: unknown): void {
    if (this.active?.id === turnId || this.goalTurnId === turnId)
      this.updates.toolRunning(callId, name, command);
  }

  observe(events: readonly RuntimeEventEnvelopeV1[]): void {
    const turn = this.active;
    for (const { turnId, payload } of events) {
      if (!turnId) continue;
      if (this.goalControls && payload.type === 'turn.started' && payload.data.mode === 'goal') {
        this.goalTurnId = turnId;
        this.trackGoal();
      }
      if (
        this.goalTurnId === turnId &&
        ['turn.completed', 'turn.failed', 'turn.interrupted'].includes(payload.type)
      ) {
        this.goalTurnId = undefined;
      }
      if (!turn) continue;
      if (payload.type === 'turn.started' && payload.data.mode !== 'maintenance' && !turn.id) {
        turn.id = turnId;
        this.updates.promptAccepted(turnId, payload.data.input);
      }
      if (turn.id !== turnId) continue;
      switch (payload.type) {
        case 'turn.committed': {
          const commit = parseTurnCommitV1(payload.data.receipt);
          if (commit.stopDecision)
            turn.stopDecision = JSON.parse(commit.stopDecision) as StopDecision;
          break;
        }
        case 'turn.completed':
          turn.terminal = 'completed';
          break;
        case 'turn.interrupted':
          turn.terminal = 'interrupted';
          turn.error = payload.data.reason;
          break;
        case 'turn.failed':
          turn.terminal = 'failed';
          turn.error = payload.data.error;
          break;
      }
    }
  }

  async prompt(
    blocks: readonly ContentBlock[],
    requestSignal: AbortSignal
  ): Promise<PromptResponse> {
    if (this.active || this.configuring || this.goalFlight) {
      throw RequestError.invalidRequest(
        { sessionId: this.id },
        'This session has an active prompt'
      );
    }

    const input = promptText(blocks);
    const turn: ActiveTurn = { abort: new AbortController() };
    this.active = turn;
    const signal = AbortSignal.any([requestSignal, turn.abort.signal]);
    this.updates.budgetStop = undefined;
    try {
      try {
        await this.runner.runInput(input, { abortSignal: signal });
      } catch (error) {
        if (!signal.aborted) throw error;
      }
      await this.updates.flush();
      const decision = turn.stopDecision;
      if (
        decision?.status === 'cancelled' ||
        (signal.aborted && (turn.terminal === 'interrupted' || !turn.id))
      ) {
        return { stopReason: 'cancelled' };
      }
      if (
        decision &&
        turn.terminal &&
        (decision.status === 'stopped' ||
          decision.status === 'blocked' ||
          (turn.terminal === 'failed' &&
            (decision.reason.code === 'provider_output_limit' ||
              decision.reason.code === 'provider_content_filter')))
      ) {
        const { stopReason } = acpPausedOutcome(decision.reason.code);
        return { stopReason, _meta: { orion: acpStopDetails(decision) } };
      }
      if (turn.terminal === 'completed')
        return this.updates.budgetStop ?? { stopReason: 'end_turn' };
      throw new Error(turn.error ?? 'The Runtime did not commit a terminal result');
    } catch (error) {
      throw RequestError.internalError(
        turn.stopDecision ? acpStopDetails(turn.stopDecision) : undefined,
        diagnostic(error)
      );
    } finally {
      this.updates.clearReviews();
      this.active = undefined;
    }
  }

  cancel(): void {
    this.active?.abort.abort(new Error('ACP prompt cancelled'));
  }

  shutdown(): Promise<void> {
    this.closed = true;
    this.cancel();
    return this.runtime.shutdown().finally(this.releaseLease);
  }
}

/** Owns the product runtimes opened by a single ACP connection. */
export class AcpSessions {
  private readonly sessions = new Map<string, AcpSession>();
  private readonly opening = new Set<Promise<AcpSession>>();
  private readonly loading = new Set<string>();
  private closing = false;

  async open(
    params: NewSessionRequest,
    client: AgentContext,
    signal: AbortSignal,
    sessionId?: string,
    workspaceReviews = false,
    goalControls = false
  ): Promise<AcpSession> {
    if (this.closing || signal.aborted) throw RequestError.requestCancelled();
    if (params.additionalDirectories?.length || params.systemPrompt != null) {
      throw RequestError.invalidParams(
        undefined,
        'Additional roots and custom system prompts are unsupported'
      );
    }
    if (sessionId !== undefined) {
      if (this.loading.has(sessionId) || this.sessions.has(sessionId)) {
        throw RequestError.invalidRequest({ sessionId }, 'This session is already open or loading');
      }
      if (!SESSION_UUID.test(sessionId)) throw RequestError.sessionNotFound(sessionId);
      this.loading.add(sessionId);
    }
    const operation = this.create(
      params,
      client,
      signal,
      sessionId,
      workspaceReviews,
      goalControls
    );
    this.opening.add(operation);
    try {
      const session = await operation;
      this.sessions.set(session.id, session);
      return session;
    } finally {
      this.opening.delete(operation);
      if (sessionId !== undefined) this.loading.delete(sessionId);
    }
  }

  get(id: string): AcpSession {
    const session = this.sessions.get(id);
    if (!session || this.closing) throw RequestError.sessionNotFound(id);
    return session;
  }

  cancel(id: string): void {
    this.sessions.get(id)?.cancel();
  }

  async shutdown(): Promise<void> {
    this.closing = true;
    for (const session of this.sessions.values()) session.cancel();
    await Promise.allSettled(this.opening);
    const closed = await Promise.allSettled(
      Array.from(this.sessions.values(), session => session.shutdown())
    );
    this.sessions.clear();
    for (const result of closed) {
      if (result.status === 'rejected') throw result.reason;
    }
  }

  private async create(
    params: NewSessionRequest,
    client: AgentContext,
    signal: AbortSignal,
    sessionId: string | undefined,
    workspaceReviews: boolean,
    goalControls: boolean
  ): Promise<AcpSession> {
    let runtime: OrionCodeUiRuntime | undefined;
    let session: AcpSession | undefined;
    let releaseLease: (() => void) | undefined;
    try {
      const cwd = await workspaceDirectory(params.cwd);
      const saved = sessionId !== undefined ? loadSessionMeta(sessionId) : undefined;
      if (
        sessionId !== undefined &&
        (saved?.source !== 'acp' ||
          saved.cwd !== cwd ||
          saved.projectPath !== resolveProjectPath(cwd))
      ) {
        throw RequestError.sessionNotFound(sessionId);
      }
      if (signal.aborted || this.closing) throw RequestError.requestCancelled();
      if (saved) releaseLease = this.acquireLease(saved.id);
      runtime = await createProductUiRuntime({
        cwd,
        sessionSource: 'acp',
        sessionMcpServers: sessionMcpServers(params.mcpServers, cwd),
        shutdownReason: 'ACP disconnected',
        onActiveSessionRuntime: active => {
          session?.bindThread(active.thread);
          return active.thread.observeCommittedEvents(events => session?.observe(events));
        },
        ...(workspaceReviews
          ? {
              toolObserver: {
                running: (turnId, callId, name, command) =>
                  session?.toolRunning(turnId, callId, name, command),
                reviewWorkspaceWrite: (turnId, callId, review) =>
                  session?.reviewWorkspaceWrite(turnId, callId, review),
              },
            }
          : {}),
      });
      if (!runtime.isConfigured || !runtime.createAgentRunner) {
        throw RequestError.authRequired(
          undefined,
          `Run orion init to configure a model, or check the API key environment variable in ${CONFIG_FILE_NAME}`
        );
      }
      if (signal.aborted || this.closing) throw RequestError.requestCancelled();
      if (saved) runtime.setSession(saved);
      const id = runtime.ensureSession().id;
      releaseLease ??= this.acquireLease(id);
      session = new AcpSession(
        id,
        runtime,
        runtime.createAgentRunner,
        client,
        releaseLease,
        workspaceReviews,
        goalControls
      );
      if (saved) {
        await session.restore();
        if (signal.aborted || this.closing) throw RequestError.requestCancelled();
        resumeSession(id);
      }
      return session;
    } catch (error) {
      try {
        // A rejected load has not activated durable Session metadata.
        if (sessionId !== undefined) runtime?.setSession(null);
        await runtime?.shutdown();
      } finally {
        releaseLease?.();
      }
      if (error instanceof RequestError) throw error;
      if (error instanceof OrionRuntimeV1Error && error.code === 'ORION_RUNTIME_OWNER_CONFLICT') {
        throw RequestError.invalidRequest(
          { sessionId },
          'This session is active in another Orion process'
        );
      }
      if (
        error instanceof FirstPartyMcpAdapterError &&
        [
          'ORION_MCP_DUPLICATE_SERVER',
          'ORION_MCP_INVALID_ENDPOINT',
          'ORION_MCP_INVALID_HEADERS',
        ].includes(error.code)
      ) {
        throw RequestError.invalidParams(undefined, diagnostic(error));
      }
      throw RequestError.internalError(undefined, diagnostic(error));
    }
  }

  private acquireLease(id: string): () => void {
    try {
      return acquireFileLockSync(join(getConfigDir(), `.acp-session-${id}`), { waitMs: 0 });
    } catch (error) {
      if (error instanceof FileLockBusyError) {
        throw RequestError.invalidRequest(
          { sessionId: id },
          'This session is active in another ACP process'
        );
      }
      throw error;
    }
  }
}
