import { copyResponseToClipboard } from '../src/tui-ui/response-clipboard';

const markdown =
  '# 回答 🙂\n\n' +
  '| 步骤 | 结果 |\n| --- | --- |\n| 测试 | 完成 |\n\n' +
  '```ts\nconst text = "<example>";\n```\n\n' +
  '<script>alert(1)</script>\n\n' +
  '![图像 & 文字](https://example.org/image.png)\n\n' +
  '[说明](https://example.org/a?x=1&y=2) [脚本](javascript:alert(1))\n';

type ClipboardOptions = Parameters<typeof copyResponseToClipboard>[1];
type ClipboardCommand = Parameters<NonNullable<ClipboardOptions['runCommand']>>[0];

function transports(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv = {},
  result: (command: ClipboardCommand) => string | undefined = () => ''
) {
  const runCommand = jest.fn(async (command: ClipboardCommand) => result(command));
  const writeTerminal = jest.fn(async (_sequence: string) => {});
  return { runCommand, writeTerminal, platform, env };
}

describe('response clipboard', () => {
  it('writes exact Markdown and a safe rich representation to the Mac pasteboard helper', async () => {
    const options = transports('darwin');
    await copyResponseToClipboard(markdown, options);

    expect(options.runCommand).toHaveBeenCalledTimes(1);
    const [command] = options.runCommand.mock.calls[0]!;
    expect(command.executable).toBe('/usr/bin/osascript');
    expect(command.args.slice(0, 3)).toEqual(['-l', 'JavaScript', '-e']);
    expect(command.args.join(' ')).not.toContain(markdown);
    const formats = JSON.parse(command.input!) as { text: string; html: string };
    expect(formats.text).toBe(markdown);
    expect(formats.html).toContain('<h1>回答 🙂</h1>');
    expect(formats.html).toContain('<table>');
    expect(formats.html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(formats.html).not.toContain('<script>');
    expect(formats.html).toContain('图像 &amp; 文字');
    expect(formats.html).not.toContain('<img');
    expect(formats.html).not.toContain('image.png');
    expect(formats.html).toContain('<a href="https://example.org/a?x=1&amp;y=2">说明</a>');
    expect(formats.html).toContain('脚本 (javascript:alert(1))');
    expect(formats.html).not.toContain('href="javascript:');
    expect(options.writeTerminal).not.toHaveBeenCalled();
  });

  it('falls back to the Mac plain-text helper on a rich copy failure', async () => {
    const options = transports('darwin', {}, command =>
      command.executable === '/usr/bin/pbcopy' ? '' : undefined
    );
    await copyResponseToClipboard(markdown, options);
    expect(options.runCommand.mock.calls.map(([command]) => command.executable)).toEqual([
      '/usr/bin/osascript',
      '/usr/bin/pbcopy',
    ]);
    expect(options.runCommand.mock.calls[1]?.[0].input).toBe(markdown);
    expect(options.writeTerminal).not.toHaveBeenCalled();
  });

  it('tries Wayland before X11 and preserves the raw Markdown on either route', async () => {
    const options = transports('linux', { WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':0' }, command =>
      command.executable === 'xclip' ? '' : undefined
    );
    await copyResponseToClipboard(markdown, options);

    expect(options.runCommand.mock.calls.map(([command]) => command)).toEqual([
      { executable: 'wl-copy', args: ['--type', 'text/plain;charset=utf-8'], input: markdown },
      { executable: 'xclip', args: ['-selection', 'clipboard', '-in'], input: markdown },
    ]);
    expect(options.writeTerminal).not.toHaveBeenCalled();
  });

  it.each([
    { platform: 'win32' as const, env: {} },
    { platform: 'linux' as const, env: { WSL_INTEROP: '/run/WSL/fixture' } },
  ])('pipes Windows/WSL a UTF-8 clipboard update on $platform', async ({ platform, env }) => {
    const options = transports(platform, env);
    await copyResponseToClipboard(markdown, options);
    const [command] = options.runCommand.mock.calls[0]!;
    expect(command.executable).toBe('powershell.exe');
    expect(command.args.at(-1)).toContain('UTF8Encoding');
    expect(command.input).toBe(markdown);
    expect(options.writeTerminal).not.toHaveBeenCalled();
  });

  it('routes SSH straight to the local terminal without running a remote clipboard command', async () => {
    const options = transports('darwin', { SSH_CONNECTION: 'fixture' });
    await copyResponseToClipboard(markdown, options);
    expect(options.runCommand).not.toHaveBeenCalled();
    const payload = Buffer.from(markdown, 'utf8').toString('base64');
    expect(options.writeTerminal).toHaveBeenCalledWith(`\x1b]52;c;${payload}\x07`);
  });

  it('uses a clipboard-capable tmux before OSC passthrough over SSH', async () => {
    const options = transports('linux', { SSH_TTY: '/dev/pts/0', TMUX: 'socket' }, command => {
      if (command.args[0] === 'show-options') return 'on\n';
      if (command.args[0] === 'info') return 'Ms: (string) clipboard-capable';
      return '';
    });
    await copyResponseToClipboard(markdown, options);

    expect(options.runCommand.mock.calls.map(([command]) => command.args)).toEqual([
      ['show-options', '-gv', 'set-clipboard'],
      ['info'],
      ['load-buffer', '-w', '-'],
    ]);
    expect(options.runCommand.mock.calls[2]?.[0].input).toBe(markdown);
    expect(options.writeTerminal).not.toHaveBeenCalled();
  });

  it('escapes the OSC sequence for tmux when direct forwarding is unavailable', async () => {
    const options = transports('linux', { SSH_CONNECTION: 'fixture', TMUX: 'socket' }, () => 'off');
    await copyResponseToClipboard(markdown, options);
    expect(options.runCommand).toHaveBeenCalledTimes(1);
    expect(options.writeTerminal).toHaveBeenCalledWith(
      `\x1bPtmux;\x1b\x1b]52;c;${Buffer.from(markdown, 'utf8').toString('base64')}\x07\x1b\\`
    );
  });

  it('checks the OSC capacity in UTF-8 bytes before transmitting', async () => {
    const options = transports('linux');
    await copyResponseToClipboard(`${'a'.repeat(99_997)}中`, options);
    expect(options.writeTerminal).toHaveBeenCalledTimes(1);
    await expect(copyResponseToClipboard(`${'a'.repeat(99_998)}中`, options)).rejects.toThrow(
      'OSC 52 payload too large (100001 bytes; max 100000)'
    );
    expect(options.writeTerminal).toHaveBeenCalledTimes(1);
  });

  it('reports when the terminal cannot accept the update', async () => {
    const options = transports('linux');
    options.writeTerminal.mockRejectedValueOnce(new Error('Terminal closed'));
    await expect(copyResponseToClipboard(markdown, options)).rejects.toThrow('Terminal closed');
  });

  it('keeps the clipboard untouched for an empty response', async () => {
    const options = transports('darwin');
    await expect(copyResponseToClipboard('', options)).rejects.toThrow('No agent response to copy');
    expect(options.runCommand).not.toHaveBeenCalled();
    expect(options.writeTerminal).not.toHaveBeenCalled();
  });
});
