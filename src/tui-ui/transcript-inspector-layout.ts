import { createTuiFrame, setFrameCursor, writeFrameText, type TuiFrame } from '../tui-core/frame';
import { sanitizeTerminalText, type TuiTheme } from '../tui-core/style';
import { segmentGraphemes } from '../runtime/composer/grapheme';
import stringWidth from 'string-width';
import { resolveTuiTheme } from './theme';
import type { ToolInspectorViewModel } from './transcript-inspector';

export function renderTranscriptInspectorFrame(
  view: ToolInspectorViewModel,
  options: { width: number; height: number; theme?: TuiTheme }
): TuiFrame {
  const frame = createTuiFrame(options.width, options.height);
  const theme = resolveTuiTheme(options.theme);
  const width = frame.width;
  const height = frame.height;
  writeFrameText(frame, 0, 0, truncateWidth(' Orion Code Tool Inspector', width), theme.heading);
  const search = view.searchQuery
    ? `search: ${sanitizeInlineIdentifier(view.searchQuery)}`
    : `Tab Thinking · ${view.entries.length} tools`;
  if (height > 1) writeFrameText(frame, 1, 1, truncateWidth(search, width - 1), theme.toolMeta);

  if (width < 60) {
    const listRows = compactListRows(height);
    renderList(frame, view, 2, listRows, width, theme);
    renderDetail(frame, view, 2 + listRows, Math.max(0, height - listRows - 3), 0, width, theme);
  } else {
    const listWidth = Math.max(24, Math.min(42, Math.floor(width * 0.36)));
    renderList(frame, view, 2, Math.max(0, height - 3), listWidth, theme);
    renderDetail(
      frame,
      view,
      2,
      Math.max(0, height - 3),
      listWidth + 1,
      width - listWidth - 1,
      theme
    );
  }

  const footer =
    width < 40
      ? ' q exit  j/k  ↵ detail'
      : ' q exit  j/k select  Enter/Space expand  / search  Ctrl+E all  [ export  v editor';
  if (height > 1)
    writeFrameText(frame, height - 1, 0, truncateWidth(footer, width), theme.statusText);
  setFrameCursor(frame, height - 1, Math.min(width - 1, footer.length), false);
  return frame;
}

function compactListRows(height: number): number {
  return Math.max(0, Math.min(6, Math.ceil((height - 4) / 3)));
}

export function toolInspectorMaxOffset(
  view: ToolInspectorViewModel,
  width: number,
  height: number
): number {
  if (!view.detail?.content) return 0;
  const listRows = width < 60 ? compactListRows(height) : 0;
  const messageRows =
    view.detail.loading || view.detail.nextOffsetBytes !== undefined || view.detail.error ? 1 : 0;
  const visible = Math.max(1, height - listRows - 4 - messageRows);
  return Math.max(0, view.detail.content.split('\n').length - visible);
}

function renderList(
  frame: TuiFrame,
  view: ToolInspectorViewModel,
  top: number,
  maxRows: number,
  width: number,
  theme: ReturnType<typeof resolveTuiTheme>
): void {
  if (maxRows < 1) return;
  if (view.entries.length === 0) {
    writeFrameText(
      frame,
      top,
      1,
      truncateWidth('No tool output recorded.', width - 1),
      theme.toolMeta
    );
    return;
  }
  const start = Math.max(0, Math.min(view.selectedIndex, view.entries.length - maxRows));
  for (let row = 0; row < maxRows && start + row < view.entries.length; row += 1) {
    const index = start + row;
    const entry = view.entries[index];
    const selected = index === view.selectedIndex;
    const marker = entry.state === 'success' ? '✓' : entry.state === 'error' ? '✗' : '-';
    const text = `${selected ? '›' : ' '} ${marker} #${entry.sequence} ${sanitizeInlineIdentifier(entry.toolName)}`;
    writeFrameText(
      frame,
      top + row,
      0,
      truncateWidth(text, Math.max(1, width - 1)),
      selected
        ? { ...theme.toolName, inverse: true }
        : entry.state === 'error'
          ? theme.toolError
          : theme.toolMeta
    );
  }
}

function renderDetail(
  frame: TuiFrame,
  view: ToolInspectorViewModel,
  top: number,
  maxRows: number,
  left: number,
  width: number,
  theme: ReturnType<typeof resolveTuiTheme>
): void {
  if (maxRows <= 0 || width <= 0) return;
  const entry = view.selected;
  if (!entry) return;
  const heading = ` ${sanitizeInlineIdentifier(entry.toolName)} · ${entry.artifactId ? formatBytes(entry.outputBytes) : 'summary only'}`;
  writeFrameText(frame, top, left, truncateWidth(heading, width), theme.toolName);
  const expanded = view.expandedCallIds.includes(entry.callId);
  const detail = view.detail;
  const body = !expanded
    ? (entry.summary ??
      (entry.artifactId ? 'Press Enter to expand detail.' : 'Full output unavailable.'))
    : detail?.content ||
      (detail?.loading ? 'Loading detail...' : (entry.summary ?? 'Press Enter to load detail.'));
  const lines = sanitizeTerminalText(body).split('\n');
  const footer =
    expanded &&
    (detail?.loading
      ? 'Loading detail...'
      : detail?.error
        ? `Detail error: ${detail.error}`
        : detail?.nextOffsetBytes !== undefined
          ? 'More available · PageDown'
          : undefined);
  const visibleLines = Math.max(0, maxRows - 1 - (footer ? 1 : 0));
  const detailOffset = expanded
    ? Math.min(view.detailOffset, Math.max(0, lines.length - visibleLines))
    : 0;
  for (let index = 0; index < visibleLines && detailOffset + index < lines.length; index += 1) {
    writeFrameText(
      frame,
      top + 1 + index,
      left + 1,
      truncateWidth(lines[detailOffset + index], Math.max(1, width - 2)),
      theme.toolMeta
    );
  }
  if (footer && maxRows > 1 && width > 1) {
    writeFrameText(
      frame,
      top + maxRows - 1,
      left + 1,
      truncateWidth(sanitizeTerminalText(footer).replace(/\n/gu, ' '), width - 1),
      theme.warning
    );
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function sanitizeInlineIdentifier(value: string): string {
  return sanitizeTerminalText(value, 2).replace(/\s+/gu, ' ').trim();
}

function truncateWidth(value: string, maxWidth: number): string {
  let output = '';
  let width = 0;
  for (const grapheme of segmentGraphemes(value)) {
    const nextWidth = stringWidth(grapheme.segment);
    if (width + nextWidth > maxWidth) break;
    output += grapheme.segment;
    width += nextWidth;
  }
  return output;
}
