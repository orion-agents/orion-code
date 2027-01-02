import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';

export const COMMAND_STOP_GRACE_MS = 500;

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

/** Release local pipes that may still be held open after the child was stopped. */
export function closeCommandPipes(child: ChildProcessWithoutNullStreams): boolean {
  const outputIncomplete = !child.stdout.readableEnded || !child.stderr.readableEnded;
  child.stdin.destroy();
  child.stdout.destroy();
  child.stderr.destroy();
  return outputIncomplete;
}
