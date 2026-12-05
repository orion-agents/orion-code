import {
  AgentRuntimeController,
  type AgentRuntimeInput,
} from '../runtime/agent-runtime-controller';
import { format as formatConsoleMessage } from 'util';
import {
  resolveUiRendererCapabilities,
  type ModelPickerRequest,
  type OrionCodeUiRuntime,
  type SessionPickerRequest,
  type UiEventSink,
} from '../runtime/ui-events';
import { contextUsageStatusText, createStatusSnapshot } from '../runtime/ui-view-model';
import { TuiRunner } from './runner';
import { copyResponseToClipboard } from './response-clipboard';
import { TerminalViewport, TERMINAL_RESTORE } from './terminal-viewport';
import { FileToolDetailRepository } from '../runtime/tool-detail-repository';
import { spawn } from 'child_process';
import { layoutTuiStartupBanner, shouldRenderTuiMascot } from './terminal-image';
import { resolveTuiThemePreference } from './theme';

export interface TuiLaunchOptions {
  input?: NodeJS.ReadStream;
  output?: NodeJS.WriteStream;
  /** Inject terminal environment for protocol detection and deterministic tests. */
  env?: NodeJS.ProcessEnv;
}

export async function launchTuiUI(
  runtime: OrionCodeUiRuntime,
  options: TuiLaunchOptions = {}
): Promise<void> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const env = options.env ?? process.env;

  if (input.isTTY === false || output.isTTY === false) {
    throw new Error('TUI renderer requires a TTY input and output');
  }

  let runner!: TuiRunner;
  let controller!: AgentRuntimeController;
  let surface!: TerminalViewport;
  let stopping = false;
  let rendererFailed = false;
  let editorAbort: AbortController | undefined;
  let settled = false;
  let resolveLaunch: (() => void) | null = null;
  // Once guard: shared cleanup promise so concurrent stop calls share one execution.
  let cleanupPromise: Promise<void> | null = null;
  let restoreConsole: (() => void) | null = null;
  let unsubscribeRuntimeStore: (() => void) | null = null;

  const dimensions = () => readTtyDimensions(output);

  const finishLaunch = (): void => {
    if (settled) return;
    settled = true;
    resolveLaunch?.();
  };

  /**
   * Emergency terminal restore — independent of runner/controller/surface.
   * Used when cleanup cannot complete normally (renderer error, partial init).
   * Must not throw; all operations are best-effort with optional guards.
   */
  const emergencyRestore = (): void => {
    try {
      if (typeof input.setRawMode === 'function') {
        input.setRawMode(false);
      }
    } catch {
      /* best effort */
    }
    try {
      input.pause();
    } catch {
      /* best effort */
    }
    try {
      output.write(TERMINAL_RESTORE);
    } catch {
      /* best effort */
    }
  };

  /** Route process-level rejection feedback through the owned TUI surface. */
  const onUnhandledRejection = (reason: unknown): void => {
    if (stopping) return;
    const message = reason instanceof Error ? reason.message : String(reason);
    runner.dispatch({ type: 'setStatus', message: `Unhandled rejection: ${message}` });
  };

  /**
   * Once-guarded cleanup. Multiple concurrent calls (SIGINT, SIGTERM, runtime
   * shutdown, renderer error) all share the same promise. Only the first call
   * executes; subsequent calls await the same promise.
   */
  const cleanup = (): Promise<void> => {
    if (cleanupPromise) return cleanupPromise;

    cleanupPromise = (async () => {
      // Remove listeners first to prevent re-entrancy.
      try {
        input.off('data', handleData);
      } catch {
        /* ok */
      }
      try {
        output.off('resize', handleResize);
      } catch {
        /* ok */
      }
      try {
        process.off('SIGWINCH', handleResize);
      } catch {
        /* ok */
      }
      try {
        process.off('unhandledRejection', onUnhandledRejection);
      } catch {
        /* ok */
      }

      unsubscribeRuntimeStore?.();
      unsubscribeRuntimeStore = null;

      // Start cancellation promptly, but release the terminal even if an active tool is slow to stop.
      const turnStopped = controller?.stopActiveTurn().catch(() => undefined);
      const editorWasActive = Boolean(editorAbort);
      editorAbort?.abort();
      runner?.stop();

      try {
        const history =
          rendererFailed || editorWasActive
            ? undefined
            : runner?.completedHistoryRows(dimensions().width);
        await surface?.unmount(history);
      } catch {
        emergencyRestore();
      } finally {
        // While replay is draining, VINTR in canonical mode can flush the shell's output queue.
        try {
          input.setRawMode?.(false);
        } catch {
          /* best effort */
        }
        try {
          input.pause();
        } catch {
          /* best effort */
        }
      }

      restoreConsole?.();
      restoreConsole = null;

      await turnStopped;
      // Runtime shutdown follows terminal restoration and turn cancellation.
      try {
        await runtime.shutdown();
      } catch {
        /* best effort */
      }
      try {
        process.off('SIGINT', handleSigint);
      } catch {
        /* ok */
      }
      try {
        process.off('SIGTERM', handleSigterm);
      } catch {
        /* ok */
      }
      try {
        process.off('SIGHUP', handleSighup);
      } catch {
        /* ok */
      }
    })();

    return cleanupPromise;
  };

  /**
   * Initiate graceful stop. Once-guarded: only the first call proceeds.
   * Uses async/await so finishLaunch() runs in the same microtask chain
   * as cleanup completion.
   */
  const stop = async (): Promise<void> => {
    if (stopping) return;
    stopping = true;
    try {
      await cleanup();
    } catch {
      // Cleanup error must not mask the original error.
      // Emergency restore as fallback.
      emergencyRestore();
    }
    finishLaunch();
  };

  const failRenderer = (error: unknown): void => {
    if (stopping) return;
    stopping = true;
    rendererFailed = true;
    void cleanup()
      .catch(emergencyRestore)
      .finally(() => {
        try {
          const message = error instanceof Error ? error.message : String(error);
          process.stderr.write(`\nTUI renderer error: ${message}\n`);
        } catch {
          /* best effort */
        } finally {
          finishLaunch();
        }
      });
  };

  const consumeSessionPickerSelection = (inputValue: string): string | AgentRuntimeInput => {
    const overlay = runner.getState().overlay;
    if (overlay?.type !== 'sessions') return inputValue;

    runner.dispatch({ type: 'closeOverlay' });
    const request: SessionPickerRequest = overlay.request;
    const trimmed = inputValue.trim();
    if (!trimmed) {
      const selected = request.sessions[overlay.selectedIndex];
      if (!selected) {
        runner.events.append({ role: 'error', content: 'No session selected.' });
        return '';
      }
      return {
        type: 'select_session',
        sessionId: selected.id,
        allProjects: request.allProjects,
        source: 'picker',
      };
    }

    if (trimmed.startsWith('/')) return trimmed;

    const numeric = trimmed.match(/^#?(\d+)$/);
    if (numeric) {
      const index = Number(numeric[1]) - 1;
      const selected = request.sessions[index];
      if (!selected) {
        runner.events.append({ role: 'error', content: `No session at index ${numeric[1]}.` });
        return '';
      }
      return {
        type: 'select_session',
        sessionId: selected.id,
        allProjects: request.allProjects,
        source: 'picker',
      };
    }

    return {
      type: 'select_session',
      sessionId: trimmed,
      allProjects: request.allProjects,
      source: 'picker',
    };
  };

  const submit = (rawInput: string): boolean | void => {
    const selectedInput = consumeModelPickerSelection(consumeSessionPickerSelection(rawInput));
    const runtimeInput: AgentRuntimeInput =
      typeof selectedInput === 'string'
        ? { type: 'submit', text: selectedInput.trim(), source: 'composer' }
        : selectedInput;
    if (runtimeInput.type === 'submit' && !runtimeInput.text) return;

    const result = controller.handle(runtimeInput);
    if (result.type === 'exit_requested') {
      void stop();
    }
    if (
      result.type === 'followup_queue_full' ||
      result.type === 'followup_queue_rejected' ||
      result.type === 'command_rejected_busy' ||
      result.type === 'command_ignored'
    ) {
      return false;
    }
  };

  const consumeModelPickerSelection = (
    inputValue: string | AgentRuntimeInput
  ): string | AgentRuntimeInput => {
    if (typeof inputValue !== 'string') return inputValue;
    const overlay = runner.getState().overlay;
    if (overlay?.type !== 'model') return inputValue;

    runner.dispatch({ type: 'closeOverlay' });
    const request: ModelPickerRequest = overlay.request;
    const trimmed = inputValue.trim();
    if (!trimmed) {
      const selected = request.models[overlay.selectedIndex];
      if (!selected) {
        runner.events.append({ role: 'error', content: 'No model selected.' });
        return '';
      }
      return `/model ${selected.name}`;
    }

    if (trimmed.startsWith('/')) return trimmed;

    const numeric = trimmed.match(/^#?(\d+)$/);
    if (numeric) {
      const index = Number(numeric[1]) - 1;
      const selected = request.models[index];
      if (!selected) {
        runner.events.append({ role: 'error', content: `No model at index ${numeric[1]}.` });
        return '';
      }
      return `/model ${selected.name}`;
    }

    const normalized = trimmed.toLowerCase();
    const exact = request.models.find(
      m => m.name.toLowerCase() === normalized || (m.alias && m.alias.toLowerCase() === normalized)
    );
    if (exact) return `/model ${exact.name}`;

    runner.events.append({ role: 'error', content: `No model matches "${trimmed}".` });
    return '';
  };

  const handleCtrlC = (): void => {
    if (runner.getState().overlay) {
      runner.dispatch({ type: 'closeOverlay' });
      controller.handle({ type: 'clear_exit_intent' });
      return;
    }

    const result = controller.handle({ type: 'interrupt', source: 'keyboard' });
    if (result.type === 'exit_requested') {
      void stop();
      return;
    }
    // Visual feedback: show interrupt/exit-prompt warning in the status bar
    runner.dispatch({
      type: 'setStatus',
      message:
        result.type === 'interrupted'
          ? '⚠️ Interrupted — press Ctrl+C again to force exit'
          : '⚠️ Press Ctrl+C again to exit',
    });
  };

  const handleData = (chunk: Buffer): void => {
    if (!stopping) {
      runner.feedInput(chunk);
    }
  };

  const handleResize = (): void => {
    if (stopping) return;
    const size = dimensions();
    runner.resize(size.width, size.height);
  };

  const handleSigint = (): void => {
    if (!stopping && !editorAbort) handleCtrlC();
  };

  // SIGTERM/SIGHUP: direct cancel + cleanup (no "double Ctrl+C" product semantics).
  const handleSigterm = (): void => {
    void stop();
  };

  const handleSighup = (): void => {
    void stop();
  };

  try {
    // The same alternate-screen viewport serves chat and all history views.
    const { width, height } = dimensions();
    const startupSnapshot = runtime.store.getSnapshot();
    const suppressColor =
      Object.prototype.hasOwnProperty.call(env, 'NO_COLOR') || env.FORCE_COLOR === '0';
    const renderMascot = shouldRenderTuiMascot({
      suppressColor,
      mascot: runtime.config.ui?.mascot,
      theme: runtime.config.ui?.theme,
    });
    surface = new TerminalViewport({ output });
    // Queue mount before the first paint without delaying input listener setup.
    void surface.mount().catch(failRenderer);
    runner = new TuiRunner({
      output,
      width,
      height,
      cwd: runtime.cwd,
      onSubmit: submit,
      onQueueSubmit: text =>
        controller.handle({ type: 'queue_followup', text, source: 'composer' }).type ===
        'followup_queued',
      onCtrlC: handleCtrlC,
      onInterrupt: () => {
        const result = controller.handle({ type: 'interrupt', source: 'keyboard' });
        runner.dispatch({
          type: 'setStatus',
          message:
            result.type === 'interrupted' ? 'Interrupted current work.' : 'Nothing to interrupt.',
        });
      },
      onExit: stop,
      onQueueResume: () => {
        controller.handle({ type: 'manage_followup_queue', action: 'resume', source: 'command' });
      },
      onQueueClear: () => {
        controller.handle({ type: 'manage_followup_queue', action: 'clear', source: 'command' });
      },
      onPermissionDecision: (requestId, approved, scope) => {
        controller.handle({
          type: 'permission_decision',
          requestId,
          approved,
          scope,
          source: 'keyboard',
        });
      },
      initialAgentMode: {
        baseMode: startupSnapshot.agentMode,
        pendingBaseMode: null,
      },
      onCycleAgentMode: () => {
        controller.handle({ type: 'cycle_agent_mode', source: 'keyboard' });
      },
      surface,
      theme: resolveTuiThemePreference(runtime.config.ui?.theme ?? 'orion-pixel'),
      themeId: runtime.config.ui?.theme ?? 'orion-pixel',
      statusLine: runtime.config.ui?.statusLine,
      mascot: renderMascot,
      startupRows: terminalWidth =>
        layoutTuiStartupBanner({
          cwd: runtime.cwd,
          version: runtime.version,
          model: runtime.store.getSnapshot().currentModel || runtime.config.model,
          terminalWidth,
          suppressColor,
          mascot: runtime.config.ui?.mascot,
          theme: runtime.config.ui?.theme,
        }),
      keymap: runtime.config.ui?.keymap,
      motion: runtime.config.ui?.motion,
      onSurfaceError: failRenderer,
      detailRepository: new FileToolDetailRepository(),
      copyToClipboard: markdown =>
        copyResponseToClipboard(markdown, {
          env,
          writeTerminal: sequence => surface.writeClipboardControl(sequence),
        }),
      onOpenExternalEditor: async filePath => {
        if (stopping) return;
        editorAbort = new AbortController();
        input.off('data', handleData);
        try {
          await surface.suspend().catch(error => {
            failRenderer(error);
            throw error;
          });
          if (stopping) return;
          if (typeof input.setRawMode === 'function') input.setRawMode(false);
          input.pause();
          await launchExternalEditor(filePath, editorAbort.signal);
        } finally {
          editorAbort = undefined;
          if (!stopping) {
            try {
              await surface.restore();
              const { width, height } = dimensions();
              runner.resize(width, height);
              runner.redraw();
              if (typeof input.setRawMode === 'function') input.setRawMode(true);
              input.on('data', handleData);
              input.resume();
            } catch (error) {
              failRenderer(error);
              throw error;
            }
          }
        }
      },
    });
    if (stopping) {
      await cleanup();
      return;
    }

    restoreConsole = installTuiConsoleBridge(runner.events, () => stopping);
    const dispatchStatusSnapshot = (phase: 'ready' | 'running'): string => {
      const runtimeSnapshot = runtime.store.getSnapshot();
      const snapshot = createStatusSnapshot({
        renderer: 'tui',
        model: runtimeSnapshot.currentModel || runtime.config.model,
        sessionId: runtime.getSession()?.id,
        context: runtimeSnapshot.contextUsage ?? undefined,
        backgroundCompact: runtimeSnapshot.backgroundCompact,
        runningState: phase,
        tokens: tokensFromRuntime(runtime),
      });
      runner.dispatch({ type: 'setStatusSnapshot', snapshot, phase });
      return statusSnapshotString(runtime);
    };
    let lastSnapshot = runtime.store.getSnapshot();
    unsubscribeRuntimeStore = runtime.store.subscribe(snapshot => {
      if (
        stopping ||
        (snapshot.contextUsage === lastSnapshot.contextUsage &&
          snapshot.backgroundCompact === lastSnapshot.backgroundCompact)
      )
        return;
      lastSnapshot = snapshot;
      dispatchStatusSnapshot(snapshot.isProcessing ? 'running' : 'ready');
    });
    controller = new AgentRuntimeController({
      runtime,
      onRestoreTranscriptHistory: source => runner.setTranscriptHistorySource(source),
      events: runner.events,
      uiCapabilities: resolveUiRendererCapabilities(undefined, 'tui'),
      uiRenderer: 'tui',
      useRuntimeToolPermissions: true,
      // OrionSessionRunner projects the durable Thread user item. A second
      // controller-owned optimistic append would render every submission twice.
      echoSubmittedInput: false,
      runningStatus: () => dispatchStatusSnapshot('running'),
      readyStatus: () => dispatchStatusSnapshot('ready'),
    });
    runner.events.setStatus(statusSnapshotString(runtime));
    dispatchStatusSnapshot('ready');

    input.resume();
    if (typeof input.setRawMode === 'function') {
      input.setRawMode(true);
    }
    input.on('data', handleData);
    output.on('resize', handleResize);
    process.on('SIGWINCH', handleResize);
    process.on('SIGINT', handleSigint);
    process.on('SIGTERM', handleSigterm);
    process.on('SIGHUP', handleSighup);
    process.on('unhandledRejection', onUnhandledRejection);

    await new Promise<void>(resolve => {
      if (settled) resolve();
      else resolveLaunch = resolve;
    });
  } catch (error) {
    failRenderer(error);
    await cleanup().catch(emergencyRestore);
    throw error;
  }
}

export function parseExternalEditorCommand(commandLine: string): string[] {
  const args: string[] = [];
  let current = '';
  let quote: 'single' | 'double' | null = null;
  let escaped = false;
  let started = false;

  for (const character of commandLine.trim()) {
    if (escaped) {
      current += character;
      escaped = false;
      started = true;
      continue;
    }
    if (character === '\\' && quote !== 'single') {
      escaped = true;
      started = true;
      continue;
    }
    if (character === "'" && quote !== 'double') {
      quote = quote === 'single' ? null : 'single';
      started = true;
      continue;
    }
    if (character === '"' && quote !== 'single') {
      quote = quote === 'double' ? null : 'double';
      started = true;
      continue;
    }
    if (/\s/.test(character) && quote === null) {
      if (started) {
        args.push(current);
        current = '';
        started = false;
      }
      continue;
    }
    current += character;
    started = true;
  }

  if (escaped || quote !== null) {
    throw new Error('Invalid $VISUAL/$EDITOR command: unterminated quote or escape');
  }
  if (started) args.push(current);
  return args;
}

function launchExternalEditor(filePath: string, signal: AbortSignal): Promise<void> {
  const editorCommand = process.env.VISUAL || process.env.EDITOR || 'vi';
  const [editor, ...editorArgs] = parseExternalEditorCommand(editorCommand);
  if (!editor) {
    return Promise.reject(new Error('$VISUAL/$EDITOR does not name an executable'));
  }
  return new Promise((resolve, reject) => {
    const child = spawn(editor, [...editorArgs, filePath], { stdio: 'inherit', signal });
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(
        new Error(
          signal
            ? `${editor} exited from signal ${signal}`
            : `${editor} exited with code ${code ?? 'unknown'}`
        )
      );
    });
  });
}

