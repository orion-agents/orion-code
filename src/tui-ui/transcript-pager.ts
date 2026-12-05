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

export interface ExplorationCounts {
  reads: number;
  searches: number;
  listings: number;
}

interface TranscriptPageOptions {
  head?: readonly TuiTranscriptRecord[];
  tail?: readonly TuiTranscriptRecord[];
  hasEarlier?: boolean;
  onVisibleRecord?: (record: TuiTranscriptRecord) => void;
  layoutExploration?: (counts: ExplorationCounts, width: number) => StyledRow[];
}

const explorationTools = new Map<string, keyof ExplorationCounts>([
  ['read_file', 'reads'],
  ['glob', 'searches'],
  ['grep', 'searches'],
  ['list_files', 'listings'],
]);

function completedExploration(record: TuiTranscriptRecord | undefined) {
  const activity = record?.toolActivity;
  if (
    !record?.finalized ||
    record.role !== 'tool' ||
    record.errorLayer ||
    activity?.state !== 'success' ||
    !activity.turnId ||
    activity.command ||
    activity.error
  ) {
    return undefined;
  }
  const kind = explorationTools.get(activity.name);
  return kind ? { kind, turnId: activity.turnId } : undefined;
}

/**
 * An application-owned viewport into semantic history. Following the tail is
 * explicit; while reading, the first visible row is anchored to its record.
 */
export class TranscriptPager {
  private anchor: TranscriptAnchor | 'start' | null = null;
  private pendingRows = 0;
  private pageRows = 1;
  private earlierAnchor?: TranscriptAnchor;

  get isFollowing(): boolean {
    return this.anchor === null;
  }

  get nearStart(): boolean {
    return this.earlierAnchor !== undefined;
  }

  /** Keep the visible passage when older records are about to be prepended. */
  keepEarlierAnchor(): void {
    if (this.earlierAnchor) this.anchor = this.earlierAnchor;
  }

  reset(): void {
    this.earlierAnchor = undefined;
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

  page(direction: -1 | 1, overlap = 1): void {
    this.scroll(direction * Math.max(1, this.pageRows - overlap));
  }

  halfPage(direction: -1 | 1): void {
    this.scroll(direction * Math.ceil(this.pageRows / 2));
  }

  rows(
    records: readonly TuiTranscriptRecord[],
    width: number,
    height: number,
    layout: LayoutRecord,
    options: TranscriptPageOptions = {}
  ): StyledRow[] {
    this.pageRows = height;
    const delta = this.pendingRows;
    this.pendingRows = 0;
    this.earlierAnchor = undefined;
    const history = new TranscriptRows(
      options.head ?? [],
      records,
      options.tail ?? [],
      width,
      layout,
      options.layoutExploration
    );
    if (height <= 0 || history.length === 0) return [];
    const { onVisibleRecord } = options;

    if (this.isFollowing && delta >= 0) {
      const end = history.seek(history.length - 1, -1);
      if (options.hasEarlier) this.rememberEarlierAnchor(history, history.move(end, 1 - height));
      return history.take(end, height, -1, onVisibleRecord).reverse();
    }
    const top =
      this.anchor === 'start'
        ? history.seek(0, 1)
        : this.anchor
          ? history.resolve(this.anchor)
          : history.move(history.seek(history.length - 1, -1), 1 - height);
    const next = history.move(top, delta);
    if (!top || !next) return [];

    const visible = history.take(next, height, 1, onVisibleRecord);
    if (delta > 0) {
      const end = history.move(next, visible.length - 1);
      if (end && !history.hasNext(end)) {
        this.last();
        if (options.hasEarlier) this.rememberEarlierAnchor(history, history.move(end, 1 - height));
        return history.take(end, height, -1, onVisibleRecord).reverse();
      }
    }
    if (options.hasEarlier) this.rememberEarlierAnchor(history, next);
    if (delta !== 0 && (top.index !== next.index || top.row !== next.row)) {
      this.anchor = history.anchor(next);
    } else if (this.anchor && this.anchor !== 'start') {
      const record = history.entry(top.index);
      this.anchor =
        record.id === this.anchor.id
          ? { ...this.anchor, ...top, width, revision: record.revision }
          : history.anchor(top);
    }
    return visible;
  }

  private rememberEarlierAnchor(history: TranscriptRows, top: RowPosition | undefined): void {
    if (!top) return;
    const pageUp = history.move(top, -this.pageRows);
    if (pageUp?.row === 0 && !history.seek(pageUp.index - 1, -1)) {
      this.earlierAnchor = history.anchor(top);
    }
  }
}

/** A lazy row cursor. Only records reached by the viewport or scroll are laid out. */
class TranscriptRows {
  private readonly cache = new Map<number, StyledRow[]>();

