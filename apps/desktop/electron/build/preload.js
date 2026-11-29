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
    pickDirectory: async () => {
        const result = await electron_1.ipcRenderer.invoke('desktop:pick-directory');
        return typeof result === 'string' && result.length > 0 ? result : null;
    },
});
electron_1.contextBridge.exposeInMainWorld('orionDesktop', bridge);