function installTuiConsoleBridge(events: UiEventSink, isStopping: () => boolean): () => void {
  const originalLog = console.log;
  const originalInfo = console.info;
  const originalDebug = console.debug;
  const originalWarn = console.warn;
  const originalError = console.error;

  const publish = (role: 'system' | 'error', args: unknown[]): void => {
    if (isStopping()) return;
    const content = stripTerminalControlSequences(formatConsoleMessage(...args)).trimEnd();
    if (!content) return;
    const id = events.append({ role, content });
    events.finalize(id);
  };
  const log = (...args: unknown[]): void => publish('system', args);
  const info = (...args: unknown[]): void => publish('system', args);
  const debug = (...args: unknown[]): void => publish('system', args);
  const warn = (...args: unknown[]): void => publish('system', args);
  const error = (...args: unknown[]): void => publish('error', args);

  console.log = log;
  console.info = info;
  console.debug = debug;
  console.warn = warn;
  console.error = error;

  return () => {
    console.log = originalLog;
    console.info = originalInfo;
    console.debug = originalDebug;
    console.warn = originalWarn;
    console.error = originalError;
  };
}

function stripTerminalControlSequences(value: string): string {
  return value
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
}

function tokensFromRuntime(rt: OrionCodeUiRuntime): {
  input?: number;
  output?: number;
  contextPercent?: number;
} {
  const snapshot = rt.store.getSnapshot();
  const usage = snapshot.tokenUsage;
  return {
    input: usage?.promptTokens,
    output: usage?.completionTokens,
    contextPercent: snapshot.contextUsage?.percent,
  };
}

export function statusSnapshotString(rt: OrionCodeUiRuntime): string {
  const snapshot = rt.store.getSnapshot();
  const session = rt.getSession()?.id.slice(0, 8) ?? 'none';
  const tokens = snapshot.tokenUsage
    ? `${((snapshot.tokenUsage.promptTokens + snapshot.tokenUsage.completionTokens) / 1000).toFixed(1)}K`
    : '0.0K';
  const context = contextUsageStatusText(snapshot.contextUsage);
  return [
    `model=${snapshot.currentModel || rt.config.model}`,
    context,
    `session=${session}`,
    `tokens=${tokens}`,
  ]
    .filter(Boolean)
    .join('  ');
}

function readTtyDimensions(output: NodeJS.WriteStream): { width: number; height: number } {
  const getWindowSize = (
    output as NodeJS.WriteStream & {
      getWindowSize?: () => [number, number];
    }
  ).getWindowSize;

  if (typeof getWindowSize === 'function') {
    try {
      const [width, height] = getWindowSize.call(output);
      if (width > 0 && height > 0) {
        return { width, height };
      }
    } catch {
      // Fall back to cached columns/rows below.
    }
  }

  return {
    width: output.columns || 80,
    height: output.rows || 24,
  };
}
