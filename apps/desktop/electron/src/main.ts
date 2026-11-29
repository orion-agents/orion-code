/**
 * Orion Code v0.4.0 — Electron desktop shell (M0).
 *
 * Responsibilities (thin client, per project goal G3/G7):
 *   - own one managed Orion Host child process (bundled Node, ephemeral port)
 *   - parse the structured ORION_DESKTOP_READY handshake from its stdout
 *   - load the shared React Workbench from the loopback URL in a sandboxed,
 *     context-isolated BrowserWindow (no Node integration in the renderer)
 *   - reclaim only the Host processes this shell spawned on every exit path
 *
 * No Agent Runtime, no credentials, no second protocol live in this process.
 */
import { spawn, type ChildProcess } from 'child_process';
import { randomUUID } from 'crypto';
import { existsSync } from 'fs';
import { join, resolve } from 'path';
import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron';

/**
 * Wire contract owned by `src/web/desktop-host-handshake.ts` (Host side).
 * This is the read-only mirror used by the Electron main process; keeping it
 * dependency-free avoids pulling the whole runtime into the main bundle.
 * Both sides must agree on the schemaVersion/kind/field set.
 */
const DESKTOP_MANAGED_ENV = 'ORION_DESKTOP_MANAGED';
const DESKTOP_INSTANCE_ENV = 'ORION_DESKTOP_INSTANCE';
const READY_PREFIX = 'ORION_DESKTOP_READY ';
const WEB_API_VERSION = 1;

interface DesktopHostReadyV1 {
  readonly schemaVersion: 1;
  readonly kind: 'orion.desktop.host-ready';
  readonly instanceId: string;
  readonly host: '127.0.0.1';
  readonly port: number;
  readonly url: string;
  readonly hostVersion: string;
  readonly apiVersion: 1;
  readonly ticket: string;
  readonly pid: number;
}

function parseDesktopHostReady(line: string): DesktopHostReadyV1 | null {
  if (!line.startsWith(READY_PREFIX)) return null;
  let value: unknown;
  try {
    value = JSON.parse(line.slice(READY_PREFIX.length));
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const c = value as Record<string, unknown>;
  if (c.schemaVersion !== 1 || c.kind !== 'orion.desktop.host-ready') return null;
  if (c.host !== '127.0.0.1' || c.apiVersion !== WEB_API_VERSION) return null;
  if (typeof c.instanceId !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/u.test(c.instanceId)) return null;
  if (typeof c.ticket !== 'string' || !/^[A-Za-z0-9_-]{16,256}$/u.test(c.ticket)) return null;
  if (!Number.isSafeInteger(c.port) || (c.port as number) < 1 || (c.port as number) > 65_535) return null;
  if (typeof c.url !== 'string' || c.url !== `http://127.0.0.1:${c.port}/`) return null;
  if (typeof c.hostVersion !== 'string' || !c.hostVersion) return null;
  if (!Number.isSafeInteger(c.pid) || (c.pid as number) < 1) return null;
  return { ...c } as unknown as DesktopHostReadyV1;
}

const HOST_READY_TIMEOUT_MS = 30_000;

interface ManagedHost {
  readonly child: ChildProcess;
  readonly ready: DesktopHostReadyV1;
}

let host: ManagedHost | undefined;
let mainWindow: BrowserWindow | undefined;
/** True while the shell itself is shutting the Host down (expected exit). */
let stopping = false;
/** v0.4.0 M2 — consecutive unexpected Host exits since the last success. */
let hostRestarts = 0;
const HOST_MAX_CONSECUTIVE_RESTARTS = 3;
const HOST_RESTART_BACKOFF_MS = 1_500;

/** Resolve resources whether running from source (dev) or inside the .app. */
function resourceRoot(): string {
  // In the packaged .app the Host tree is a real directory next to app.asar.
  const packaged = join(process.resourcesPath, 'app');
  if (existsSync(join(packaged, 'dist', 'cli.js'))) return packaged;
  // Dev: __dirname is <repo>/apps/desktop/electron/build.
  return resolve(__dirname, '..', '..', '..', '..', '..');
}

function bundledNode(): string {
  // Never fall back to process.execPath: under Electron that is the Electron
  // binary, which cannot serve as a Node runtime (cf. openclaw embedding
  // "Electron shell snapshot warning"). A missing bundled Node is fatal.
  const candidates = [
    join(process.resourcesPath, 'node'),
    join(process.resourcesPath, 'app', 'node'),
  ];
  for (const candidate of candidates) if (existsSync(candidate)) return candidate;
  throw new Error('Bundled Node runtime is missing from the app bundle');
}

/** Start one managed Host and wait for its structured ready line. */
async function startManagedHost(): Promise<ManagedHost> {
  const root = resourceRoot();
  const entry = join(root, 'dist', 'cli.js');
  if (!existsSync(entry)) throw new Error(`Bundled Host not found: ${entry}`);

  // Electron's process.execPath is the Electron binary, NOT a Node runtime.
  // A real, bundled Node must be provided (cf. openclaw embedding warning).
  const node = bundledNode();
  if (!existsSync(node)) throw new Error(`Bundled Node not found: ${node}`);

  const instanceId = `host-${randomUUID().replace(/-/gu, '')}`;
  const child = spawn(node, [entry, 'web', '--port', '0', '--no-open'], {
    cwd: root,
    env: {
      ...process.env,
      [DESKTOP_MANAGED_ENV]: '1',
      [DESKTOP_INSTANCE_ENV]: instanceId,
      // Never let the child inherit Electron's own identity as a Node runtime.
      ELECTRON_RUN_AS_NODE: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const ready = await new Promise<DesktopHostReadyV1>((resolveReady, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`Host ready timeout after ${HOST_READY_TIMEOUT_MS}ms`)),
      HOST_READY_TIMEOUT_MS
    );
    let buffer = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      for (const line of buffer.split('\n')) {
        const parsed = parseDesktopHostReady(line.trim());
        if (parsed && parsed.instanceId === instanceId) {
          clearTimeout(timer);
          resolveReady(parsed);
          return;
        }
      }
      if (buffer.length > 1_000_000) buffer = '';
    });
    child.once('error', error => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('exit', code => {
      clearTimeout(timer);
      reject(new Error(`Host exited before ready (code ${code ?? 'unknown'})`));
    });
  });

  // Ready is bound to one instance and one loopback origin; strict parsing
  // above is the authoritative validation.
  //
  // v0.4.0 M2 — an unexpected exit after ready is a Host crash. The shell owns
  // the recovery: clear the dead handle, then relaunch and reload the window
  // (bounded consecutive attempts, reset on success). Expected exits — app
  // quit, window-all-closed — set `stopping` first and never land here.
  child.once('exit', () => {
    if (stopping || host?.child !== child) return;
    host = undefined;
    void restartHostAfterCrash();
  });

  return { child, ready };
}

