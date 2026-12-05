import { spawn } from 'node:child_process';
import { release } from 'node:os';
import { Marked, Renderer } from 'marked';

const OSC52_MAX_RAW_BYTES = 100_000;
const MAX_LINK_BYTES = 8 * 1024;
const COMMAND_TIMEOUT_MS = 3_000;
const MAX_PROBE_OUTPUT_BYTES = 64 * 1024;

interface ClipboardCommand {
  executable: string;
  args: string[];
  input?: string;
  capture?: boolean;
}

type RunClipboardCommand = (
  command: ClipboardCommand,
  env: NodeJS.ProcessEnv
) => Promise<string | undefined>;

interface ResponseClipboardOptions {
  env: NodeJS.ProcessEnv;
  writeTerminal: (sequence: string) => Promise<void>;
  platform?: NodeJS.Platform;
  runCommand?: RunClipboardCommand;
}

// The reply only travels over stdin. Prepare both formats before touching the pasteboard.
const APPKIT_COPY_SCRIPT = `
ObjC.import('AppKit');
function run() {
  const bytes = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
  const json = $.NSString.alloc.initWithDataEncoding(bytes, $.NSUTF8StringEncoding);
  const formats = JSON.parse(ObjC.unwrap(json));
  const item = $.NSPasteboardItem.alloc.init;
  const wroteText = item.setStringForType($(formats.text), $.NSPasteboardTypeString);
  const wroteHtml = item.setStringForType($(formats.html), $.NSPasteboardTypeHTML);
  if (!wroteText || !wroteHtml) throw new Error('Unable to prepare pasteboard item');
  const board = $.NSPasteboard.generalPasteboard;
  board.clearContents;
  if (!board.writeObjects($.NSArray.arrayWithObject(item))) {
    throw new Error('Unable to update pasteboard');
  }
}
`;

const POWERSHELL_COPY_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)',
  'Set-Clipboard -Value ([Console]::In.ReadToEnd())',
].join('; ');

/** Copy completed Markdown through the clipboard belonging to this terminal session. */
export async function copyResponseToClipboard(
  markdown: string,
  options: ResponseClipboardOptions
): Promise<void> {
  if (!markdown) throw new Error('No agent response to copy');

  const { env, writeTerminal } = options;
  const run = (command: ClipboardCommand) =>
    (options.runCommand ?? runClipboardCommand)(command, env);
  const ssh = env.SSH_TTY !== undefined || env.SSH_CONNECTION !== undefined;
  if (
    !ssh &&
    (await copyToNativeClipboard(markdown, options.platform ?? process.platform, env, run))
  ) {
    return;
  }

  if (
    (env.TMUX !== undefined || env.TMUX_PANE !== undefined) &&
    (await copyWithTmux(markdown, run))
  ) {
    return;
  }

  const rawBytes = Buffer.byteLength(markdown, 'utf8');
  if (rawBytes > OSC52_MAX_RAW_BYTES) {
    throw new Error(`OSC 52 payload too large (${rawBytes} bytes; max ${OSC52_MAX_RAW_BYTES})`);
  }

  const sequence = `\x1b]52;c;${Buffer.from(markdown, 'utf8').toString('base64')}\x07`;
  await writeTerminal(env.TMUX === undefined ? sequence : `\x1bPtmux;\x1b${sequence}\x1b\\`);
}

