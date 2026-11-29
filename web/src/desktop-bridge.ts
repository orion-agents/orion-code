/**
 * v0.4.0 — optional Electron desktop bridge (M1).
 *
 * The Workbench runs unmodified in plain browsers, in `orion web` localhost
 * tabs and inside the Electron desktop shell. The shell's sandboxed,
 * context-isolated preload exposes exactly one capability — a native directory
 * picker owned by the trusted main process — under `window.orionDesktop`.
 *
 * Everything in this module degrades gracefully: when the bridge is absent
 * (browser / CLI web), callers keep using the Host-side picker route, so no
 * code path may *require* the bridge to exist.
 */

export interface OrionDesktopBridgeV1 {
  /**
   * Open the OS directory picker in the desktop shell's main process.
   * Resolves with an absolute directory path, or `null` when the user
   * cancelled the dialog (a normal outcome, not an error).
   */
  readonly pickDirectory: (options?: {
    readonly title?: string;
    readonly initialPath?: string;
  }) => Promise<string | null>;
}

declare global {
  interface Window {
    orionDesktop?: OrionDesktopBridgeV1;
  }
}

/**
 * Returns the desktop bridge when running inside the Electron renderer.
 * The shape check guards against a stale or tampered preload exposing a
 * differently-typed `orionDesktop` value.
 */
export function desktopDirectoryPicker(): OrionDesktopBridgeV1 | undefined {
  if (typeof window === 'undefined') return undefined;
  const candidate = window.orionDesktop;
  if (!candidate || typeof candidate !== 'object') return undefined;
  if (typeof candidate.pickDirectory !== 'function') return undefined;
  return candidate;
}
