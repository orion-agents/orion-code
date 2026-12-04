import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';

export function spawnCommandProcess(file: string, args: string[], cwd: string) {
  return spawn(file, args, { cwd, detached: process.platform !== 'win32' });
}

export function signalCommandProcess(
  child: ChildProcessWithoutNullStreams,
  signal: NodeJS.Signals
) {
  if (!child.pid) return false;
  if (process.platform !== 'win32') {
    try {
      process.kill(-child.pid, signal);
      return true;
    } catch {
      // A child that exits before its process group is established needs a direct signal.
    }
  }
  return child.kill(signal);
}
