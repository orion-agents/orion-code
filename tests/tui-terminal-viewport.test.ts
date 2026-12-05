import { once } from 'node:events';
import { Terminal } from '@xterm/headless';
import {
  createTuiFrame,
  setFrameCursor,
  writeFrameText,
  type TuiFrame,
} from '../src/tui-core/frame';
import { MemoryOutput, TERMINAL_RESTORE, TerminalViewport } from '../src/tui-ui/terminal-viewport';

const ENTER_ALTERNATE = '\x1b[?1049h';
const FULL_REPAINT = '\x1b[2J';

function makeFrame(width: number, height: number, text: string): TuiFrame {
  const frame = createTuiFrame(width, height);
  writeFrameText(frame, 0, 0, text);
  setFrameCursor(frame, height - 1, Math.min(2, width - 1));
  return frame;
}

function writeTerminal(terminal: Terminal, text: string): Promise<void> {
  return new Promise(resolve => terminal.write(text, resolve));
}

function contents(terminal: Terminal): string {
  const buffer = terminal.buffer.active;
  return Array.from({ length: buffer.length }, (_, index) =>
    buffer.getLine(index)?.translateToString(true)
  ).join('\n');
}

class TerminalOutput extends MemoryOutput {
  constructor(private readonly terminal: Terminal) {
    super();
  }

  override write(chunk: string | Uint8Array): boolean {
    super.write(chunk);
    this.terminal.write(chunk, () => this.emit('drain'));
    return false;
  }
}

class BlockingOutput extends MemoryOutput {
  blockNext = false;

  override write(chunk: string | Uint8Array): boolean {
    super.write(chunk);
    if (this.blockNext) {
      this.blockNext = false;
      this.emit('blocked');
      return false;
    }
    return true;
  }
}

