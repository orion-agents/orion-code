/**
 * v0.4.0 M1 — structured parent/child handshake for the desktop-managed Host.
 * The normal browser path must be untouched; the ready line is machine-readable,
 * validated on both sides and bound to a single Host instance.
 */
import {
  createDesktopHostReady,
  createDesktopInstanceId,
  desktopHostEnvironment,
  formatDesktopHostReady,
  isDesktopManagedHost,
  parseDesktopHostReady,
} from '../src/web/desktop-host-handshake';
import { WEB_API_VERSION } from '../src/web/protocol';

const ticket = 't'.repeat(43);

function ready(overrides: Partial<Parameters<typeof createDesktopHostReady>[0]> = {}) {
  return createDesktopHostReady({
    port: 43242,
    ticket,
    version: '0.4.0',
    instanceId: 'host-abc12345',
    options: { hostVersion: '0.4.0' },
    ...overrides,
  });
}

describe('v0.4.0 M1 — desktop host handshake', () => {
  test('emits a validated ready line bound to instance, port and API version', () => {
    const value = ready();
    expect(value.kind).toBe('orion.desktop.host-ready');
    expect(value.host).toBe('127.0.0.1');
    expect(value.url).toBe('http://127.0.0.1:43242/');
    expect(value.apiVersion).toBe(WEB_API_VERSION);
    expect(value.pid).toBe(process.pid);
    const parsed = parseDesktopHostReady(formatDesktopHostReady(value));
    expect(parsed).toEqual(value);
  });

  test('round-trip accepts a fresh opaque instance id', () => {
    const id = createDesktopInstanceId();
    expect(id).toMatch(/^host-[0-9a-f]{32}$/u);
    expect(
      parseDesktopHostReady(formatDesktopHostReady(ready({ instanceId: id })))?.instanceId
    ).toBe(id);
  });

  test('environment is opt-in and rejects unsafe instance ids', () => {
    expect(isDesktopManagedHost({})).toBe(false);
    expect(isDesktopManagedHost(desktopHostEnvironment('host-abc12345'))).toBe(true);
    expect(() => desktopHostEnvironment('../escape')).toThrow(/instance id/i);
    expect(() => ready({ instanceId: '' })).toThrow(/instance id/i);
  });

  test('corrupt or tampered ready lines fail closed', () => {
    expect(parseDesktopHostReady('not a ready line')).toBeNull();
    expect(parseDesktopHostReady(`${'ORION_DESKTOP_READY '}{bad json`)).toBeNull();
    expect(
      parseDesktopHostReady(
        'ORION_DESKTOP_READY ' + JSON.stringify({ ...ready(), ticket: 'short' })
      )
    ).toBeNull();
    const wrongHost = { ...ready(), host: '0.0.0.0' } as unknown as ReturnType<typeof ready>;
    expect(parseDesktopHostReady(formatDesktopHostReady(wrongHost))).toBeNull();
    const wrongUrl = { ...ready(), url: 'http://127.0.0.1:9999/' } as ReturnType<typeof ready>;
    expect(parseDesktopHostReady(formatDesktopHostReady(wrongUrl))).toBeNull();
    const wrongApi = { ...ready(), apiVersion: 99 } as unknown as ReturnType<typeof ready>;
    expect(parseDesktopHostReady(formatDesktopHostReady(wrongApi))).toBeNull();
  });
});
