/**
 * Narrow preload bridge for the Orion Code desktop renderer.
 *
 * The renderer never receives Node or a generic IPC channel. It gets exactly
 * one capability: asking the trusted main process to open a native directory
 * picker. No credentials, no process control, no arbitrary shell access.
 */
import { contextBridge, ipcRenderer } from 'electron';

export interface OrionDesktopBridgeV1 {
  readonly pickDirectory: () => Promise<string | null>;
}

const bridge: OrionDesktopBridgeV1 = Object.freeze({
  pickDirectory: async () => {
    const result: unknown = await ipcRenderer.invoke('desktop:pick-directory');
    return typeof result === 'string' && result.length > 0 ? result : null;
  },
});

contextBridge.exposeInMainWorld('orionDesktop', bridge);
