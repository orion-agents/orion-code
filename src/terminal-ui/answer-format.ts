import { layoutRichText } from '../runtime/rich-text/layout';
import { parseRichText } from '../runtime/rich-text/markdown-parser';
import { DEFAULT_THEME, encodeStyleToSgr, SGR_RESET } from '../tui-core/style';

const MAX_BLOCK_LENGTH = 16_384;
const TABLE_ROW = /^ {0,3}\|/u;
const HEADING = /^ {0,3}#{1,6}(?:[ \t]|$)/u;
const FENCE = /^ {0,3}(`{3,}|~{3,})/u;

/** Stream unformatted text immediately and commit formatted Markdown at block boundaries. */
export class TerminalAnswerFormatter {
  private pending = '';
  private block = '';
  private table = false;
  private fence = '';
  private plainLine = false;

  push(delta: string, finalized: boolean, width: number): string {
    this.pending += delta;
    let visible = '';
    let newline = this.pending.indexOf('\n');
    while (newline >= 0) {
      visible += this.pushLine(this.pending.slice(0, newline + 1), width);
      this.pending = this.pending.slice(newline + 1);
      newline = this.pending.indexOf('\n');
    }
    if (finalized) {
      if (this.pending) visible += this.pushLine(this.pending + '\n', width);
      this.pending = '';
      return visible + this.commitBlock(width);
    }

    if (this.block.length + this.pending.length > MAX_BLOCK_LENGTH) {
      visible += this.block + this.pending;
      this.resetBlock();
      this.pending = '';
      this.plainLine = true;
    } else if (
      !this.block &&
      this.pending &&
      (this.plainLine || !/^ {0,3}(?:[\s#`~|]|$)/u.test(this.pending))
    ) {
      visible += this.pending;
      this.pending = '';
      this.plainLine = true;
    }
    return visible;
  }

  private pushLine(line: string, width: number): string {
    if (this.plainLine) {
      this.plainLine = false;
      return line;
    }
    if (this.fence) {
      const marker = FENCE.exec(line)?.[1];
      this.block += line;
      if (marker?.startsWith(this.fence) && line.trim() === marker) {
        return this.commitBlock(width);
      }
      return this.block.length > MAX_BLOCK_LENGTH ? this.flushRawBlock() : '';
    }
    if (TABLE_ROW.test(line)) {
      this.table = true;
      this.block += line;
      return this.block.length > MAX_BLOCK_LENGTH ? this.flushRawBlock() : '';
    }
    const prefix = this.commitBlock(width);
    const marker = FENCE.exec(line)?.[1];
    if (marker) {
      this.fence = marker;
      this.block = line;
      return prefix;
    }
    return prefix + (HEADING.test(line) ? formatMarkdownBlock(line, 'heading', width) : line);
  }

  private commitBlock(width: number): string {
    if (!this.block) return '';
    const output = formatMarkdownBlock(this.block, this.table ? 'table' : 'code', width);
    this.resetBlock();
    return output;
  }

  private flushRawBlock(): string {
    const output = this.block;
    this.resetBlock();
    return output;
  }

  private resetBlock(): void {
    this.block = '';
    this.table = false;
    this.fence = '';
  }
}

function formatMarkdownBlock(
  raw: string,
  kind: 'heading' | 'table' | 'code',
  width: number
): string {
  const document = parseRichText(raw);
  const block = document.blocks[0];
  if (
    document.blocks.length !== 1 ||
    !block ||
    (block.type !== kind && !(kind === 'code' && block.type === 'diff'))
  ) {
    return raw;
  }
  const rows = layoutRichText(document, {
    width,
    theme: token => DEFAULT_THEME[token] ?? DEFAULT_THEME.assistantText,
  });
  if (!rows.length) return raw;
  return (
    rows
      .map(row =>
        row
          .map(({ text, style }) => {
            const sgr = encodeStyleToSgr(style);
            return sgr ? sgr + text + SGR_RESET : text;
          })
          .join('')
      )
      .join('\n') + '\n'
  );
}
