import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { coreTool as execCommand } from '../src/tools/core/exec-command';
import { signalCommandProcess, spawnCommandProcess } from '../src/utils/command-process';

jest.mock('../src/utils/command-process');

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
