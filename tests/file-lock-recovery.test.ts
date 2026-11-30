import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { setTimeout as delay } from 'timers/promises';
import { withFileLockSync } from '../src/services/file-lock';
import { atomicWriteFileSync } from '../src/services/atomic-write';

const RECOVERY_WORKER = String.raw`
const fs = require('fs');
const path = require('path');
const role = process.env.ORION_TEST_ROLE;
const targetPath = process.env.ORION_TEST_TARGET;
// Observe the same directory identity as the production lock. macOS's default
// TMPDIR can be spelled /var/... while its physical directory is /private/var/....
const lockPath = path.join(fs.realpathSync(path.dirname(targetPath)), path.basename(targetPath)) + '.lock';
const readyPath = process.env.ORION_TEST_READY;
const attemptPath = process.env.ORION_TEST_ATTEMPT;
const releasePath = process.env.ORION_TEST_RELEASE;
const finishPath = process.env.ORION_TEST_FINISH;
const resultPath = process.env.ORION_TEST_RESULT;
const originalRenameSync = fs.renameSync.bind(fs);
const originalWriteFileSync = fs.writeFileSync.bind(fs);
const sleep = ms => {
  const signal = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(signal, 0, 0, ms);
};

if (role === 'a') {
  let paused = false;
  fs.renameSync = (source, destination) => {
    if (
      !paused &&
      source === lockPath &&
      typeof destination === 'string' &&
      destination.includes('.stale-')
    ) {
      paused = true;
      originalWriteFileSync(readyPath, 'ready');
      while (!fs.existsSync(releasePath)) sleep(10);
    }
    return originalRenameSync(source, destination);
  };
}

const { withFileLockSync } = require('./src/services/file-lock');
originalWriteFileSync(attemptPath, 'attempt');
try {
  withFileLockSync(
    targetPath,
    () => {
      originalWriteFileSync(resultPath, JSON.stringify({ acquired: true, role }));
      while (!fs.existsSync(finishPath)) sleep(10);
    },
    { waitMs: role === 'a' ? 3_000 : 1_000, retryMs: 5, staleMs: 50 },
  );
} catch (error) {
  originalWriteFileSync(
    resultPath,
    JSON.stringify({
      acquired: false,
      role,
      message: error instanceof Error ? error.message : String(error),
    }),
  );
}
`;

const ATOMIC_PUBLICATION_WORKER = String.raw`
const fs = require('fs');
const targetPath = process.env.ORION_TEST_TARGET;
const readyPath = process.env.ORION_TEST_READY;
const releasePath = process.env.ORION_TEST_RELEASE;
const originalLinkSync = fs.linkSync.bind(fs);
const originalWriteFileSync = fs.writeFileSync.bind(fs);
const sleep = ms => {
  const signal = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(signal, 0, 0, ms);
};

let paused = false;
fs.linkSync = (source, destination) => {
  if (!paused && String(destination).endsWith('.lock')) {
    paused = true;
    originalWriteFileSync(readyPath, 'ready');
    while (!fs.existsSync(releasePath)) sleep(10);
  }
  return originalLinkSync(source, destination);
};

const { withFileLockSync } = require('./src/services/file-lock');
withFileLockSync(targetPath, () => undefined, { waitMs: 3_000, retryMs: 5, staleMs: 50 });
`;