/**
 * v0.4.0 M2 — recover from a Host crash: relaunch the managed Host and reload
 * the window against the new loopback URL. Sessions and Goals live in the
 * Host's on-disk storage, so a successful restart restores them (no runtime
 * state is kept in the Electron process).
 */
async function restartHostAfterCrash(): Promise<void> {
  if (!mainWindow || stopping) return;
  if (hostRestarts >= HOST_MAX_CONSECUTIVE_RESTARTS) {
    dialog.showErrorBox(
      'Orion Code 后台服务多次崩溃',
      `已连续重启 ${HOST_MAX_CONSECUTIVE_RESTARTS} 次仍未恢复。会话数据保存在本地配置目录，重新启动应用可继续。`
    );
    return;
  }
  hostRestarts += 1;
  try {
    const managed = await startManagedHost();
    host = managed;
    await mainWindow.loadURL(managed.ready.url, {
      extraHeaders: `x-orion-desktop-ticket: ${managed.ready.ticket}`,
    });
    hostRestarts = 0;
  } catch {
    setTimeout(() => {
      void restartHostAfterCrash();
    }, HOST_RESTART_BACKOFF_MS);
  }
}

function stopManagedHost(): void {
  stopping = true;
  const child = host?.child;
  if (!child || child.killed) return;
  child.kill('SIGTERM');
  host = undefined;
}

async function createWindow(): Promise<void> {
  // A fresh window owns a fresh Host lifecycle (macOS re-activate path).
  stopping = false;
  let managed: ManagedHost;
  try {
    managed = await startManagedHost();
  } catch (error) {
    dialog.showErrorBox(
      'Orion Code could not start',
      error instanceof Error ? error.message : String(error)
    );
    app.quit();
    return;
  }
  host = managed;

  mainWindow = new BrowserWindow({
    width: 1280,
    height: 832,
    title: 'Orion Code',
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      preload: join(__dirname, 'preload.js'),
    },
  });

  // Only the loopback origin owned by this Host may be navigated to.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (url !== managed.ready.url && !url.startsWith(`${managed.ready.url}#`)) event.preventDefault();
  });

  await mainWindow.loadURL(managed.ready.url, {
    extraHeaders: `x-orion-desktop-ticket: ${managed.ready.ticket}`,
  });
  mainWindow.on('closed', () => {
    mainWindow = undefined;
  });
}

// Narrow preload surface: only what the Workbench actually needs from native.
// v0.4.0 M1 — the Workbench passes the same title/initial-path the Host-side
// osascript picker accepts, so both pickers present a consistent dialog.
ipcMain.handle(
  'desktop:pick-directory',
  async (_event, input?: { readonly title?: string; readonly initialPath?: string }) => {
    if (!mainWindow) return null;
    const title =
      typeof input?.title === 'string' && input.title.trim()
        ? input.title.trim()
        : '选择要打开的本地项目文件夹';
    const initialPath =
      typeof input?.initialPath === 'string' && input.initialPath.trim()
        ? input.initialPath.trim()
        : undefined;
    const result = await dialog.showOpenDialog(mainWindow, {
      properties: ['openDirectory'],
      title,
      ...(initialPath ? { defaultPath: initialPath } : {}),
    });
    return result.canceled ? null : result.filePaths[0] ?? null;
  }
);

app.whenReady().then(() => {
  void createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) void createWindow();
  });
});

app.on('window-all-closed', () => {
  stopManagedHost();
  if (process.platform !== 'darwin') app.quit();
});
app.on('before-quit', stopManagedHost);
process.on('exit', stopManagedHost);
process.on('SIGTERM', () => {
  stopManagedHost();
  app.quit();
});
process.on('SIGINT', () => {
  stopManagedHost();
  app.quit();
});
