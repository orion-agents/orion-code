/**
 * v0.4.0 M1 — structured parent/child handshake for the desktop-managed Host.
 *
 * The desktop shell spawns `orion web` with `ORION_DESKTOP_MANAGED=1` and a
 * random instance id. The Host writes exactly one JSON line to stdout after
 * listen succeeds; the shell parses it to obtain the actual loopback URL and
 * a short-lived connection ticket. No log scraping, no pidfile guessing.
 *
 * This module is intentionally independent of `launch.ts` so the normal
 * browser path never changes: the desktop mode is opt-in via environment.
 */
import { randomUUID } from 'crypto';

import { WEB_API_VERSION } from './protocol';

export const DESKTOP_MANAGED_ENV = 'ORION_DESKTOP_MANAGED' as const;
export const DESKTOP_INSTANCE_ENV = 'ORION_DESKTOP_INSTANCE' as const;
export const DESKTOP_READY_PREFIX = 'ORION_DESKTOP_READY ' as const;

export interface DesktopHostReadyV1 {
  readonly schemaVersion: 1;
  readonly kind: 'orion.desktop.host-ready';
  readonly instanceId: string;
  readonly host: '127.0.0.1';
  readonly port: number;
  readonly url: string;
  readonly hostVersion: string;
  readonly apiVersion: typeof WEB_API_VERSION;
  /** Nonce for this Host instance; never persisted, only passed in-process. */
  readonly ticket: string;
  readonly pid: number;
}

export interface DesktopHostOptionsV1 {
  readonly hostVersion: string;
}

/** Build the env overlay a desktop shell must pass to the child Host. */
export function desktopHostEnvironment(instanceId: string): Record<string, string> {
  if (!/^[A-Za-z0-9_-]{8,128}$/u.test(instanceId)) {
    throw new Error('Desktop host instance id must be an opaque 8-128 char token.');
  }
  return {
    [DESKTOP_MANAGED_ENV]: '1',
    [DESKTOP_INSTANCE_ENV]: instanceId,
  };
}

export function isDesktopManagedHost(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[DESKTOP_MANAGED_ENV] === '1';
}

/** Create the ready line. Only called once the server is listening. */
export function createDesktopHostReady(input: {
  readonly port: number;
  readonly ticket: string;
  readonly version: string;
  readonly options: DesktopHostOptionsV1;
  readonly instanceId: string;
}): DesktopHostReadyV1 {
  const { instanceId } = input;
  if (!instanceId || !/^[A-Za-z0-9_-]{8,128}$/u.test(instanceId)) {
    throw new Error('A valid desktop instance id is required for the ready handshake.');
  }
  if (!Number.isSafeInteger(input.port) || input.port < 1 || input.port > 65_535) {
    throw new Error('Desktop ready requires a bound loopback port.');
  }
  if (!/^[A-Za-z0-9_-]{16,256}$/u.test(input.ticket)) {
    throw new Error('Desktop connection ticket must be an unpadded base64url token.');
  }
  return Object.freeze({
    schemaVersion: 1 as const,
    kind: 'orion.desktop.host-ready' as const,
    instanceId,
    host: '127.0.0.1' as const,
    port: input.port,
    url: `http://127.0.0.1:${input.port}/`,
    hostVersion: input.version,
    apiVersion: WEB_API_VERSION,
    ticket: input.ticket,
    pid: process.pid,
  });
}

export function formatDesktopHostReady(ready: DesktopHostReadyV1): string {
  return `${DESKTOP_READY_PREFIX}${JSON.stringify(ready)}`;
}

/** Parse a ready line from child stdout with strict shape validation. */
export function parseDesktopHostReady(line: string): DesktopHostReadyV1 | null {
  if (!line.startsWith(DESKTOP_READY_PREFIX)) return null;
  let value: unknown;
  try {
    value = JSON.parse(line.slice(DESKTOP_READY_PREFIX.length));
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const candidate = value as Record<string, unknown>;
  if (candidate.schemaVersion !== 1 || candidate.kind !== 'orion.desktop.host-ready') return null;
  if (candidate.host !== '127.0.0.1' || candidate.apiVersion !== WEB_API_VERSION) return null;
  if (
    typeof candidate.instanceId !== 'string' ||
    !/^[A-Za-z0-9_-]{8,128}$/u.test(candidate.instanceId)
  )
    return null;
  if (typeof candidate.ticket !== 'string' || !/^[A-Za-z0-9_-]{16,256}$/u.test(candidate.ticket))
    return null;
  if (
    !Number.isSafeInteger(candidate.port) ||
    (candidate.port as number) < 1 ||
    (candidate.port as number) > 65_535
  )
    return null;
  if (typeof candidate.url !== 'string' || candidate.url !== `http://127.0.0.1:${candidate.port}/`)
    return null;
  if (typeof candidate.hostVersion !== 'string' || !candidate.hostVersion) return null;
  if (!Number.isSafeInteger(candidate.pid) || (candidate.pid as number) < 1) return null;
  return Object.freeze({ ...candidate } as unknown as DesktopHostReadyV1);
}

/** Shell-side helper: generate a fresh opaque instance id with Node crypto. */
export function createDesktopInstanceId(): string {
  return `host-${randomUUID().replace(/-/gu, '')}`;
}