  constructor(
    private readonly head: readonly TuiTranscriptRecord[],
    private readonly records: readonly TuiTranscriptRecord[],
    private readonly tail: readonly TuiTranscriptRecord[],
    private readonly width: number,
    private readonly layout: LayoutRecord,
    private readonly layoutExploration?: TranscriptPageOptions['layoutExploration']
  ) {}

  get length(): number {
    return this.head.length + this.records.length + this.tail.length;
  }

  entry(index: number): TuiTranscriptRecord {
    if (index < this.head.length) return this.head[index];
    const offset = index - this.head.length;
    return offset < this.records.length
      ? this.records[offset]
      : this.tail[offset - this.records.length];
  }

  seek(index: number, direction: -1 | 1): RowPosition | undefined {
    for (let next = index; next >= 0 && next < this.length; next += direction) {
      const count = this.at(next).length;
      if (count) return { index: next, row: direction === 1 ? 0 : count - 1 };
    }
    return undefined;
  }

  resolve(anchor: TranscriptAnchor): RowPosition | undefined {
    let index = anchor.index;
    if (this.entry(index)?.id !== anchor.id) {
      let offset = 0;
      for (const records of [this.head, this.records, this.tail]) {
        index = records.findIndex(record => record.id === anchor.id);
        if (index >= 0) {
          index += offset;
          break;
        }
        offset += records.length;
      }
    }
    if (index < 0) {
      const neighbor = Math.min(anchor.index, this.length - 1);
      return this.seek(neighbor, 1) ?? this.seek(neighbor, -1);
    }
    const rows = this.at(index);
    if (!rows.length) return this.seek(index - 1, -1) ?? this.seek(index + 1, 1);
    if (anchor.width === this.width && anchor.revision === this.entry(index).revision) {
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
      id: this.entry(position.index).id,
      width: this.width,
      revision: this.entry(position.index).revision,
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

  take(
    start: RowPosition | undefined,
    count: number,
    direction: -1 | 1,
    onVisibleRecord?: TranscriptPageOptions['onVisibleRecord']
  ): StyledRow[] {
    const visible: StyledRow[] = [];
    let position = start;
    while (position && visible.length < count) {
      const { index, row } = position;
      const rows = this.at(index);
      onVisibleRecord?.(this.entry(index));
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
      rows = this.explorationRows(index) ?? this.layout(this.entry(index), this.width);
      this.cache.set(index, rows);
    }
    return rows;
  }

  /** Keep the first call as the visible anchor. Detail and replay still work on raw records. */
  private explorationRows(index: number): StyledRow[] | undefined {
    if (!this.layoutExploration) return undefined;
    const first = completedExploration(this.entry(index));
    if (!first) return undefined;
    if (index > 0 && completedExploration(this.entry(index - 1))?.turnId === first.turnId) {
      return [];
    }
    const counts: ExplorationCounts = { reads: 0, searches: 0, listings: 0 };
    counts[first.kind] = 1;
    let end = index + 1;
    for (; end < this.length; end += 1) {
      const next = completedExploration(this.entry(end));
      if (next?.turnId !== first.turnId) break;
      counts[next.kind] += 1;
    }
    return end > index + 1 ? this.layoutExploration(counts, this.width) : undefined;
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
