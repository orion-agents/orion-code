import { randomUUID } from 'crypto';
import { basename, dirname, join, resolve } from 'path';
import {
  closeSync,
  existsSync,
  linkSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'fs';
import { debugError } from '../utils/debug-log';

const DEFAULT_WAIT_MS = 2_000;
const DEFAULT_RETRY_MS = 10;
const DEFAULT_STALE_MS = 30_000;
const RECOVERY_SUFFIX = '.recovery';

export class FileLockBusyError extends Error {
  constructor(lockPath: string) {
    super(`Timed out waiting for file lock ${lockPath}`);
    this.name = 'FileLockBusyError';
  }
}

interface FileLockOptions {
  waitMs?: number;
  retryMs?: number;
  staleMs?: number;
}

interface LockOwner {
  token: string;
  pid: number;
  createdAt: number;
}

interface StaleRecoveryOptions {
  /**
   * Legacy recovery sentinels could be published before their owner metadata
   * was written. New locks are atomically published, so an old unreadable
   * sentinel may be quarantined after the normal stale grace. Main locks must
   * keep failing closed because their ownership cannot be inferred safely.
   */
  quarantineUnreadable?: boolean;
}

function sleepSync(ms: number): void {
  const signal = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(signal, 0, 0, ms);
}

function readOwner(lockPath: string): LockOwner | null {
  try {
    const value = JSON.parse(readFileSync(lockPath, 'utf8')) as Partial<LockOwner>;
    if (
      typeof value.token !== 'string' ||
      !Number.isSafeInteger(value.pid) ||
      typeof value.createdAt !== 'number'
    ) {
      return null;
    }
    return value as LockOwner;
  } catch {
    return null;
  }
}

function processIsAlive(pid: number): boolean {
  if (pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function shouldAttemptStaleRecovery(lockPath: string): boolean {
  const owner = readOwner(lockPath);
  if (!owner) return false;
  // v0.4.0 — a dead owner PID is deterministic evidence of an orphan lock.
  // Waiting out the full stale grace made recovery impossible for waiters
  // whose waitMs (2s default) is far below the 30s grace, so one SIGKILLed
  // process cascaded into permanent lock starvation for every later run.
  // A live owner is never reclaimable; only a dead PID takes the immediate
  // path. This preserves the original stale-grace semantics for live owners.
  return !processIsAlive(owner.pid);
}

function recoverStaleLock(
  lockPath: string,
  staleMs: number,
  options: StaleRecoveryOptions = {}
): boolean {
  let firstStat;
  try {
    firstStat = statSync(lockPath);
  } catch {
    return true;
  }
  const firstOwner = readOwner(lockPath);
  if (firstOwner) {
    // v0.4.0 — a dead owner PID is recovered immediately; a live owner is
    // never reclaimable (unchanged semantics). The stale grace no longer
    // applies to dead owners, whose liveness check is deterministic.
    if (processIsAlive(firstOwner.pid)) return false;
  } else {
    // An unreadable main lock is never safe to reclaim automatically. The
    // recovery sentinel is different: createLock() now publishes complete
    // metadata atomically, so only legacy/crashed writers can leave this
    // state. Preserve a fresh sentinel in case an older Orion is still in its
    // open-then-write window, and quarantine it only after the stale grace.
    if (!options.quarantineUnreadable || Date.now() - firstStat.mtimeMs <= staleMs) {
      return false;
    }
  }

  let currentStat;
  try {
    currentStat = statSync(lockPath);
  } catch {
    return true;
  }
  const currentOwner = readOwner(lockPath);
  if (
    currentStat.dev !== firstStat.dev ||
    currentStat.ino !== firstStat.ino ||
    currentStat.mtimeMs !== firstStat.mtimeMs ||
    currentStat.ctimeMs !== firstStat.ctimeMs ||
    currentStat.size !== firstStat.size ||
    (firstOwner ? !currentOwner || currentOwner.token !== firstOwner.token : currentOwner !== null)
  ) {
    return false;
  }

  const stalePath = firstOwner
    ? `${lockPath}.stale-${randomUUID().slice(0, 8)}`
    : `${lockPath}.quarantine-${Date.now()}-${randomUUID().slice(0, 8)}`;
  try {
    renameSync(lockPath, stalePath);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
  // Keep malformed legacy bytes for audit/recovery. A normal stale lock has a
  // validated dead owner and can be removed after the atomic rename.
  if (firstOwner) {
    try {
      unlinkSync(stalePath);
    } catch (error) {
      debugError('file-lock.cleanupStale', error, stalePath);
    }
  }
  return true;
}

function createLock(lockPath: string): LockOwner | null {
  const owner: LockOwner = { token: randomUUID(), pid: process.pid, createdAt: Date.now() };
  const candidatePath = `${lockPath}.candidate-${owner.token}`;
  let candidateCreated = false;
  try {
    // Publish the lock only after its owner record is complete. linkSync is an
    // atomic no-replace operation: contenders see either no lock or a fully
    // initialized lock, never the zero-byte open('wx') crash window.
    const fd = openSync(candidatePath, 'wx', 0o600);
    candidateCreated = true;
    try {
      writeFileSync(fd, JSON.stringify(owner));
    } finally {
      closeSync(fd);
    }

    try {
      linkSync(candidatePath, lockPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return null;
      throw error;
    }
    return owner;
  } finally {
    if (candidateCreated) {
      try {
        unlinkSync(candidatePath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          debugError('file-lock.candidateCleanup', error, candidatePath);
        }
      }
    }
  }
}

function releaseOwnedLock(lockPath: string, owner: LockOwner, scope: string): void {
  try {
    if (existsSync(lockPath) && readOwner(lockPath)?.token === owner.token) {
      unlinkSync(lockPath);
    } else {
      debugError(`${scope}Ownership`, new Error('lock ownership changed'), lockPath);
    }
  } catch (error) {
    debugError(scope, error, lockPath);
  }
}

/**
 * Acquire a lock without a recovery sentinel. This is used only for the short-
 * lived recovery sentinel itself; normal locks must use acquireLock().
 */
function acquirePrimitiveLock(
  lockPath: string,
  options: { waitMs: number; retryMs: number; staleMs: number }
): LockOwner {
  const deadline = Date.now() + options.waitMs;
  while (true) {
    const owner = createLock(lockPath);
    if (owner) return owner;

    if (recoverStaleLock(lockPath, options.staleMs, { quarantineUnreadable: true })) continue;
    if (Date.now() >= deadline) throw new FileLockBusyError(lockPath);
    sleepSync(options.retryMs);
  }
}

function withRecoverySentinel<T>(
  lockPath: string,
  options: { waitMs: number; retryMs: number; staleMs: number },
  operation: () => T
): T {
  // Stale recovery passes through this short-lived sentinel, so two recovery
  // contenders cannot both move the same observed main lock. Healthy owners
  // publish and release by token without taking this secondary lock: making a
  // release queue behind ordinary waiters can starve the owner and turn normal
  // high-contention writes into deterministic timeouts.
  const sentinelPath = `${lockPath}${RECOVERY_SUFFIX}`;
  const sentinel = acquirePrimitiveLock(sentinelPath, options);
  try {
    return operation();
  } finally {
    releaseOwnedLock(sentinelPath, sentinel, 'file-lock.releaseRecovery');
  }
}

function acquireLock(
  lockPath: string,
  options: { waitMs: number; retryMs: number; staleMs: number }
): LockOwner {
  const deadline = Date.now() + options.waitMs;
  while (true) {
    // Atomic no-replace publication is safe without the recovery sentinel.
    // Contenders for a healthy live lock must not repeatedly seize the
    // sentinel, otherwise they can starve the actual owner when it needs the
    // sentinel to release the main lock. An already-published sentinel still
    // owns the transition and must be honored, including malformed legacy
    // sentinels that intentionally fail closed during their grace period.
    const sentinelExists = existsSync(`${lockPath}${RECOVERY_SUFFIX}`);
    if (!sentinelExists) {
      const published = createLock(lockPath);
      if (published) return published;
    }

    const remainingMs = Math.max(0, deadline - Date.now());
    let owner: LockOwner | null = null;
    if (sentinelExists || shouldAttemptStaleRecovery(lockPath)) {
      withRecoverySentinel(lockPath, { ...options, waitMs: remainingMs }, () => {
        owner = createLock(lockPath);
        if (!owner && recoverStaleLock(lockPath, options.staleMs)) owner = createLock(lockPath);
      });
    }
    if (owner) return owner;
    if (Date.now() >= deadline) throw new FileLockBusyError(lockPath);
    sleepSync(options.retryMs);
  }
}

/**
 * File-level symlinks are unsafe because atomic replacement changes the link
 * into an ordinary file. Following it for the lock but not for the write would
 * change lock identity during a single critical section. Reject rather than
 * silently locking a different resource from the caller's write target.
 */
function assertNotFileSymlink(targetPath: string): void {
  try {
    if (lstatSync(targetPath).isSymbolicLink()) {
      throw new Error(`File lock target must not be a symbolic link: ${targetPath}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

/** Canonicalize directory aliases, preserving the atomic write's final path. */
function canonicalLockTarget(targetPath: string): string {
  const absolutePath = resolve(targetPath);
  assertNotFileSymlink(absolutePath);
  return join(realpathSync(dirname(absolutePath)), basename(absolutePath));
}

/**
 * v0.4.0 — process-local reentrancy table. Resume/session paths acquire the
 * same session lock recursively (saveSessionMeta under the events lock, etc.).
 * The file lock is exclusive across processes, so a same-PID re-acquire must
 * nest instead of self-deadlocking on the fail-fast/timeout paths.
 */
const reentrantHolds = new Map<string, { depth: number }>();

/** Exclusive owner handle for a lifecycle that spans asynchronous work. */
export function acquireFileLockSync(
  rawTargetPath: string,
  options: FileLockOptions = {}
): () => void {
  return acquireCanonicalFileLock(canonicalLockTarget(rawTargetPath), options);
}

function acquireCanonicalFileLock(targetPath: string, options: FileLockOptions): () => void {
  const lockPath = `${targetPath}.lock`;
  const owner = acquireLock(lockPath, {
    waitMs: options.waitMs ?? DEFAULT_WAIT_MS,
    retryMs: options.retryMs ?? DEFAULT_RETRY_MS,
    staleMs: options.staleMs ?? DEFAULT_STALE_MS,
  });
  // Release is conditional on the exact owner token, even after failures or retries.
  const release = () => releaseOwnedLock(lockPath, owner, 'file-lock.release');
  try {
    assertNotFileSymlink(targetPath);
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

export function withFileLockSync<T>(
  rawTargetPath: string,
  operation: () => T,
  options: FileLockOptions = {}
): T {
  const targetPath = canonicalLockTarget(rawTargetPath);
  const lockPath = `${targetPath}.lock`;
  const held = reentrantHolds.get(lockPath);
  if (held) {
    held.depth += 1;
    try {
      return operation();
    } finally {
      held.depth -= 1;
      if (held.depth === 0) reentrantHolds.delete(lockPath);
    }
  }
  const release = acquireCanonicalFileLock(targetPath, options);
  reentrantHolds.set(lockPath, { depth: 1 });
  try {
    return operation();
  } finally {
    reentrantHolds.delete(lockPath);
    release();
  }
}
