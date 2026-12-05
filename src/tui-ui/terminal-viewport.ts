import { EventEmitter } from 'node:events';
import {
  diffTuiFrames,
  renderStyledFrameRow,
  trimFrameRow,
  type TuiFrame,
} from '../tui-core/frame';
import {
  encodeStyleToSgr,
  sanitizeTerminalText,
  SGR_RESET,
  shouldSuppressColor,
  type StyledRow,
} from '../tui-core/style';
import {
  clearLine,
  cursorHide,
  cursorShow,
  disableAutoWrap,
  enableAutoWrap,
  moveTo,
} from '../tui-core/terminal-writer';

export type SurfaceOutputEvent = 'drain' | 'error' | 'close';

export interface SurfaceOutput {
  write(chunk: string | Uint8Array): boolean;
  on(event: SurfaceOutputEvent, listener: (error?: unknown) => void): this;
  off(event: SurfaceOutputEvent, listener: (error?: unknown) => void): this;
  readonly writable: boolean;
}

const SYNC_START = '\x1b[?2026h';
const SYNC_END = '\x1b[?2026l';
const ENTER_SCREEN = '\x1b[?1049h\x1b[?6l\x1b[r\x1b[?2004h\x1b[?1006h\x1b[?1000h';
const CLEAR_SCREEN = '\x1b[H\x1b[2J';
const ERASE_TO_LINE_END = '\x1b[K';

/** Restore terminal modes after both normal operation and a partial screen write. */
export const TERMINAL_RESTORE =
  `\x1b[?1000l\x1b[?1006l\x1b[?2004l${SYNC_END}\x1b[?1049l` +
  SGR_RESET +
  enableAutoWrap() +
  cursorShow();

interface PendingPaint {
  frame: TuiFrame;
  generation: number;
  completion: Promise<void>;
}

/**
 * Projects the app's current frame onto one alternate screen. The terminal
 * never owns interactive history. The primary screen is only used to replay
 * finalized rows once, after releasing our screen on exit.
 */
export class TerminalViewport {
  private phase: 'idle' | 'mounted' | 'suspended' | 'closed' = 'idle';
  private previous: TuiFrame | null = null;
  private generation = 0;
  private queue = Promise.resolve();
  private pendingPaint: PendingPaint | null = null;
  private failed = false;
  private readonly suppressColor = shouldSuppressColor();

  constructor(private readonly options: { output: SurfaceOutput }) {}

  mount(): Promise<void> {
    return this.lifecycle(async () => {
      if (this.phase === 'idle' && !this.failed) await this.enter();
    });
  }

  /** Invalidate immediately when the host resizes, including A → B → A bursts. */
  invalidate(): void {
    this.generation += 1;
    this.previous = null;
  }

  /** While a write is pending, keep only the latest frame before each lifecycle transition. */
  render(frame: TuiFrame): Promise<void> {
    if (this.pendingPaint) {
      this.pendingPaint.frame = frame;
      this.pendingPaint.generation = this.generation;
      return this.pendingPaint.completion;
    }

    const paint: PendingPaint = {
      frame,
      generation: this.generation,
      completion: this.enqueue(async () => {
        if (this.pendingPaint === paint) this.pendingPaint = null;
        if (this.phase !== 'mounted' || this.failed || paint.generation !== this.generation) return;
        const { frame, generation } = paint;
        await this.write(this.encodeFrame(frame));
        // The write may have waited for drain while the host resized.
        if (generation === this.generation) this.previous = frame;
      }),
    };
    this.pendingPaint = paint;
    return paint.completion;
  }

  async writeClipboardControl(sequence: string): Promise<void> {
    let delivered = false;
    await this.enqueue(async () => {
      if (this.phase !== 'mounted' || this.failed) return;
      await this.write(sequence);
      delivered = true;
    });
    if (!delivered) throw new Error('terminal clipboard is unavailable');
  }

  /** Wait for all writes enqueued before this call. Each operation reports its own errors. */
  whenIdle(): Promise<void> {
    return this.queue;
  }

  suspend(): Promise<void> {
    return this.lifecycle(async () => {
      if (this.phase !== 'mounted') return;
      await this.write(TERMINAL_RESTORE);
      this.phase = 'suspended';
      this.previous = null;
    });
  }