async function copyToNativeClipboard(
  markdown: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  run: (command: ClipboardCommand) => Promise<string | undefined>
): Promise<boolean> {
  if (platform === 'darwin') {
    // Plain Markdown remains available even if the rich-text renderer or AppKit fails.
    try {
      const html = await renderClipboardHtml(markdown);
      if (
        (await run({
          executable: '/usr/bin/osascript',
          args: ['-l', 'JavaScript', '-e', APPKIT_COPY_SCRIPT],
          input: JSON.stringify({ text: markdown, html }),
        })) !== undefined
      ) {
        return true;
      }
    } catch {
      // Fall back to the system text helper.
    }

    return (await run({ executable: '/usr/bin/pbcopy', args: [], input: markdown })) !== undefined;
  }

  if (platform === 'linux') {
    if (
      env.WAYLAND_DISPLAY &&
      (await run({
        executable: 'wl-copy',
        args: ['--type', 'text/plain;charset=utf-8'],
        input: markdown,
      })) !== undefined
    ) {
      return true;
    }
    if (env.DISPLAY) {
      if (
        (await run({
          executable: 'xclip',
          args: ['-selection', 'clipboard', '-in'],
          input: markdown,
        })) !== undefined
      ) {
        return true;
      }
      if (
        (await run({ executable: 'xsel', args: ['--clipboard', '--input'], input: markdown })) !==
        undefined
      ) {
        return true;
      }
    }
  }

  const wsl =
    platform === 'linux' &&
    (env.WSL_DISTRO_NAME !== undefined ||
      env.WSL_INTEROP !== undefined ||
      /microsoft/iu.test(release()));
  if (platform === 'win32' || wsl) {
    return (
      (await run({
        executable: 'powershell.exe',
        args: ['-NoProfile', '-NonInteractive', '-Command', POWERSHELL_COPY_SCRIPT],
        input: markdown,
      })) !== undefined
    );
  }

  return false;
}

async function copyWithTmux(
  markdown: string,
  run: (command: ClipboardCommand) => Promise<string | undefined>
): Promise<boolean> {
  const clipboard = await run({
    executable: 'tmux',
    args: ['show-options', '-gv', 'set-clipboard'],
    capture: true,
  });
  if (clipboard === undefined || clipboard.trim() === 'off') return false;

  const info = await run({ executable: 'tmux', args: ['info'], capture: true });
  if (info === undefined || info.includes('Ms: [missing]')) return false;

  return (
    (await run({ executable: 'tmux', args: ['load-buffer', '-w', '-'], input: markdown })) !==
    undefined
  );
}

async function renderClipboardHtml(markdown: string): Promise<string> {
  const renderer = new Renderer();
  renderer.html = escapeHtml;
  // Marked already supplies escaped image alt text. Leave out the remote image itself.
  renderer.image = (_href, _title, alt) => alt;
  renderer.link = (href, _title, text) => {
    let destination: URL | undefined;
    try {
      if (Buffer.byteLength(href) <= MAX_LINK_BYTES) destination = new URL(href);
    } catch {
      // Preserve non-web destinations as visible text below.
    }

    if (destination?.protocol === 'https:' || destination?.protocol === 'http:') {
      return `<a href="${escapeHtml(destination.href)}">${text}</a>`;
    }
    return `${text} (${escapeHtml(href)})`;
  };

  // Keep these HTML rules independent of Marked's process-wide terminal renderer.
  return new Marked().parse(markdown, { async: false, gfm: true, renderer });
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/gu, char => {
    switch (char) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&#39;';
    }
  });
}

/** An empty string means success without stdout. Undefined means the backend failed. */
function runClipboardCommand(
  command: ClipboardCommand,
  env: NodeJS.ProcessEnv
): Promise<string | undefined> {
  return new Promise(resolve => {
    const child = spawn(command.executable, command.args, {
      env,
      stdio: [
        command.input === undefined ? 'ignore' : 'pipe',
        command.capture ? 'pipe' : 'ignore',
        'ignore',
      ],
      windowsHide: true,
    });

    const timer = setTimeout(abort, COMMAND_TIMEOUT_MS);
    const chunks: Buffer[] = [];
    let size = 0;

    function settle(output: string | undefined): void {
      clearTimeout(timer);
      resolve(output);
    }

    function abort(): void {
      child.kill('SIGKILL');
      settle(undefined);
    }

    child.on('error', () => settle(undefined));
    child.once(command.capture ? 'close' : 'exit', code => {
      settle(code === 0 ? Buffer.concat(chunks, size).toString('utf8') : undefined);
    });
    child.stdout?.on('data', (chunk: Buffer) => {
      if (size + chunk.length > MAX_PROBE_OUTPUT_BYTES) {
        abort();
        return;
      }
      size += chunk.length;
      chunks.push(chunk);
    });
    child.stdin?.on('error', abort);
    child.stdin?.end(command.input, 'utf8');
  });
}