describe('TUI terminal viewport', () => {
  it('replaces volatile frames through wide–tiny–wide resize and preserves shell history', async () => {
    const terminal = new Terminal({ cols: 54, rows: 14, scrollback: 100, allowProposedApi: true });
    const output = new TerminalOutput(terminal);
    const viewport = new TerminalViewport({ output });
    try {
      await writeTerminal(terminal, 'PREVIOUS SHELL OUTPUT\r\n' + 'old row\r\n'.repeat(20));
      await viewport.mount();
      await viewport.render(makeFrame(54, 14, 'Working and old Thinking preview'));
      expect(terminal.buffer.active.type).toBe('alternate');
      expect(contents(terminal)).toContain('old Thinking preview');
      expect(contents(terminal)).not.toContain('PREVIOUS SHELL OUTPUT');
      expect(terminal.modes).toMatchObject({
        bracketedPasteMode: true,
        mouseTrackingMode: 'vt200',
      });

      terminal.resize(10, 4);
      viewport.invalidate();
      await viewport.render(makeFrame(10, 4, '思考中'));
      expect(contents(terminal)).toContain('思考中');
      expect(contents(terminal)).not.toContain('Working');
      expect(terminal.buffer.active).toMatchObject({ cursorX: 2, cursorY: 3, baseY: 0 });

      terminal.resize(54, 14);
      viewport.invalidate();
      await viewport.render(makeFrame(54, 14, 'The finalized response'));
      expect(contents(terminal)).not.toContain('思考中');
      expect(terminal.buffer.active).toMatchObject({ cursorX: 2, cursorY: 13, baseY: 0 });

      const finalized = [[{ text: 'FINAL\x1b[3J\r\n RESPONSE', style: {} }]];
      await viewport.unmount(finalized);
      await viewport.unmount(finalized);
      expect(terminal.buffer.active.type).toBe('normal');
      expect(contents(terminal)).toContain('PREVIOUS SHELL OUTPUT');
      expect(contents(terminal).match(/FINAL RESPONSE/gu)).toHaveLength(1);
      expect(contents(terminal)).not.toMatch(/Working|Thinking preview|思考中/gu);
      expect(terminal.modes).toMatchObject({
        bracketedPasteMode: false,
        mouseTrackingMode: 'none',
        wraparoundMode: true,
      });
      expect(output.text()).not.toContain('\x1b[3J');
    } finally {
      terminal.dispose();
    }
  });

  it('only paints changed rows and preserves styled suffix and hardware cursor', async () => {
    const env: NodeJS.ProcessEnv = { ...process.env, FORCE_COLOR: '1' };
    delete env.NO_COLOR;
    const replacement = jest.replaceProperty(process, 'env', env);
    const terminal = new Terminal({ cols: 24, rows: 4, allowProposedApi: true });
    const output = new TerminalOutput(terminal);
    const viewport = new TerminalViewport({ output });
    const background = { kind: 'indexed', value: 21 } as const;
    const composer = { background };
    try {
      await viewport.mount();
      const frame = makeFrame(24, 4, 'Finalized');
      writeFrameText(frame, 3, 0, '› WIDE DRAFT'.padEnd(24, ' '), composer);
      await viewport.render(frame);

      const index = output.chunks.length;
      const next = makeFrame(24, 4, 'Finalized');
      writeFrameText(next, 1, 0, 'Running');
      writeFrameText(next, 3, 0, '› WIDE DRAFT'.padEnd(24, ' '), composer);
      await viewport.render(next);
      const diff = output.chunks.slice(index).join('');
      expect(diff).not.toContain(FULL_REPAINT);
      expect(diff).not.toContain('WIDE DRAFT');
      expect(diff).toContain('Running');
      expect(terminal.buffer.active).toMatchObject({ cursorY: 3, cursorX: 2 });
      expect(terminal.buffer.active.getLine(3)?.getCell(23)?.getBgColor()).toBe(21);
      await viewport.unmount();
    } finally {
      terminal.dispose();
      replacement.restore();
    }
  });

  it('coalesces blocked paints and invalidates a resize that returns to the same size', async () => {
    const output = new BlockingOutput();
    const viewport = new TerminalViewport({ output });
    await viewport.mount();

    output.blockNext = true;
    const blocked = once(output, 'blocked');
    const first = viewport.render(makeFrame(80, 24, 'in-flight frame'));
    await blocked;
    const earlier = viewport.render(makeFrame(80, 24, 'no longer current'));
    viewport.invalidate();
    const narrow = viewport.render(makeFrame(24, 10, 'intermediate geometry'));
    viewport.invalidate();
    const latest = viewport.render(makeFrame(80, 24, 'resize completed'));
    expect(latest).toBe(narrow);
    expect(narrow).toBe(earlier);
    output.emit('drain');

    await Promise.all([first, earlier, narrow, latest, viewport.whenIdle()]);
    expect(output.chunks.filter(chunk => chunk.includes(FULL_REPAINT))).toHaveLength(2);
    expect(output.text()).toContain('resize completed');
    expect(output.text()).not.toMatch(/no longer current|intermediate geometry/gu);
  });

  it('serializes terminal handoff around editor output and repaints from current state', async () => {
    const terminal = new Terminal({ cols: 54, rows: 14, allowProposedApi: true });
    const output = new TerminalOutput(terminal);
    const viewport = new TerminalViewport({ output });
    try {
      await viewport.mount();
      const before = viewport.render(makeFrame(54, 14, 'Before editor'));
      const suspend = viewport.suspend();
      const stale = viewport.render(makeFrame(54, 14, 'Stale during editor'));
      await Promise.all([before, suspend, stale]);
      expect(terminal.buffer.active.type).toBe('normal');
      await writeTerminal(terminal, 'EXTERNAL EDITOR OUTPUT');
      const restore = viewport.restore();
      const after = viewport.render(makeFrame(54, 14, 'After editor'));
      await Promise.all([restore, after]);
      expect(terminal.buffer.active.type).toBe('alternate');
      expect(contents(terminal)).toContain('After editor');
      expect(output.text()).not.toContain('Stale during editor');
      await viewport.unmount();
      expect(contents(terminal)).toContain('EXTERNAL EDITOR OUTPUT');
      expect(contents(terminal)).not.toContain('Before editor');
      expect(output.chunks.filter(chunk => chunk.includes(ENTER_ALTERNATE))).toHaveLength(2);
    } finally {
      terminal.dispose();
    }
  });

  it('serializes clipboard output and leaves the viewport usable after an editor handoff', async () => {
    const output = new MemoryOutput();
    const viewport = new TerminalViewport({ output });
    const control = '\x1b]52;c;T3Jpb24=\x07';
    await viewport.mount();
    const paint = viewport.render(makeFrame(80, 24, 'chat frame'));
    const copy = viewport.writeClipboardControl(control);
    await Promise.all([paint, copy]);
    expect(output.text().indexOf(control)).toBeGreaterThan(output.text().indexOf('chat frame'));
    await viewport.suspend();
    await expect(viewport.writeClipboardControl(control)).rejects.toThrow(
      'terminal clipboard is unavailable'
    );
    await viewport.restore();
    await viewport.render(makeFrame(80, 24, 'restored frame'));
    await viewport.writeClipboardControl(control);
    expect(output.text()).toContain('restored frame');
    expect(output.chunks.filter(chunk => chunk === control)).toHaveLength(2);
    await viewport.unmount();
  });

  it('stops failed paints and still releases terminal ownership without replaying history', async () => {
    const output = new BlockingOutput();
    const viewport = new TerminalViewport({ output });
    await viewport.mount();

    output.blockNext = true;
    const blocked = once(output, 'blocked');
    const badPaint = viewport.render(makeFrame(54, 14, 'failing'));
    const rejection = expect(badPaint).rejects.toThrow('terminal write rejected');
    await blocked;
    const pendingPaint = viewport.render(makeFrame(54, 14, 'should not paint on a failed stream'));
    output.emit('error', new Error('terminal write rejected'));
    await Promise.all([rejection, pendingPaint]);
    await viewport.unmount([[{ text: 'should not replay', style: {} }]]);

    expect(output.chunks.at(-1)).toBe(TERMINAL_RESTORE);
    expect(output.text()).not.toContain('should not');
    expect(output.listenerCount('drain')).toBe(0);
    expect(output.listenerCount('error')).toBe(0);
    expect(output.listenerCount('close')).toBe(0);
  });
});
