import { AgentRuntimeController } from '../runtime/agent-runtime-controller';
import { emitToUiEventSink, type AgentRuntimeEventSink } from '../runtime/agent-runtime-protocol';
import { isRuntimeId } from '../runtime/protocol/runtime-protocol-v1';
import { resolveUiRendererCapabilities } from '../runtime/ui-events';
import type {
  EditPreviewRequest,
  ModelPickerRequest,
  OrionCodeUiRuntime,
  RuntimeToolFinishedEvent,
  RuntimeToolStartedEvent,
  SessionPickerRequest,
  ToolPermissionRequest,
  TranscriptAppendEntry,
  TranscriptEntry,
  UiEventSink,
} from '../runtime/ui-events';
import type { GoalRuntimeEvent } from '../runtime/goals/types';
import { formatGoalRuntimeEvent } from '../runtime/goals/presentation';
import type { ResearchLifecycleEvent } from '../runtime/subagents/research-renderer';
import {
  appendResearchEventHistory,
  formatResearchLifecycleEvent,
  projectResearchLifecycleEvent,
  type ResearchStatusProjection,
} from '../runtime/ui-view-model';
import { sanitizeTerminalText } from '../tui-core/style';
import { GlobalConfigDocumentValidationError, type UIRenderer } from '../services/global-config';
import { loadSessionMeta, resolveProjectPath } from '../services/session-storage';
import { PrintEventStreamV1, type PrintOutcome } from './event-stream';
import { preparePrintDelivery, PrintDeliveryError, type PrintDelivery } from './delivery';

export type PrintOutputFormat = 'text' | 'json' | 'jsonl';

export interface PrintModeOptions {
  outputFormat?: PrintOutputFormat;
  resumeSessionId?: string;
  eventStream?: PrintEventStreamV1;
  delivery?: PrintDelivery;
  outputSignal?: AbortSignal;
}

export interface PrintModeResult {
  content: string;
  entries: TranscriptEntry[];
  toolEvents: PrintRuntimeToolEvent[];
  statuses: string[];
  errors: string[];
  goalEvents: GoalRuntimeEvent[];
  researchEvents: ResearchLifecycleEvent[];
  budgetStops: import('../runtime/ui-events').LoopBudgetStopView[];
  effortEvents: import('../runtime/ui-events').RuntimeEffortEvent[];
  research: ResearchStatusProjection | null;
  sessionId: string | null;
  model: string;
}

export type PrintRuntimeToolEvent =
  | ({ type: 'started' } & RuntimeToolStartedEvent)
  | ({ type: 'finished' } & RuntimeToolFinishedEvent);

function stripTrailingNewlines(text: string): string {
  return text.replace(/\n+$/g, '');
}

function stderrLine(text: string): void {
  const safeText = sanitizeTerminalText(text);
  if (!safeText.trim()) return;
  process.stderr.write(`${stripTrailingNewlines(safeText)}\n`);
}