async function waitForFile(file: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!fs.existsSync(file)) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${file}`);
    await delay(10);
  }
}

describe('file-lock stale recovery serialization', () => {
  it('fails closed when stale owner metadata is unreadable', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orion-file-lock-corrupt-'));
    const targetPath = path.join(tempDir, 'registry');
    const lockPath = `${targetPath}.lock`;
    try {
      fs.writeFileSync(lockPath, '{partial-json', { mode: 0o600 });
      const staleTime = new Date(Date.now() - 10_000);
      fs.utimesSync(lockPath, staleTime, staleTime);

      expect(() =>
        withFileLockSync(targetPath, () => undefined, {
          waitMs: 30,
          retryMs: 5,
          staleMs: 1,
        })
      ).toThrow(/Timed out waiting for file lock/);
      expect(fs.readFileSync(lockPath, 'utf8')).toBe('{partial-json');
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('quarantines a stale unreadable recovery sentinel but not an unreadable main lock', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orion-file-lock-empty-recovery-'));
    const targetPath = path.join(tempDir, 'session.json');
    const lockPath = `${targetPath}.lock`;
    const recoveryPath = `${lockPath}.recovery`;
    try {
      fs.writeFileSync(recoveryPath, '', { mode: 0o600 });
      const staleTime = new Date(Date.now() - 10_000);
      fs.utimesSync(recoveryPath, staleTime, staleTime);

      expect(
        withFileLockSync(targetPath, () => 'resumed', {
          waitMs: 200,
          retryMs: 5,
          staleMs: 1,
        })
      ).toBe('resumed');
      expect(fs.existsSync(lockPath)).toBe(false);
      expect(fs.existsSync(recoveryPath)).toBe(false);

      const quarantine = fs
        .readdirSync(tempDir)
        .filter(entry => entry.startsWith('session.json.lock.recovery.quarantine-'));
      expect(quarantine).toHaveLength(1);
      expect(fs.readFileSync(path.join(tempDir, quarantine[0]), 'utf8')).toBe('');
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('keeps a fresh unreadable recovery sentinel fail-closed during the legacy write grace', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orion-file-lock-fresh-recovery-'));
    const targetPath = path.join(tempDir, 'session.json');
    const recoveryPath = `${targetPath}.lock.recovery`;
    try {
      fs.writeFileSync(recoveryPath, '', { mode: 0o600 });

      expect(() =>
        withFileLockSync(targetPath, () => undefined, {
          waitMs: 30,
          retryMs: 5,
          staleMs: 10_000,
        })
      ).toThrow(/Timed out waiting for file lock/);
      expect(fs.existsSync(recoveryPath)).toBe(true);
      expect(fs.readdirSync(tempDir).some(entry => entry.includes('.quarantine-'))).toBe(false);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('does not publish a partial lock when a process dies before the atomic link', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orion-file-lock-publication-'));
    const targetPath = path.join(tempDir, 'session.json');
    const lockPath = `${targetPath}.lock`;
    const recoveryPath = `${lockPath}.recovery`;
    const readyPath = path.join(tempDir, 'ready');
    const releasePath = path.join(tempDir, 'release');
    const child = spawn(
      process.execPath,
      ['-r', require.resolve('ts-node/register/transpile-only'), '-e', ATOMIC_PUBLICATION_WORKER],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          ORION_TEST_TARGET: targetPath,
          ORION_TEST_READY: readyPath,
          ORION_TEST_RELEASE: releasePath,
        },
      }
    );
    let stderr = '';
    child.stderr.on('data', chunk => (stderr += String(chunk)));
    const childExit = new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', () => resolve());
    });

    try {
      await waitForFile(readyPath);
      expect(fs.existsSync(recoveryPath)).toBe(false);
      expect(
        fs.readdirSync(tempDir).some(entry => entry.startsWith('session.json.lock.candidate-'))
      ).toBe(true);

      child.kill('SIGKILL');
      await childExit;

      expect(fs.existsSync(recoveryPath)).toBe(false);
      expect(
        withFileLockSync(targetPath, () => 'next-owner', {
          waitMs: 200,
          retryMs: 5,
          staleMs: 1,
        })
      ).toBe('next-owner');
    } catch (error) {
      throw new Error(`${error instanceof Error ? error.message : String(error)}\n${stderr}`);
    } finally {
      fs.writeFileSync(releasePath, 'release');
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }, 20_000);

  it('does not let a stale recovery move a replacement owner lock', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orion-file-lock-recovery-'));
    const targetPath = path.join(tempDir, 'registry');
    const lockPath = `${targetPath}.lock`;
    const releasePath = path.join(tempDir, 'release');
    const finishPath = path.join(tempDir, 'finish');
    const children: ChildProcessWithoutNullStreams[] = [];
    const diagnostics = new Map<
      ChildProcessWithoutNullStreams,
      { stdout: string; stderr: string }
    >();

    fs.writeFileSync(
      lockPath,
      JSON.stringify({ token: 'dead-owner', pid: 999_999_999, createdAt: Date.now() - 10_000 }),
      { mode: 0o600 }
    );
    const staleTime = new Date(Date.now() - 10_000);
    fs.utimesSync(lockPath, staleTime, staleTime);

    const startWorker = (role: 'a' | 'b'): ChildProcessWithoutNullStreams => {
      const child = spawn(
        process.execPath,
        ['-r', require.resolve('ts-node/register/transpile-only'), '-e', RECOVERY_WORKER],
        {
          cwd: process.cwd(),
          env: {
            ...process.env,
            ORION_TEST_ROLE: role,
            ORION_TEST_TARGET: targetPath,
            ORION_TEST_READY: path.join(tempDir, `${role}-ready`),
            ORION_TEST_ATTEMPT: path.join(tempDir, `${role}-attempt`),
            ORION_TEST_RELEASE: releasePath,
            ORION_TEST_FINISH: finishPath,
            ORION_TEST_RESULT: path.join(tempDir, `${role}-result.json`),
          },
        }
      );
      const output = { stdout: '', stderr: '' };
      child.stdout.on('data', chunk => (output.stdout += String(chunk)));
      child.stderr.on('data', chunk => (output.stderr += String(chunk)));
      diagnostics.set(child, output);
      children.push(child);
      return child;
    };

    const exits: Promise<void>[] = [];
    const waitForExit = (child: ChildProcessWithoutNullStreams): Promise<void> => {
      const exit = new Promise<void>((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', code => {
          if (code === 0) {
            resolve();
            return;
          }
          const output = diagnostics.get(child);
          reject(
            new Error(
              `recovery worker exited with ${code}\n${output?.stdout ?? ''}\n${output?.stderr ?? ''}`
            )
          );
        });
      });
      // A worker can fail while the driver is waiting for a marker. Observe the
      // rejection immediately, then rethrow when the test awaits the original.
      void exit.catch(() => undefined);
      exits.push(exit);
      return exit;
    };

    try {
      const first = startWorker('a');
      const firstExit = waitForExit(first);
      await waitForFile(path.join(tempDir, 'a-ready'));

      const second = startWorker('b');
      const secondExit = waitForExit(second);
      await waitForFile(path.join(tempDir, 'b-attempt'));
      await delay(250);
      fs.writeFileSync(releasePath, 'release');

      const firstResultPath = path.join(tempDir, 'a-result.json');
      const secondResultPath = path.join(tempDir, 'b-result.json');
      await Promise.all([waitForFile(firstResultPath), waitForFile(secondResultPath)]);
      const results = [firstResultPath, secondResultPath].map(
        file =>
          JSON.parse(fs.readFileSync(file, 'utf8')) as {
            acquired: boolean;
            role: string;
            message?: string;
          }
      );
      const acquired = results.filter(result => result.acquired);
      const rejected = results.filter(result => !result.acquired);

      expect(acquired).toEqual([{ acquired: true, role: 'a' }]);
      expect(rejected).toHaveLength(1);
      expect(rejected[0].message).toMatch(/Timed out waiting for file lock/);

      fs.writeFileSync(finishPath, 'finish');
      await Promise.all([firstExit, secondExit]);
    } finally {
      fs.writeFileSync(releasePath, 'release');
      fs.writeFileSync(finishPath, 'finish');
      for (const child of children) {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }
      await Promise.allSettled(exits);
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }, 20_000);
});

describe('v0.4 dead-owner immediate recovery', () => {
  test('a SIGKILLed owner lock is reclaimed within the 2s default wait', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orion-file-lock-dead-'));
    const target = path.join(dir, 'state.json');
    const lockPath = target + '.lock';
    // Simulate an orphan lock left by a SIGKILLed process (dead PID).
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ token: 'orphan-token', pid: 999_999_999, createdAt: Date.now() })
    );

    const started = Date.now();
    let acquired = false;
    // Default options: waitMs=2000, staleMs=30000. Before the fix the waiter
    // always timed out because the 30s grace outlived its 2s wait.
    await expect(
      Promise.resolve().then(() => {
        withFileLockSync(target, () => {
          acquired = true;
        });
      })
    ).resolves.toBeUndefined();
    const elapsed = Date.now() - started;

    expect(acquired).toBe(true);
    expect(elapsed).toBeLessThan(2000);
    expect(fs.existsSync(lockPath)).toBe(false); // released after operation
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('v0.4 same-process reentrancy', () => {
  test('nested acquisition of the same lock nests instead of deadlocking', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orion-file-lock-reent-'));
    const target = path.join(dir, 'state.json');
    const order: string[] = [];
    withFileLockSync(target, () => {
      order.push('outer');
      withFileLockSync(target, () => {
        order.push('inner');
      });
      order.push('outer-after-inner');
    });
    expect(order).toEqual(['outer', 'inner', 'outer-after-inner']);
    expect(fs.existsSync(target + '.lock')).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('file-lock target identity', () => {
  test.each([false, true])(
    'rejects a file symlink before entering the callback (dangling=%s)',
    dangling => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orion-file-lock-symlink-'));
      const target = path.join(dir, 'state.json');
      const alias = path.join(dir, 'alias.json');
      const callback = jest.fn();
      try {
        if (!dangling) fs.writeFileSync(target, 'original');
        fs.symlinkSync(target, alias);
        expect(() => withFileLockSync(alias, callback)).toThrow(/symbolic link/);
        expect(callback).not.toHaveBeenCalled();
        expect(fs.lstatSync(alias).isSymbolicLink()).toBe(true);
        expect(fs.existsSync(`${alias}.lock`)).toBe(false);
        expect(fs.existsSync(`${target}.lock`)).toBe(false);
        if (!dangling) expect(fs.readFileSync(target, 'utf8')).toBe('original');
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  );

  test('directory symlink aliases share the same reentrant lock identity', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orion-file-lock-directory-'));
    const real = path.join(dir, 'real');
    const alias = path.join(dir, 'alias');
    const order: string[] = [];
    try {
      fs.mkdirSync(real);
      fs.symlinkSync(real, alias, 'dir');
      withFileLockSync(path.join(alias, 'state.json'), () => {
        order.push('outer');
        withFileLockSync(path.join(real, 'state.json'), () => order.push('inner'));
        expect(fs.existsSync(path.join(real, 'state.json.lock'))).toBe(true);
        order.push('outer-after-inner');
      });
      expect(order).toEqual(['outer', 'inner', 'outer-after-inner']);
      expect(fs.existsSync(path.join(real, 'state.json.lock'))).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('keeps cross-process exclusion through directory aliases after atomic replacement', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orion-file-lock-replacement-'));
    const real = path.join(dir, 'real');
    const alias = path.join(dir, 'alias');
    try {
      fs.mkdirSync(real);
      fs.symlinkSync(real, alias, 'dir');
      const realTarget = path.join(real, 'state.json');
      const aliasTarget = path.join(alias, 'state.json');
      withFileLockSync(aliasTarget, () => {
        atomicWriteFileSync(aliasTarget, 'first');
        atomicWriteFileSync(aliasTarget, 'replacement');
        const contender = spawnSync(
          process.execPath,
          [
            '-r',
            require.resolve('ts-node/register/transpile-only'),
            '-e',
            `const { withFileLockSync } = require('./src/services/file-lock');
             try {
               withFileLockSync(process.env.ORION_TEST_TARGET,
                 () => process.stdout.write('ENTERED'), { waitMs: 50, retryMs: 5 });
               process.exitCode = 2;
             } catch (error) {
               if (!/Timed out waiting for file lock/.test(error.message)) throw error;
               process.stdout.write('BLOCKED');
             }`,
          ],
          {
            cwd: process.cwd(),
            env: { ...process.env, ORION_TEST_TARGET: realTarget },
            encoding: 'utf8',
            timeout: 5_000,
          }
        );
        expect(contender.error).toBeUndefined();
        expect(contender.status).toBe(0);
        expect(contender.stdout).toBe('BLOCKED');
        expect(fs.readFileSync(realTarget, 'utf8')).toBe('replacement');
        expect(fs.existsSync(`${realTarget}.lock`)).toBe(true);
      });
      expect(fs.existsSync(`${realTarget}.lock`)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('releases the outer lock after a nested operation throws', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orion-file-lock-nested-error-'));
    const target = path.join(dir, 'state.json');
    try {
      expect(() =>
        withFileLockSync(target, () =>
          withFileLockSync(target, () => {
            throw new Error('operation failed');
          })
        )
      ).toThrow('operation failed');
      expect(fs.existsSync(`${target}.lock`)).toBe(false);
      expect(withFileLockSync(target, () => 'next')).toBe('next');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