  restore(): Promise<void> {
    return this.lifecycle(async () => {
      if (this.phase === 'suspended' && !this.failed) await this.enter();
    });
  }

  unmount(history: StyledRow[] = []): Promise<void> {
    return this.lifecycle(async () => {
      const phase = this.phase;
      if (phase === 'closed') return;
      this.phase = 'closed';
      this.previous = null;
      if (phase === 'mounted') await this.write(TERMINAL_RESTORE);
      if (phase === 'idle' || this.failed || history.length === 0) return;

      // Start below the restored shell cursor. Explicit CRLF fences each
      // prewrapped row and cancels a pending wrap in the last column.
      const rows = history.map(row => this.encodeSpans(row));
      await this.write(`\r\n${rows.join('\r\n')}\r\n`);
    });
  }

  private async enter(): Promise<void> {
    this.phase = 'mounted';
    this.previous = null;
    await this.write(ENTER_SCREEN + SGR_RESET + cursorHide());
  }

  private lifecycle(operation: () => Promise<void>): Promise<void> {
    // A future frame belongs on the other side of this transition.
    this.pendingPaint = null;
    return this.enqueue(operation);
  }

  private enqueue(operation: () => Promise<void>): Promise<void> {
    const completion = this.queue.then(operation);
    this.queue = completion.catch(() => {
      this.failed = true;
    });
    return completion;
  }

  private encodeFrame(frame: TuiFrame): string {
    const diff = diffTuiFrames(this.previous, frame);
    if (!diff.cursorChanged && diff.changedRows.length === 0) return '';

    const geometryChanged =
      this.previous?.width !== frame.width || this.previous?.height !== frame.height;
    const chunks = [SYNC_START, cursorHide(), disableAutoWrap()];
    if (geometryChanged) chunks.push(SGR_RESET, CLEAR_SCREEN);
    for (const index of diff.changedRows) {
      const row = frame.rows[index];
      const printed = trimFrameRow(row);
      const background = this.suppressColor ? undefined : row[printed.length]?.style.background;
      if (geometryChanged && printed.length === 0 && !background) continue;
      chunks.push(moveTo(index, 0));
      if (!geometryChanged) chunks.push(clearLine());
      chunks.push(this.encodeSpans(renderStyledFrameRow(printed)));
      if (background) {
        chunks.push(encodeStyleToSgr({ background }, false), ERASE_TO_LINE_END, SGR_RESET);
      }
    }
    chunks.push(
      moveTo(frame.cursor.row, frame.cursor.column),
      enableAutoWrap(),
      frame.cursor.visible ? cursorShow() : cursorHide(),
      SYNC_END
    );
    return chunks.join('');
  }

  private encodeSpans(row: StyledRow): string {
    return row
      .map(({ text, style }) => {
        const sgr = style ? encodeStyleToSgr(style, this.suppressColor) : '';
        const literal = sanitizeTerminalText(text).replace(/\n/gu, '');
        return sgr ? `${sgr}${literal}${SGR_RESET}` : literal;
      })
      .join('');
  }

  private write(chunk: string): Promise<void> {
    if (!chunk) return Promise.resolve();
    const { output } = this.options;
    if (!output.writable) return Promise.reject(new Error('terminal output is not writable'));

    return new Promise((resolve, reject) => {
      const settle = (error?: Error): void => {
        output.off('drain', onDrain);
        output.off('error', onError);
        output.off('close', onClose);
        if (error) reject(error);
        else resolve();
      };
      const onDrain = (): void => (output.writable ? settle() : onClose());
      const onError = (error?: unknown): void => {
        settle(
          error instanceof Error ? error : new Error(String(error ?? 'terminal output error'))
        );
      };
      const onClose = (): void => settle(new Error('terminal output closed before drain'));
      output.on('drain', onDrain);
      output.on('error', onError);
      output.on('close', onClose);
      try {
        if (output.write(chunk) !== false) settle();
        else if (!output.writable) onClose();
      } catch (error) {
        onError(error);
      }
    });
  }
}

/** In-memory output stream for inspecting the terminal protocol in tests. */
export class MemoryOutput extends EventEmitter implements SurfaceOutput {
  chunks: string[] = [];
  writable = true;

  write(chunk: string | Uint8Array): boolean {
    this.chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return true;
  }

  text(): string {
    return this.chunks.join('');
  }
}
