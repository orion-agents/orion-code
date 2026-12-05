import type { StyledRow } from '../tui-core/style';
import type { TuiTranscriptRecord } from './state';

interface RowPosition {
  index: number;
  row: number;
}

interface TranscriptAnchor extends RowPosition {
  id: string;
  width: number;
  revision: number;
  textOffset: number;
}

type LayoutRecord = (record: TuiTranscriptRecord, width: number) => StyledRow[];

/**
 * An application-owned viewport into semantic history. Following the tail is
 * explicit; while reading, the first visible row is anchored to its record.
 */
export class TranscriptPager {
  private anchor: TranscriptAnchor | 'start' | null = null;
  private pendingRows = 0;
  private pageRows = 1;

  get isFollowing(): boolean {
    return this.anchor === null;
  }

  reset(): void {
    this.last();
  }

  first(): void {
    this.anchor = 'start';
    this.pendingRows = 0;
  }

  last(): void {
    this.anchor = null;
    this.pendingRows = 0;
  }

  scroll(deltaRows: number): void {
    this.pendingRows += Math.trunc(deltaRows);
  }

  page(direction: -1 | 1): void {
    this.scroll(direction * Math.max(1, this.pageRows - 1));
  }

  rows(
    records: readonly TuiTranscriptRecord[],
    width: number,
    height: number,
    layout: LayoutRecord
  ): StyledRow[] {
    this.pageRows = height;
    const delta = this.pendingRows;
    this.pendingRows = 0;
    if (height <= 0 || records.length === 0) return [];

    const history = new TranscriptRows(records, width, layout);

    if (this.isFollowing && delta >= 0) return history.lastPage(height);
    const top =
      this.anchor === 'start'
        ? history.seek(0, 1)
        : this.anchor
          ? history.resolve(this.anchor)
          : history.move(history.seek(records.length - 1, -1), 1 - height);
    const next = history.move(top, delta);
    if (!top || !next) return [];

    const visible = history.take(next, height, 1);
    if (delta > 0) {
      const end = history.move(next, visible.length - 1);
      if (end && !history.hasNext(end)) {
        this.last();
        return history.take(end, height, -1).reverse();
      }
    }
    if (delta !== 0 && (top.index !== next.index || top.row !== next.row)) {
      this.anchor = history.anchor(next);
    } else if (this.anchor && this.anchor !== 'start') {
      const record = records[top.index];
      this.anchor =
        record.id === this.anchor.id
          ? { ...this.anchor, ...top, width, revision: record.revision }
          : history.anchor(top);
    }
    return visible;
  }
}

/** A lazy row cursor. Only records reached by the viewport or scroll are laid out. */
class TranscriptRows {
  private readonly cache = new Map<number, StyledRow[]>();

  constructor(
    private readonly records: readonly TuiTranscriptRecord[],
    private readonly width: number,
    private readonly layout: LayoutRecord
  ) {}

  seek(index: number, direction: -1 | 1): RowPosition | undefined {
    for (let next = index; next >= 0 && next < this.records.length; next += direction) {
      const count = this.at(next).length;
      if (count) return { index: next, row: direction === 1 ? 0 : count - 1 };
    }
    return undefined;
  }

  resolve(anchor: TranscriptAnchor): RowPosition | undefined {
    const index =
      this.records[anchor.index]?.id === anchor.id
        ? anchor.index
        : this.records.findIndex(record => record.id === anchor.id);
    if (index < 0) {
      const neighbor = Math.min(anchor.index, this.records.length - 1);
      return this.seek(neighbor, 1) ?? this.seek(neighbor, -1);
    }
    const rows = this.at(index);
    if (!rows.length) return this.seek(index - 1, -1) ?? this.seek(index + 1, 1);
    if (anchor.width === this.width && anchor.revision === this.records[index].revision) {
      return { index, row: Math.min(anchor.row, rows.length - 1) };
    }

    // Retain a text offset through successive reflows and appended stream
    // deltas. A space consumed by wrapping must not move the reading anchor.
    let remaining = anchor.textOffset;
    let row = 0;
    while (row < rows.length - 1) {
      const length = rowTextLength(rows[row]);
      if (remaining < length) break;
      remaining -= length;
      row += 1;
    }
    return { index, row };
  }

  anchor(position: RowPosition): TranscriptAnchor {
    const rows = this.at(position.index);
    let textOffset = 0;
    for (let row = 0; row < position.row; row += 1) {
      textOffset += rowTextLength(rows[row]);
    }
    return {
      ...position,
      id: this.records[position.index].id,
      width: this.width,
      revision: this.records[position.index].revision,
      textOffset,
    };
  }

  move(start: RowPosition | undefined, delta: number): RowPosition | undefined {
    if (!start || delta === 0) return start;
    const direction = delta < 0 ? -1 : 1;
    let remaining = Math.abs(delta);
    let position = start;
    while (remaining > 0) {
      const { index, row } = position;
      const edge = direction === -1 ? 0 : this.at(index).length - 1;
      const available = Math.abs(edge - row);
      if (remaining <= available) return { index, row: row + remaining * direction };

      const next = this.seek(index + direction, direction);
      if (!next) return { index, row: edge };
      position = next;
      remaining -= available + 1;
    }
    return position;
  }

  hasNext(position: RowPosition): boolean {
    return (
      position.row + 1 < this.at(position.index).length ||
      this.seek(position.index + 1, 1) !== undefined
    );
  }

  lastPage(height: number): StyledRow[] {
    return this.take(this.seek(this.records.length - 1, -1), height, -1).reverse();
  }

  take(start: RowPosition | undefined, count: number, direction: -1 | 1): StyledRow[] {
    const visible: StyledRow[] = [];
    let position = start;
    while (position && visible.length < count) {
      const { index, row } = position;
      const rows = this.at(index);
      for (
        let offset = row;
        offset >= 0 && offset < rows.length && visible.length < count;
        offset += direction
      ) {
        visible.push(rows[offset]);
      }
      if (visible.length < count) position = this.seek(index + direction, direction);
    }
    return visible;
  }

  private at(index: number): StyledRow[] {
    let rows = this.cache.get(index);
    if (!rows) {
      rows = this.layout(this.records[index], this.width);
      this.cache.set(index, rows);
    }
    return rows;
  }
}

function rowTextLength(row: StyledRow): number {
  return Math.max(
    1,
    row
      .map(span => span.text)
      .join('')
      .replace(/\s/gu, '').length
  );
}
