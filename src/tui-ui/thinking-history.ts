import { layoutRichText } from '../runtime/rich-text/layout';
import { createTuiFrame, setFrameCursor, writeFrameText, type TuiFrame } from '../tui-core/frame';
import type { TuiInputEvent, TuiKey } from '../tui-core/input-parser';
import { sanitizeTerminalText, type StyledRow } from '../tui-core/style';
import type { TuiTranscriptRecord } from './state';
import type { ResolvedTuiTheme } from './theme';
import { recordedThinking, truncateText, writeStyledRowToFrame } from './transcript-layout';

interface ThinkingItem {
  record: TuiTranscriptRecord;
  prompt: string;
}

interface HistoryGeometry {
  width: number;
  height: number;
  theme: ResolvedTuiTheme;
}

const HISTORY_KEYS: Readonly<Partial<Record<string, TuiKey>>> = {
  j: 'down',
  k: 'up',
  g: 'home',
  G: 'end',
  ' ': 'enter',
};

/** Retain the Thinking records the visible transcript releases after committing to scrollback. */
export class ThinkingHistory {
  private readonly committed: ThinkingItem[] = [];
  private committedPrompt = '';
  private selectedId?: string;
  private readonly expanded = new Set<string>();
  private scrollTop = 0;
  private wrapCache?: {
    record: TuiTranscriptRecord;
    width: number;
    theme: ResolvedTuiTheme;
    rows: StyledRow[];
  };

  retain(records: readonly TuiTranscriptRecord[]): void {
    this.committedPrompt = collectThinking(records, this.committedPrompt, this.committed);
  }

  resetSelection(): void {
    this.selectedId = undefined;
    this.expanded.clear();
    this.scrollTop = 0;
    this.wrapCache = undefined;
  }

  reset(): void {
    this.committed.length = 0;
    this.committedPrompt = '';
    this.resetSelection();
  }

  handle(
    event: TuiInputEvent,
    pending: readonly TuiTranscriptRecord[],
    geometry: HistoryGeometry
  ): boolean {
    const key =
      event.type === 'key'
        ? event.key
        : event.type === 'text'
          ? HISTORY_KEYS[event.value]
          : undefined;
    const view = this.view(pending, geometry);
    const item = view.items[view.index];
    if (!item) return false;

    const { index, items } = view;
    switch (key) {
      case 'up':
      case 'down':
      case 'home':
      case 'end': {
        let next = index;
        if (key === 'home') next = 0;
        if (key === 'end') next = items.length - 1;
        if (key === 'up') next = Math.max(0, index - 1);
        if (key === 'down') next = Math.min(items.length - 1, index + 1);
        this.selectedId = items[next].record.id;
        if (next !== index) this.scrollTop = 0;
        return true;
      }
      case 'enter':
      case 'left':
      case 'right':
        this.selectedId = item.record.id;
        if (key === 'left' || (key === 'enter' && this.expanded.has(this.selectedId))) {
          this.expanded.delete(this.selectedId);
          this.wrapCache = undefined;
        } else {
          this.expanded.add(this.selectedId);
        }
        this.scrollTop = 0;
        return true;
      case 'pageup':
      case 'pagedown':
      case 'ctrl+u':
      case 'ctrl+d': {
        const direction = key === 'pageup' || key === 'ctrl+u' ? -1 : 1;
        const step = Math.max(1, view.bodyHeight - 1);
        this.scrollTop = Math.max(0, Math.min(view.maxScroll, view.top + direction * step));
        return true;
      }
      default:
        return key === 'ctrl+l';
    }
  }

