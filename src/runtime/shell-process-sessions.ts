import type { ChildProcessWithoutNullStreams } from 'child_process';
import { randomUUID } from 'crypto';
import { resolve } from 'path';
import type { ToolResult } from '../framework/tool';
import { signalCommandProcess, spawnCommandProcess } from '../utils/command-process';

export const DEFAULT_PROCESS_YIELD_MS = 500;
export const MAX_PROCESS_YIELD_MS = 5_000;
export const MAX_PROCESS_INPUT_BYTES = 65_536;

const MAX_PROCESS_SESSIONS = 8;
const KILL_GRACE_MS = 500;
const PROCESS_OUTPUT_OMISSION = '\n...[process output truncated]...\n';

type StoppedBy = 'cancelled' | 'timed_out' | 'aborted';
type ProcessAction = 'poll' | 'write' | 'cancel';
type ProcessBackend = 'none' | 'seatbelt' | 'bubblewrap';

interface ProcessLaunch {
  file: string;
  args: string[];
  cwd: string;
  projectRoot: string;
  backend: ProcessBackend;
  timeoutMs: number;
  maxOutputBytes: number;
  yieldMs: number;
  signal?: AbortSignal;
}

interface ProcessRequest {
  processId: string;
  projectRoot: string;
  action: ProcessAction;
  input?: string;
  yieldMs: number;
  signal?: AbortSignal;
}

interface ProcessExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  error?: string;
}

/** Retained commands belong to one running Thread/Turn and are never restored from storage. */
export class TurnShellProcesses {
  private readonly sessions = new Map<string, ShellProcess>();
  private closing?: Promise<void>;
  private readonly abort = () => void this.close();

  constructor(private readonly turnSignal?: AbortSignal) {
    turnSignal?.addEventListener('abort', this.abort, { once: true });
  }

  async start(options: ProcessLaunch): Promise<ToolResult> {
    if (this.closing || this.turnSignal?.aborted || options.signal?.aborted) {
      return failure('Process start was interrupted.');
    }
    if (this.sessions.size >= MAX_PROCESS_SESSIONS) {
      return failure(
        `This turn has ${MAX_PROCESS_SESSIONS} process handles. Poll or cancel one first.`
      );
    }
    let session: ShellProcess;
    try {
      session = new ShellProcess(options);
    } catch (error) {
      return failure(error instanceof Error ? error.message : String(error));
    }
    this.sessions.set(session.id, session);
    await session.started;
    await session.wait(options.yieldMs, options.signal);
    if (options.signal?.aborted || this.turnSignal?.aborted || this.closing) {
      await session.stop('aborted');
      this.sessions.delete(session.id);
      return failure('Process start was interrupted.');
    }
    return this.read(session);
  }

  backendFor(processId: string, projectRoot: string): ProcessBackend | undefined {
    return this.get(processId, projectRoot)?.options.backend;
  }

  async operate(request: ProcessRequest): Promise<ToolResult> {
    const session = this.get(request.processId, request.projectRoot);
    if (!session) return failure('Unknown or expired processId for this turn and workspace.');
    if (request.signal?.aborted) return failure('Process operation was interrupted.');
    if (session.busy) return failure('Another operation is in progress for this processId.');
    session.busy = true;
    try {
      if (request.action === 'cancel') {
        await session.stop('cancelled');
        return this.read(session);
      }
      if (request.action === 'write') {
        const problem = session.write(request.input ?? '');
        if (problem) return failure(problem);
      }
      await session.wait(request.yieldMs, request.signal, request.action === 'write');
      if (request.signal?.aborted || this.closing) {
        return failure('Process operation was interrupted.');
      }
      return this.read(session, request.action === 'write');
    } finally {
      session.busy = false;
    }
  }

  close(): Promise<void> {
    if (!this.closing) {
      this.turnSignal?.removeEventListener('abort', this.abort);
      this.closing = Promise.all(
        [...this.sessions.values()].map(session => session.stop('aborted'))
      ).then(() => this.sessions.clear());
    }
    return this.closing;
  }