function flushStdout(text: string = ''): Promise<void> {
  return new Promise((resolve, reject) => {
    process.stdout.write(text, error => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}

function flushStderr(): Promise<void> {
  return new Promise((resolve, reject) => {
    process.stderr.write('', error => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}

export class PrintEventSink implements UiEventSink {
  private readonly entries = new Map<string, TranscriptEntry>();
  private readonly printedContent = new Map<string, string>();
  private readonly toolEvents: PrintRuntimeToolEvent[] = [];
  private readonly statuses: string[] = [];
  private readonly errors: string[] = [];
  private readonly goalEvents: GoalRuntimeEvent[] = [];
  private researchEvents: ResearchLifecycleEvent[] = [];
  private readonly effortEvents: import('../runtime/ui-events').RuntimeEffortEvent[] = [];
  private researchProjection: ResearchStatusProjection | null = null;
  private idCounter = 0;

  constructor(
    private readonly runtime: OrionCodeUiRuntime,
    private readonly outputFormat: PrintOutputFormat
  ) {}

  append(entry: TranscriptAppendEntry): string {
    const id = `print-${++this.idCounter}`;
    const fullEntry: TranscriptEntry = {
      id,
      ...entry,
    };
    this.entries.set(id, fullEntry);
    this.printEntry(fullEntry, false);
    return id;
  }

  update(id: string, patch: Partial<Omit<TranscriptEntry, 'id'>>): void {
    const existing = this.entries.get(id);
    if (!existing) return;
    const next = { ...existing, ...patch };
    this.entries.set(id, next);
    this.printEntry(next, false);
  }

  finalize(id: string, patch?: Partial<Omit<TranscriptEntry, 'id'>>): void {
    const existing = this.entries.get(id);
    if (!existing) return;
    const next = patch ? { ...existing, ...patch } : existing;
    this.entries.set(id, next);
    this.printEntry(next, true);
  }

  remove(id: string): void {
    this.entries.delete(id);
    this.printedContent.delete(id);
  }

  replaceTranscript(entries: TranscriptEntry[]): void {
    this.entries.clear();
    this.printedContent.clear();
    for (const entry of entries) {
      this.entries.set(entry.id, entry);
    }
  }

  clearTranscript(): void {
    this.entries.clear();
    this.printedContent.clear();
  }

  setStatus(message: string): void {
    if (!message.trim()) return;
    this.statuses.push(message);
    if (message.startsWith('Goal continuation deferred but persistence failed:')) {
      this.errors.push(message);
    }
    if (this.outputFormat === 'text') {
      stderrLine(message);
    }
  }

  showSessionPicker(request: SessionPickerRequest): void {
    const message = `Session picker is not interactive in print mode. Use /resume <session-id> or /resume --last. (${request.sessions.length} sessions available)`;
    this.errors.push(message);
    if (this.outputFormat === 'text') {
      stderrLine(message);
    }
  }

  showModelPicker(request: ModelPickerRequest): void {
    const message = `Model picker is not interactive in print mode. Use /model <name|alias> to switch. (${request.models.length} models available)`;
    this.errors.push(message);
    if (this.outputFormat === 'text') {
      stderrLine(message);
    }
  }

  showEditPreview(_request: EditPreviewRequest): void {
    const message = 'Edit preview rendering is not available in print mode.';
    this.errors.push(message);
    if (this.outputFormat === 'text') {
      stderrLine(message);
    }
  }

  showPermissionRequest(request: ToolPermissionRequest): void {
    const message = `Tool ${request.name} requires confirmation, but print mode is non-interactive.${request.reason ? ` ${request.reason}` : ''}`;
    this.errors.push(message);
    if (this.outputFormat === 'text') {
      stderrLine(message);
    }
  }

  toolStarted(event: RuntimeToolStartedEvent): void {
    this.toolEvents.push({ type: 'started', ...event });
  }

  toolFinished(event: RuntimeToolFinishedEvent): void {
    this.toolEvents.push({ type: 'finished', ...event });
  }

  goalEvent(event: GoalRuntimeEvent): void {
    this.goalEvents.push(event);
    if (this.outputFormat === 'text') {
      stderrLine(formatGoalRuntimeEvent(event));
    }
  }

  researchEvent(event: ResearchLifecycleEvent): void {
    this.researchEvents = appendResearchEventHistory(this.researchEvents, event);
    this.researchProjection = projectResearchLifecycleEvent(this.researchProjection, event);
    if (this.outputFormat === 'text') {
      stderrLine(formatResearchLifecycleEvent(event, 'print'));
    }
  }

  effortEvent(event: import('../runtime/ui-events').RuntimeEffortEvent): void {
    this.effortEvents.push(event);
    if (this.outputFormat === 'text') {
      const effective =
        'effective' in event ? (event.effective ?? 'provider-default') : 'unavailable';
      stderrLine(`effort:${event.type} requested=${event.requested} effective=${effective}`);
    }
  }

  setProcessing(_processing: boolean): void {
    // Non-interactive print mode has no live processing indicator.
  }

  result(): PrintModeResult {
    const entries = Array.from(this.entries.values());
    const content = entries
      .filter(
        entry =>
          (entry.role === 'assistant' && entry.title !== 'reasoning') ||
          entry.role === 'system' ||
          entry.role === 'command'
      )
      .map(entry => entry.content)
      .filter(Boolean)
      .join('\n')
      .trimEnd();

    return {
      content,
      entries,
      toolEvents: [...this.toolEvents],
      statuses: [...this.statuses],
      errors: [
        ...new Set([
          ...this.errors,
          ...entries
            .filter(entry => entry.role === 'error' && entry.content)
            .map(entry => entry.content),
        ]),
      ],
      goalEvents: [...this.goalEvents],
      researchEvents: [...this.researchEvents],
      budgetStops: entries.flatMap(entry => (entry.budgetStop ? [entry.budgetStop] : [])),
      effortEvents: [...this.effortEvents],
      research: this.researchProjection
        ? {
            ...this.researchProjection,
            sources: [...this.researchProjection.sources],
            conflictClaimIds: [...this.researchProjection.conflictClaimIds],
          }
        : null,
      sessionId: this.runtime.getSession()?.id ?? null,
      model: this.runtime.store.getSnapshot().currentModel || this.runtime.config.model,
    };
  }

  hasErrors(): boolean {
    return (
      Array.from(this.entries.values()).some(entry => entry.role === 'error') ||
      this.errors.length > 0
    );
  }

  private printEntry(entry: TranscriptEntry, finalized: boolean): void {
    if (
      this.outputFormat !== 'text' ||
      !entry.content ||
      (entry.role === 'tool' && entry.toolActivity?.callId)
    ) {
      return;
    }

    // Reasoning lifecycle Items stay available in structured JSON entries but
    // are not user-facing answer content. Keeping them off stdout preserves the
    // print-mode contract for shell pipelines and avoids mixing lifecycle text
    // with the final assistant response.
    if (entry.role === 'assistant' && entry.title === 'reasoning') return;

    if (entry.role === 'assistant') {
      this.printAssistantDelta(entry, finalized);
      return;
    }

    const previous = this.printedContent.get(entry.id);
    if (previous === entry.content && !finalized) return;
    this.printedContent.set(entry.id, entry.content);

    if (entry.role === 'error') {
      stderrLine(entry.content);
      return;
    }

    if (entry.role === 'tool' || entry.role === 'status') {
      stderrLine(entry.content);
      return;
    }

    process.stdout.write(`${stripTrailingNewlines(entry.content)}\n`);
  }

  private printAssistantDelta(entry: TranscriptEntry, finalized: boolean): void {
    const previous = this.printedContent.get(entry.id) ?? '';
    const next = entry.content;
    if (next === previous && !finalized) return;

    if (next.startsWith(previous)) {
      const delta = next.slice(previous.length);
      if (delta) process.stdout.write(delta);
    } else {
      process.stdout.write(next);
    }
    this.printedContent.set(entry.id, next);

    if (finalized && next && !next.endsWith('\n')) {
      process.stdout.write('\n');
    }
  }
}

async function resolvePrintPrompt(promptArgs: readonly string[]): Promise<string> {
  const prompt = promptArgs.join(' ').trim();
  const stdin = process.stdin;
  if (stdin.isTTY && prompt !== '-') return prompt;

  stdin.setEncoding('utf8');
  let input = '';
  for await (const chunk of stdin) {
    input += String(chunk);
  }
  if (!prompt || prompt === '-') return input.trim();
  if (!input.trim()) return prompt;

  const newline = input.endsWith('\n') ? '' : '\n';
  return `${prompt}\n\n<stdin>\n${input}${newline}</stdin>`;
}

export async function launchPrintMode(
  runtime: OrionCodeUiRuntime,
  input: string,
  options: PrintModeOptions = {}
): Promise<number> {
  const outputFormat = options.outputFormat ?? 'text';

  const events = new PrintEventSink(runtime, outputFormat);
  let restoring = false;
  const eventSink: AgentRuntimeEventSink = {
    emit: event => {
      if (event.type !== 'permission_requested') {
        if (event.type === 'transcript_append' && event.entry.role !== 'error') {
          if (restoring) return undefined;
          if (event.entry.role === 'system') options.eventStream?.output(event.entry.content);
        }
        return emitToUiEventSink(events, event);
      }

      events.showPermissionRequest(event.request);
      options.eventStream?.approval(event.request);
      controller.handle({
        type: 'permission_decision',
        requestId: event.request.id,
        approved: false,
        source: 'programmatic',
      });
      if (options.eventStream) controller.handle({ type: 'interrupt', source: 'programmatic' });
      return undefined;
    },
  };
  const controller = new AgentRuntimeController({
    runtime,
    eventSink,
    echoSubmittedInput: false,
    useRuntimeToolPermissions: true,
    uiCapabilities: resolveUiRendererCapabilities(undefined, 'print'),
    uiRenderer: 'print',
  });

  let requestedExitCode: number | undefined;
  let lifecycleError: unknown;
  let hasLifecycleError = false;
  let failureReason: string | undefined;
  let cancelledBy: NodeJS.Signals | undefined;
  const interruptTurn = () => controller.handle({ type: 'interrupt', source: 'programmatic' });
  const interrupt = (signal: NodeJS.Signals) => {
    if (cancelledBy) return;
    cancelledBy = signal;
    interruptTurn();
  };
  const { outputSignal } = options;
  outputSignal?.addEventListener('abort', interruptTurn, { once: true });
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  try {
    if (options.resumeSessionId && !outputSignal?.aborted) {
      restoring = true;
      controller.handle({
        type: 'select_session',
        sessionId: options.resumeSessionId,
        source: 'programmatic',
      });
      await controller.waitForIdle();
      restoring = false;
      if (events.hasErrors() || runtime.getSession()?.id !== options.resumeSessionId) {
        failureReason = 'resume_failed';
      }
    }
    if (!failureReason && !cancelledBy && !outputSignal?.aborted) {
      const result = controller.handle({ type: 'submit', text: input, source: 'programmatic' });
      if (result.type === 'exit_requested' || result.type === 'empty') {
        requestedExitCode = result.type === 'empty' ? 1 : 0;
      } else {
        await controller.waitForIdle();
      }
    }
  } catch (error) {
    lifecycleError = error;
    hasLifecycleError = true;
  }

  // A completed turn may already have queued a Goal continuation for the next
  // tick. Stop the shared controller before shutting down runtime services so
  // non-interactive mode can never issue a ghost provider call. Capture errors
  // until after output is drained because the CLI exits immediately on reject.
  try {
    await controller.stopActiveTurn();
  } catch (error) {
    lifecycleError = error;
    hasLifecycleError = true;
  }
  try {
    await runtime.shutdown();
  } catch (error) {
    // Preserve shutdown as the primary lifecycle failure, matching the former
    // nested-finally behavior when stopping and shutdown both failed.
    lifecycleError = error;
    hasLifecycleError = true;
  } finally {
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', interrupt);
    outputSignal?.removeEventListener('abort', interruptTurn);
  }

  if (outputSignal?.aborted) return 1;

  let deliveryError: PrintDeliveryError | undefined;
  const completed: PrintOutcome = {
    status: 'completed',
    reasonCode: 'completed',
    resumable: false,
  };
  const observedOutcome = options.eventStream?.resolveOutcome(completed);
  if (
    options.delivery &&
    !cancelledBy &&
    !hasLifecycleError &&
    !failureReason &&
    requestedExitCode !== 1 &&
    !events.hasErrors() &&
    observedOutcome?.status === 'completed'
  ) {
    try {
      options.delivery.deliver(options.eventStream?.finalReply());
    } catch (error) {
      if (!(error instanceof PrintDeliveryError)) throw error;
      deliveryError = error;
      events.append({ role: 'error', content: error.message });
      if (outputFormat !== 'text') stderrLine(error.message);
    }
  }

  let outputError: unknown;
  let hasOutputError = false;
  try {
    if (outputFormat === 'json') {
      await flushStdout(`${JSON.stringify(events.result(), null, 2)}\n`);
    } else if (outputFormat === 'text') {
      // `src/cli.ts` exits immediately after this promise resolves. Queueing an
      // empty write behind the streamed text guarantees every prior write has
      // reached the underlying descriptor before that explicit process exit.
      await flushStdout();
    }
  } catch (error) {
    outputError = error;
    hasOutputError = true;
  }
  // Status, Goal lifecycle and error diagnostics are written to stderr. The
  // CLI calls process.exit immediately after this function resolves, so queue
  // a callback behind those writes as well to prevent redirected diagnostics
  // from being truncated.
  try {
    await flushStderr();
  } catch (error) {
    if (!hasOutputError) {
      outputError = error;
      hasOutputError = true;
    }
  }

  if (hasLifecycleError && !options.eventStream) throw lifecycleError;
  if (hasOutputError) throw outputError;
  if (options.eventStream) {
    let fallback = completed;
    if (cancelledBy) {
      fallback = { status: 'cancelled', reasonCode: 'cancelled', resumable: true };
    } else if (deliveryError) {
      fallback = {
        status: 'failed',
        reasonCode: deliveryError.reasonCode,
        reasonMessage: sanitizeTerminalText(deliveryError.message),
        resumable: false,
      };
    } else if (
      hasLifecycleError ||
      failureReason ||
      events.hasErrors() ||
      requestedExitCode === 1
    ) {
      fallback = {
        status: 'failed',
        reasonCode: failureReason ?? 'runtime_failure',
        resumable: false,
      };
    }
    return options.eventStream.finish(
      fallback,
      cancelledBy !== undefined ||
        hasLifecycleError ||
        !!failureReason ||
        !!deliveryError ||
        (options.delivery !== undefined &&
          observedOutcome?.status === 'completed' &&
          (events.hasErrors() || requestedExitCode === 1))
    );
  }
  if (cancelledBy) return cancelledBy === 'SIGTERM' ? 143 : 130;
  if (failureReason || events.hasErrors()) return 1;
  return requestedExitCode ?? 0;
}

interface PrintCommandOptions {
  uiRenderer: UIRenderer;
  outputFormat: PrintOutputFormat;
  strictExit: boolean;
  resumeSessionId?: string;
  outputSchemaPath?: string;
  lastMessagePath?: string;
  outputOptionError?: string;
}

/** Own stream errors through Runtime shutdown and the final output write. */
export async function runPrintCommand(
  promptArgs: readonly string[],
  options: PrintCommandOptions
): Promise<number> {
  const output = new AbortController();
  const failOutput = (error: Error) => output.abort(error);
  const { stdout, stderr } = process;
  stdout.on('error', failOutput);
  stderr.on('error', failOutput);
  try {
    const exitCode = await executePrintCommand(promptArgs, options, output.signal).catch(error => {
      if (!output.signal.aborted) throw error;
      return 1;
    });
    if (!output.signal.aborted) return exitCode;

    if (!stderr.destroyed) {
      stderrLine('Orion could not deliver Print output.');
      await flushStderr().catch(failOutput);
    }
    return 1;
  } finally {
    stdout.removeListener('error', failOutput);
    stderr.removeListener('error', failOutput);
  }
}

/** Keep the JSONL transport separate from incidental product stdout and restore it on exit. */
async function executePrintCommand(
  promptArgs: readonly string[],
  options: PrintCommandOptions,
  outputSignal: AbortSignal
): Promise<number> {
  const jsonl = options.outputFormat === 'jsonl';
  const stdout = process.stdout;
  const originalWrite = stdout.write;
  const write = originalWrite.bind(stdout);
  const deliveryRequested =
    options.outputSchemaPath !== undefined ||
    options.lastMessagePath !== undefined ||
    options.outputOptionError !== undefined;
  const stream =
    jsonl || options.strictExit || deliveryRequested
      ? new PrintEventStreamV1(jsonl ? line => write(line) : undefined, deliveryRequested)
      : undefined;
  const fail = (reasonCode: string, message?: string) => {
    if (message) stderrLine(message);
    return (
      stream?.finish(
        {
          status: 'failed',
          reasonCode,
          ...(message ? { reasonMessage: sanitizeTerminalText(message) } : {}),
          resumable: false,
        },
        true
      ) ?? 1
    );
  };

  if (jsonl) stdout.write = process.stderr.write.bind(process.stderr);
  try {
    if (options.outputOptionError) {
      return fail('invalid_output_option', options.outputOptionError);
    }
    const prompt = await resolvePrintPrompt(promptArgs);
    if (!prompt) {
      stderrLine('Print mode requires a prompt argument or piped stdin.');
      return fail('prompt_required');
    }
    if (options.resumeSessionId !== undefined && !isRuntimeId(options.resumeSessionId)) {
      stderrLine('Use a saved session UUID with --resume.');
      return fail('invalid_session_id');
    }

    const delivery = await preparePrintDelivery(options);
    const cwd = process.cwd();
    const savedSession = options.resumeSessionId ? loadSessionMeta(options.resumeSessionId) : null;
    if (
      options.resumeSessionId &&
      (!savedSession ||
        savedSession.archivedAt ||
        savedSession.projectPath !== resolveProjectPath(cwd))
    ) {
      return fail('resume_failed', 'Session not found in the current project.');
    }
    const { createProductUiRuntime } = await import('../runtime/product-bootstrap');
    const runtime = await createProductUiRuntime({
      cwd,
      uiRenderer: options.uiRenderer,
      initialSessionModel: savedSession?.model,
      shutdownReason: 'Orion CLI shutdown',
      outputSchema: delivery?.schema,
      ...(stream && {
        onActiveSessionRuntime: (active, sessionId) =>
          stream.attach(active.thread, sessionId, sessionId === options.resumeSessionId),
      }),
    });
    if (savedSession && !runtime.isConfigured) {
      await runtime.shutdown();
      return fail(
        'resume_failed',
        'Configure the saved session model and its Provider credential.'
      );
    }
    return await launchPrintMode(runtime, prompt, {
      outputFormat: options.outputFormat,
      resumeSessionId: options.resumeSessionId,
      eventStream: stream,
      delivery,
      outputSignal,
    });
  } catch (error) {
    if (outputSignal.aborted) return 1;
    if (error instanceof PrintDeliveryError) return fail(error.reasonCode, error.message);
    if (!jsonl) throw error;
    if (error instanceof GlobalConfigDocumentValidationError) {
      stderrLine(error.message);
      return fail('invalid_configuration');
    }
    stderrLine('Orion print failed to start or shut down.');
    return fail('runtime_failure');
  } finally {
    if (jsonl) {
      stdout.write = originalWrite;
      if (!outputSignal.aborted) await Promise.all([flushStdout(), flushStderr()]);
    }
  }
}