  render(pending: readonly TuiTranscriptRecord[], geometry: HistoryGeometry): TuiFrame {
    const frame = createTuiFrame(geometry.width, geometry.height);
    const { width, height } = frame;
    const { theme } = geometry;
    const { items, index, listHeight, bodyHeight, rows, top } = this.view(pending, {
      ...geometry,
      width,
      height,
    });
    const draw = (row: number, text: string, style = theme.toolMeta): void => {
      if (row < height) writeFrameText(frame, row, 0, truncateText(text, width), style);
    };
    draw(0, ' Orion Code Thinking', theme.heading);
    draw(1, ' Tab Tools · ↑↓ Select');

    const first = Math.max(0, Math.min(index, items.length - listHeight));
    for (let offset = 0; offset < listHeight; offset += 1) {
      const position = first + offset;
      const { record, prompt } = items[position];
      const selected = position === index;
      const disclosure = this.expanded.has(record.id) ? '▾' : '▸';
      draw(
        2 + offset,
        `${selected ? '›' : ' '} ${disclosure} #${position + 1}  ${prompt || 'Thinking'}`,
        selected ? { ...theme.toolName, inverse: true } : theme.toolMeta
      );
    }
    if (items.length === 0) {
      if (height > 3) draw(2, ' No Thinking recorded.');
    } else if (bodyHeight > 0) {
      const item = items[index];
      const detailTop = 2 + listHeight;
      const expanded = this.expanded.has(item.record.id);
      const position =
        rows.length > bodyHeight
          ? `  ${top + 1}–${Math.min(top + bodyHeight, rows.length)}/${rows.length}`
          : '';
      draw(
        detailTop,
        ` ${expanded ? '▾' : '▸'} Thinking #${index + 1}${item.record.finalized ? '' : ' · Live'}${position}`,
        theme.heading
      );
      for (const [offset, row] of rows.slice(top, top + bodyHeight).entries()) {
        writeStyledRowToFrame(frame, detailTop + 1 + offset, row);
      }
    }

    if (height > 2) {
      draw(
        height - 1,
        width < 42 ? ' q exit · ↵ fold · Pg↑/↓' : ' Esc exit · Enter expand/collapse · PgUp/PgDn',
        theme.statusText
      );
    }
    setFrameCursor(frame, 0, 0, false);
    return frame;
  }

  private view(pending: readonly TuiTranscriptRecord[], geometry: HistoryGeometry) {
    const active: ThinkingItem[] = [];
    collectThinking(pending, this.committedPrompt, active);
    const items = active.length > 0 ? [...this.committed, ...active] : this.committed;
    const selection = this.selectedId
      ? items.findIndex(item => item.record.id === this.selectedId)
      : -1;
    const index = selection < 0 ? items.length - 1 : selection;
    const record = items[index]?.record;
    const listHeight = Math.min(
      items.length,
      4,
      Math.max(0, Math.floor((geometry.height - 3) / 3))
    );
    const bodyHeight = Math.max(0, geometry.height - 4 - listHeight);
    const rows = record && this.expanded.has(record.id) ? this.wrap(record, geometry) : [];
    const maxScroll = Math.max(0, rows.length - bodyHeight);
    return {
      items,
      index,
      listHeight,
      bodyHeight,
      rows,
      maxScroll,
      top: Math.min(this.scrollTop, maxScroll),
    };
  }

  private wrap(record: TuiTranscriptRecord, { width, theme }: HistoryGeometry): StyledRow[] {
    const cached = this.wrapCache;
    if (cached?.record === record && cached.width === width && cached.theme === theme) {
      return cached.rows;
    }
    const content = sanitizeTerminalText(recordedThinking(record) ?? '');
    const rows = layoutRichText(
      { blocks: [{ type: 'paragraph', spans: [{ text: content }] }] },
      { width, indent: width > 2 ? 1 : 0, theme: () => theme.toolMeta }
    );
    this.wrapCache = { record, width, theme, rows };
    return rows;
  }
}

function collectThinking(
  records: readonly TuiTranscriptRecord[],
  previousPrompt: string,
  items: ThinkingItem[]
): string {
  let prompt = previousPrompt;
  for (const record of records) {
    if (record.role === 'user') {
      prompt = sanitizeTerminalText(record.content.slice(0, 160)).replace(/\s+/gu, ' ').trim();
    } else if (recordedThinking(record)) {
      items.push({ record, prompt });
    }
  }
  return prompt;
}