  private get(processId: string, projectRoot: string): ShellProcess | undefined {
    if (this.closing || this.turnSignal?.aborted) return undefined;
    const session = this.sessions.get(processId);
    return session?.options.projectRoot === resolve(projectRoot) ? session : undefined;
  }

  private read(session: ShellProcess, wroteInput = false): ToolResult {
    const result = session.read(wroteInput);
    if (session.terminal) this.sessions.delete(session.id);
    return result;
  }
}

class ShellProcess {
  readonly id = randomUUID();
  readonly started: Promise<void>;
  busy = false;
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly closed: Promise<void>;
  private readonly timeout: NodeJS.Timeout;
  private exit?: ProcessExit;
  private stoppedBy?: StoppedBy;
  private termination?: Promise<void>;
  private inputError?: string;
  private inputPending = false;
  private output: ProcessOutputBuffer;
  private notify?: () => void;

  constructor(readonly options: ProcessLaunch) {
    this.output = new ProcessOutputBuffer(options.maxOutputBytes);
    this.child = spawnCommandProcess(options.file, options.args, options.cwd);
    const { child } = this;
    this.started = new Promise(done => {
      child.once('spawn', done);
      child.once('close', done);
    });
    this.closed = new Promise(done => {
      let spawnError: string | undefined;
      child.on('error', error => {
        if (!child.pid) spawnError = error.message;
      });
      child.once('close', (code, signal) => {
        clearTimeout(this.timeout);
        if (!this.termination && process.platform !== 'win32') {
          // A shell can exit with a background process whose pipes were redirected.
          signalCommandProcess(child, 'SIGKILL');
        }
        this.exit = { code: spawnError ? null : code, signal, error: spawnError };
        this.notify?.();
        done();
      });
    });
    // Stdin can emit EPIPE after write() has accepted the input, including
    // when exit and write race. Keep the error on this handle.
    child.stdin.on('error', error => {
      this.inputError = error.message;
      this.notify?.();
    });
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => this.append('stdout', chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => this.append('stderr', chunk));
    this.timeout = setTimeout(() => void this.stop('timed_out'), options.timeoutMs);
    this.timeout.unref();
  }

  get terminal(): boolean {
    return this.exit !== undefined;
  }

  write(input: string): string | undefined {
    const { child } = this;
    if (this.exit || child.exitCode !== null || child.signalCode !== null || this.stoppedBy) {
      return 'The process has stopped accepting input. Poll to read its final output.';
    }
    if (this.inputError || !child.stdin.writable) {
      return `Process stdin is unavailable${this.inputError ? `: ${this.inputError}` : '.'}`;
    }
    if (this.inputPending) return 'A previous stdin write is still pending.';
    this.inputPending = true;
    child.stdin.write(input, error => {
      this.inputPending = false;
      if (error) {
        this.inputError = error.message;
        this.notify?.();
      }
    });
    return undefined;
  }

