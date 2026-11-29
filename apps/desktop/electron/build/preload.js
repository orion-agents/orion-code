"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
/**
 * Narrow preload bridge for the Orion Code desktop renderer.
 *
 * The renderer never receives Node or a generic IPC channel. It gets exactly
 * one capability: asking the trusted main process to open a native directory
 * picker. No credentials, no process control, no arbitrary shell access.
 */
const electron_1 = require("electron");
const bridge = Object.freeze({
    pickDirectory: async (options) => {
        // ContextBridge boundary: only plain strings cross, everything else is
        // dropped rather than forwarded.
        const title = typeof options?.title === 'string' ? options.title : undefined;
        const initialPath = typeof options?.initialPath === 'string' ? options.initialPath : undefined;
        const result = await electron_1.ipcRenderer.invoke('desktop:pick-directory', {
            ...(title ? { title } : {}),
            ...(initialPath ? { initialPath } : {}),
        });
        return typeof result === 'string' && result.length > 0 ? result : null;
    },
});
electron_1.contextBridge.exposeInMainWorld('orionDesktop', bridge);
