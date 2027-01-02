import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { TurnShellProcesses } from '../src/runtime/shell-process-sessions';
import { coreTool as execCommand } from '../src/tools/core/exec-command';
import { signalCommandProcess, spawnCommandProcess } from '../src/utils/command-process';

jest.mock('../src/utils/command-process', () => ({
  ...jest.requireActual('../src/utils/command-process'),
  spawnCommandProcess: jest.fn(),
  signalCommandProcess: jest.fn(),
}));

const signalChild = jest.mocked(signalCommandProcess);
const spawnChild = jest.mocked(spawnCommandProcess);
const posixTest = process.platform === 'win32' ? test.skip : test;

posixTest.each(['close', 'timer'])('escalates once when %s runs first', async first => {
  jest.useFakeTimers();
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  });
  spawnChild.mockReturnValue(child as unknown as ReturnType<typeof spawnCommandProcess>);
  signalChild.mockReturnValue(true);

  try {
    const result = execCommand.execute(
      { command: 'pwd', timeout: 25 },
      { cwd: process.cwd(), config: { name: 'orion', mode: 'build' } }
    );
    jest.advanceTimersByTime(25);
    if (first === 'timer') jest.advanceTimersByTime(500);
    child.emit('close', null, 'SIGTERM');
    await expect(result).resolves.toMatchObject({
      success: false,
      error: 'Command timed out after 25ms',
    });
    jest.advanceTimersByTime(500);
    expect(signalChild.mock.calls.map(([, signal]) => signal)).toEqual(['SIGTERM', 'SIGKILL']);
  } finally {
    jest.useRealTimers();
    jest.resetAllMocks();
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
  }
});

test.each(['timeout', 'abort'])('releases ordinary command pipes after %s', async trigger => {
  jest.useFakeTimers();
  signalChild.mockReturnValue(false);
  const child = processWithOpenPipes();
  const cancellation = new AbortController();

  try {
    const result = execCommand.execute(
      { command: 'pwd', timeout: 25 },
      {
        cwd: process.cwd(),
        config: { name: 'orion', mode: 'build' },
        abortSignal: cancellation.signal,
      }
    );
    child.stdout.write('already captured\n');
    if (trigger === 'abort') cancellation.abort();
    else jest.advanceTimersByTime(25);
    await jest.advanceTimersByTimeAsync(500);

    expect(child.stdout.destroyed && child.stderr.destroyed).toBe(true);
    await expect(result).resolves.toMatchObject({
      success: false,
      output: expect.stringContaining('already captured'),
      metadata: {
        outputIncomplete: true,
        termination: trigger === 'abort' ? 'cancelled' : 'timeout',
      },
    });
    expect(signalChild.mock.calls.map(([, name]) => name)).toEqual(['SIGTERM']);
  } finally {
    jest.useRealTimers();
    jest.resetAllMocks();
  }
});

test('releases retained process pipes when the launcher is already gone', async () => {
  jest.useFakeTimers();
  signalChild.mockReturnValue(false);
  const child = processWithOpenPipes();
  const processes = new TurnShellProcesses();
  const projectRoot = process.cwd();

  try {
    const started = processes.start({
      file: 'fixture',
      args: [],
      cwd: projectRoot,
      projectRoot,
      backend: 'none',
      timeoutMs: 10_000,
      maxOutputBytes: 1_024,
      yieldMs: 0,
    });
    child.emit('spawn');
    const { metadata } = await started;
    child.stderr.write('already captured\n');
    const result = processes.operate({
      action: 'cancel',
      processId: metadata?.processId as string,
      projectRoot,
      yieldMs: 0,
    });
    await jest.advanceTimersByTimeAsync(500);

    expect(child.stdout.destroyed && child.stderr.destroyed).toBe(true);
    await expect(result).resolves.toMatchObject({
      success: true,
      output: expect.stringContaining('already captured'),
      metadata: { outputIncomplete: true, processStatus: 'cancelled' },
    });
  } finally {
    jest.useRealTimers();
    jest.resetAllMocks();
  }
});

function processWithOpenPipes() {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  });
  child.stdout.on('close', () => child.emit('close', 0, null));
  spawnChild.mockReturnValue(child as unknown as ReturnType<typeof spawnCommandProcess>);
  return child;
}