  wait(yieldMs: number, signal?: AbortSignal, wroteInput = false): Promise<void> | void {
    if (
      this.exit ||
      this.output.hasData ||
      (wroteInput && this.inputError) ||
      !yieldMs ||
      signal?.aborted
    )
      return;
    return new Promise(resolve => {
      const finish = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', finish);
        this.notify = undefined;
        resolve();
      };
      const timer = setTimeout(finish, yieldMs);
      signal?.addEventListener('abort', finish, { once: true });
      this.notify = finish;
    });
  }

  async stop(reason: StoppedBy): Promise<void> {
    if (!this.exit && !this.termination) {
      this.stoppedBy = reason;
      this.termination = this.terminate();
    }
    await this.termination;
  }

  read(wroteInput: boolean): ToolResult {
    const { exit, stoppedBy, output } = this;
    const status = exit ? (stoppedBy ?? (exit.error ? 'failed' : 'exited')) : 'running';
    const inputError = wroteInput ? this.inputError : undefined;
    const error =
      inputError ??
      (status === 'timed_out'
        ? `Process timed out after ${this.options.timeoutMs}ms.`
        : status === 'aborted'
          ? 'Process was interrupted.'
          : (exit?.error ??
            (status === 'exited' && exit?.code !== 0
              ? exit?.signal
                ? `Process terminated by signal ${exit.signal}.`
                : `Process exited with code ${exit?.code}.`
              : undefined)));
    const result: ToolResult = {
      success: !error,
      output: output.render(),
      ...(error ? { error } : {}),
      metadata: {
        processId: this.id,
        processStatus: status,
        outputTruncated: output.truncated,
        ...(typeof exit?.code === 'number' ? { exitCode: exit.code } : {}),
        ...(exit?.signal ? { signal: exit.signal } : {}),
        ...(wroteInput && !inputError ? { inputQueued: true } : {}),
        ...(this.inputError ? { stdinError: this.inputError } : {}),
      },
    };
    this.output = new ProcessOutputBuffer(this.options.maxOutputBytes);
    return result;
  }

  private append(stream: 'stdout' | 'stderr', chunk: string): void {
    this.output.append(stream, chunk);
    this.notify?.();
  }

  private async terminate(): Promise<void> {
    const { child } = this;
    const signalled = signalCommandProcess(child, 'SIGTERM');
    const escalation = signalled
      ? setTimeout(() => {
          signalCommandProcess(child, 'SIGKILL');
          // A descendant that deliberately changes process groups can still hold a pipe open.
          child.stdin.destroy();
          child.stdout.destroy();
          child.stderr.destroy();
        }, KILL_GRACE_MS)
      : undefined;
    // Keep a guard for descendants with redirected pipes, which can outlive the shell.
    await this.closed;
    if (escalation) {
      clearTimeout(escalation);
      if (process.platform !== 'win32') signalCommandProcess(child, 'SIGKILL');
    }
  }
}

/** Collect exact text until overflow, then keep a fixed prefix and a rolling suffix. */
class ProcessOutputBuffer {
  private head = '';
  private headBytes = 0;
  private tail?: Buffer;
  private tailOffset = 0;
  private stream?: 'stdout' | 'stderr';
  private readonly omission: string;

  constructor(private readonly maxBytes: number) {
    this.omission = maxBytes > PROCESS_OUTPUT_OMISSION.length ? PROCESS_OUTPUT_OMISSION : '';
  }

  get hasData(): boolean {
    return this.headBytes > 0 || this.truncated;
  }

  get truncated(): boolean {
    return this.tail !== undefined;
  }

  append(stream: 'stdout' | 'stderr', chunk: string): void {
    const section =
      this.stream === stream || (!this.stream && stream === 'stdout')
        ? chunk
        : `${this.stream ? '\n' : ''}[${stream}]\n${chunk}`;
    this.stream = stream;
    let bytes = Buffer.from(section, 'utf8');

    if (!this.tail) {
      if (this.headBytes + bytes.length <= this.maxBytes) {
        this.head += section;
        this.headBytes += bytes.length;
        return;
      }

      bytes = Buffer.concat([Buffer.from(this.head, 'utf8'), bytes]);
      const contentBudget = this.maxBytes - this.omission.length;
      const headBudget = Math.floor(contentBudget / 2);
      let headEnd = headBudget;
      while (headEnd > 0 && (bytes[headEnd] & 0xc0) === 0x80) headEnd--;
      this.head = bytes.toString('utf8', 0, headEnd);
      this.headBytes = headEnd;
      this.tail = Buffer.alloc(contentBudget - headBudget);
    }

    const tail = this.tail;
    if (!tail.length) return;
    const retained = bytes.subarray(Math.max(0, bytes.length - tail.length));
    const beforeWrap = Math.min(retained.length, tail.length - this.tailOffset);
    retained.copy(tail, this.tailOffset, 0, beforeWrap);
    if (beforeWrap < retained.length) retained.copy(tail, 0, beforeWrap);
    this.tailOffset = (this.tailOffset + retained.length) % tail.length;
  }

  render(): string {
    if (!this.tail) return this.head;
    const tail = this.tailOffset
      ? Buffer.concat([this.tail.subarray(this.tailOffset), this.tail.subarray(0, this.tailOffset)])
      : this.tail;
    let start = 0;
    while (start < tail.length && (tail[start] & 0xc0) === 0x80) start++;
    return this.head + this.omission + tail.toString('utf8', start);
  }
}

function failure(error: string): ToolResult {
  return { success: false, output: '', error };
}
