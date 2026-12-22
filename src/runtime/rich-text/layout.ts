/** Pure rich-text layout: structured Markdown blocks to terminal-safe styled rows. */

import stringWidth from 'string-width';
import { segmentGraphemes } from '../composer/grapheme';
import {
  type DiffLine,
  type RichTextBlock,
  type RichTextDocument,
  type RichTextSpan,
  type RichTextThemeResolver,
} from './types';
import { styleKey, type StyledRow, type StyledSpan, type TuiStyle } from '../../tui-core/style';

export interface RichTextLayoutOptions {
  width: number;
  theme: RichTextThemeResolver;
  /** Left indentation for the content (continuation alignment). */
  indent?: number;
  /** Preserve logical lines for native soft wrapping in terminal scrollback. */
  nativeWrap?: boolean;
}

interface StyledUnit {
  text: string;
  style: TuiStyle;
  width: number;
}

type WrapMode = 'hard' | 'word' | 'code';

/** Fit visual rows to the width unless the terminal owns wrapping. */
export function layoutRichText(doc: RichTextDocument, options: RichTextLayoutOptions): StyledRow[] {
  const width = normalizeWidth(options.width);
  const indent = normalizeIndent(options.indent ?? 0, width);
  const rows: StyledRow[] = [];
  for (const block of doc.blocks) {
    const blockRows = layoutBlock(block, width, options.theme, indent, options.nativeWrap ?? false);
    if (blockRows.length === 0) continue;
    if (rows.length > 0) rows.push([]);
    for (const row of blockRows) rows.push(row);
  }
  return rows;
}

function layoutBlock(
  block: RichTextBlock,
  width: number,
  theme: RichTextThemeResolver,
  indent: number,
  nativeWrap: boolean
): StyledRow[] {
  switch (block.type) {
    case 'paragraph':
      return layoutInline(block.spans, width, theme, theme('assistantText'), indent, nativeWrap);
    case 'heading':
      return layoutInline(block.spans, width, theme, theme('heading'), indent, nativeWrap);
    case 'list':
      return layoutList(block, width, theme, indent, nativeWrap);
    case 'quote':
      return layoutQuote(block, width, theme, indent, nativeWrap);
    case 'code':
      return layoutCode(block.lines, width, theme, indent, nativeWrap, block.language);
    case 'diff':
      return layoutDiff(block.lines, width, theme, indent, nativeWrap);
    case 'table':
      return layoutTable(block, width, theme, indent);
    case 'rule': {
      const available = Math.max(1, width - indent);
      return [
        [
          { text: ' '.repeat(indent), style: theme('muted') },
          { text: '─'.repeat(available), style: theme('muted') },
        ],
      ];
    }
  }
}

function layoutInline(
  spans: RichTextSpan[],
  width: number,
  theme: RichTextThemeResolver,
  baseStyle: TuiStyle,
  indent: number,
  nativeWrap = false
): StyledRow[] {
  const prefix: StyledRow = indent > 0 ? [{ text: ' '.repeat(indent), style: baseStyle }] : [];
  const styled = spans.map(span => ({
    text: span.text,
    style: resolveSpanStyle(span, baseStyle, theme),
  }));
  return layoutPrefixedSpans(styled, width, prefix, prefix, 'word', nativeWrap);
}

function layoutList(
  block: Extract<RichTextBlock, { type: 'list' }>,
  width: number,
  theme: RichTextThemeResolver,
  indent: number,
  nativeWrap: boolean
): StyledRow[] {
  const rows: StyledRow[] = [];

  block.items.forEach(({ blocks, checked }, itemIndex) => {
    const bullet = block.ordered ? `${itemIndex + 1}. ` : '- ';
    const marker = checked === undefined ? bullet : bullet + (checked ? '[x] ' : '[ ] ');
    const markerIndent = normalizeIndent(indent, width);
    const prefixStyle = theme('muted');
    const firstPrefix: StyledRow = [
      { text: ' '.repeat(markerIndent), style: prefixStyle },
      { text: marker, style: prefixStyle },
    ];
    const continuationPrefix: StyledRow = [
      { text: ' '.repeat(markerIndent + stringWidth(marker)), style: prefixStyle },
    ];

    if (blocks.length === 0 && checked !== undefined) rows.push(clampRow(firstPrefix, width));

    blocks.forEach((subBlock, blockIndex) => {
      if (blockIndex === 0 && (subBlock.type === 'paragraph' || subBlock.type === 'heading')) {
        const base = subBlock.type === 'heading' ? theme('heading') : theme('assistantText');
        const styled = subBlock.spans.map(span => ({
          text: span.text,
          style: resolveSpanStyle(span, base, theme),
        }));
        rows.push(
          ...layoutPrefixedSpans(styled, width, firstPrefix, continuationPrefix, 'word', nativeWrap)
        );
        return;
      }

      if (blockIndex === 0) {
        rows.push(clampRow(firstPrefix, width));
      }
      const childIndent = normalizeIndent(markerIndent + stringWidth(marker), width);
      rows.push(...layoutBlock(subBlock, width, theme, childIndent, nativeWrap));
    });
  });

  return rows;
}

function layoutQuote(
  block: Extract<RichTextBlock, { type: 'quote' }>,
  width: number,
  theme: RichTextThemeResolver,
  indent: number,
  nativeWrap: boolean
): StyledRow[] {
  const prefix: StyledRow = [
    {
      text: `${' '.repeat(normalizeIndent(indent, width))}> `,
      style: theme('muted'),
    },
  ];
  const prefixWidth = rowWidth(prefix);
  const childWidth = Math.max(1, width - prefixWidth);
  const rows: StyledRow[] = [];

  for (const child of block.blocks) {
    const childRows = layoutBlock(child, childWidth, theme, 0, nativeWrap);
    if (childRows.length === 0) rows.push(clampRow(prefix, width));
    for (const childRow of childRows) {
      const row = [...prefix, ...childRow];
      rows.push(nativeWrap ? row : clampRow(row, width));
    }
  }

  return rows;
}

function layoutCode(
  lines: string[],
  width: number,
  theme: RichTextThemeResolver,
  indent: number,
  nativeWrap: boolean,
  language?: string
): StyledRow[] {
  const safeIndent = normalizeIndent(indent, width);
  const available = Math.max(1, width - safeIndent);
  const style = theme('code');
  const prefix: StyledRow = safeIndent > 0 ? [{ text: ' '.repeat(safeIndent), style }] : [];
  const rows: StyledRow[] = [];

  if (language) {
    const labelStyle = mergeStyles(style, theme('muted'));
    const labelPrefix: StyledRow =
      safeIndent > 0 ? [{ text: ' '.repeat(safeIndent), style: labelStyle }] : [];
    const label = truncateToWidth(language, available);
    const labelRow = [{ text: label, style: labelStyle }];
    rows.push([
      ...labelPrefix,
      ...(nativeWrap ? labelRow : padRow(labelRow, available, labelStyle)),
    ]);
  }

  for (const line of lines.length > 0 ? lines : ['']) {
    if (nativeWrap) {
      rows.push([...prefix, { text: line, style }]);
      continue;
    }
    const gutter = available >= 6 && stringWidth(line) > available ? 2 : 0;
    const wrapped = wrapStyledSpans([{ text: line, style }], available - gutter, 'code');
    wrapped.forEach((row, index) => {
      const continuation: StyledRow =
        gutter > 0
          ? [{ text: index === 0 ? '  ' : '↳ ', style: mergeStyles(style, theme('muted')) }]
          : [];
      rows.push([...prefix, ...padRow([...continuation, ...row], available, style)]);
    });
  }

  return rows;
}

function layoutDiff(
  lines: DiffLine[],
  width: number,
  theme: RichTextThemeResolver,
  indent: number,
  nativeWrap: boolean
): StyledRow[] {
  const rows: StyledRow[] = [];
  const safeIndent = normalizeIndent(indent, width);

  for (const line of lines) {
    const prefix = line.kind === 'add' ? '+' : line.kind === 'remove' ? '-' : ' ';
    const style = diffLineStyle(line.kind, theme);
    const firstPrefix: StyledRow = [{ text: `${' '.repeat(safeIndent)}${prefix}`, style }];
    const continuationPrefix: StyledRow = [{ text: `${' '.repeat(safeIndent)}↳`, style }];
    rows.push(
      ...layoutPrefixedSpans(
        [{ text: line.content, style }],
        width,
        firstPrefix,
        continuationPrefix,
        'hard',
        nativeWrap
      )
    );
  }

  return rows;
}

function diffLineStyle(kind: DiffLine['kind'], theme: RichTextThemeResolver): TuiStyle {
  switch (kind) {
    case 'add':
      return theme('diffAdded');
    case 'remove':
      return theme('diffRemoved');
    case 'hunk':
    case 'meta':
      return theme('diffHunk');
    case 'context':
      return theme('muted');
  }
}

function layoutTable(
  block: Extract<RichTextBlock, { type: 'table' }>,
  width: number,
  theme: RichTextThemeResolver,
  indent: number
): StyledRow[] {
  const safeIndent = normalizeIndent(indent, width);
  const available = Math.max(1, width - safeIndent);
  const columnCount = Math.max(block.headers.length, ...block.rows.map(row => row.length));
  if (columnCount === 0) return [];

  const gap = 2;
  const cellBudget = available - gap * (columnCount - 1);
  const tableRows = [block.headers, ...block.rows];
  const natural = Array.from({ length: columnCount }, (_, index) =>
    Math.max(1, ...tableRows.map(row => cellWidth(row[index] ?? [])))
  );
  const widths = natural.map(cells => Math.min(4, cells));
  let remaining = cellBudget - widths.reduce((sum, cells) => sum + cells, 0);
  if (remaining < 0) return layoutTableAsKeyValue(block, width, theme, safeIndent);
  while (remaining > 0) {
    const growable = widths.map((used, index) => natural[index] - used).filter(value => value > 0);
    if (growable.length === 0) break;
    const share = Math.max(1, Math.floor(remaining / growable.length));
    widths.forEach((used, index) => {
      const growth = Math.min(share, remaining, natural[index] - used);
      widths[index] += growth;
      remaining -= growth;
    });
  }

  const indentSpan: StyledRow =
    safeIndent > 0 ? [{ text: ' '.repeat(safeIndent), style: theme('assistantText') }] : [];
  const separator: StyledRow = [
    ...indentSpan,
    { text: widths.map(cells => '─'.repeat(cells)).join(' '.repeat(gap)), style: theme('muted') },
  ];
  return tableRows.flatMap((row, index) => {
    const baseStyle = theme(index === 0 ? 'heading' : 'assistantText');
    const columns = widths.map((cells, column) =>
      layoutInline(row[column] ?? [], cells, theme, baseStyle, 0)
    );
    const height = Math.max(...columns.map(column => column.length));
    const rendered = Array.from({ length: height }, (_, line) => [
      ...indentSpan,
      ...columns.flatMap((column, cell) => {
        const part = column[line] ?? [];
        return cell === columnCount - 1 ? part : padRow(part, widths[cell] + gap, baseStyle);
      }),
    ]);
    return index === 0 ? [...rendered, separator] : rendered;
  });
}

function cellWidth(spans: RichTextSpan[]): number {
  return spans
    .map(span => span.text)
    .join('')
    .split('\n')
    .reduce((width, line) => Math.max(width, stringWidth(line)), 0);
}

function layoutTableAsKeyValue(
  block: Extract<RichTextBlock, { type: 'table' }>,
  width: number,
  theme: RichTextThemeResolver,
  indent: number
): StyledRow[] {
  const rows: StyledRow[] = [];
  const prefixIndent = ' '.repeat(normalizeIndent(indent, width));
  if (block.rows.length === 0) {
    return block.headers.flatMap(cell =>
      layoutInline(cell, width, theme, theme('heading'), indent)
    );
  }

  for (const sourceRow of block.rows) {
    const columnCount = Math.max(block.headers.length, sourceRow.length);
    for (let column = 0; column < columnCount; column++) {
      const key = block.headers[column]?.map(span => span.text).join('') || `col${column + 1}`;
      const value = sourceRow[column] ?? [];
      if (width - stringWidth(prefixIndent + key) < 5) {
        const keyRows = layoutInline([{ text: `${key}:` }], width, theme, theme('heading'), indent);
        const valueRows = layoutInline(value, width, theme, theme('assistantText'), indent);
        for (const row of [...keyRows, ...valueRows]) rows.push(row);
        continue;
      }
      const prefix: StyledRow = [{ text: `${prefixIndent}${key}: `, style: theme('heading') }];
      const safePrefix = clampRow(prefix, Math.max(1, width - 1));
      const continuation: StyledRow = [
        { text: ' '.repeat(rowWidth(safePrefix)), style: theme('muted') },
      ];
      const styledValue = value.map(span => ({
        text: span.text,
        style: resolveSpanStyle(span, theme('assistantText'), theme),
      }));
      for (const row of layoutPrefixedSpans(styledValue, width, safePrefix, continuation, 'word')) {
        rows.push(row);
      }
    }
  }

  return rows;
}

function layoutPrefixedSpans(
  spans: StyledSpan[],
  width: number,
  firstPrefix: StyledRow,
  continuationPrefix: StyledRow,
  mode: WrapMode,
  nativeWrap = false
): StyledRow[] {
  if (nativeWrap) {
    return splitStyledUnitsIntoLines(spans).map((line, index) => [
      ...(index === 0 ? firstPrefix : continuationPrefix),
      ...unitsToRow(line),
    ]);
  }
  const prefixWidth = Math.max(rowWidth(firstPrefix), rowWidth(continuationPrefix));
  if (prefixWidth >= width) {
    const prefixRow = clampRow(firstPrefix, width);
    const body = wrapStyledSpans(spans, width, mode);
    const hasContent = spans.some(span => span.text.length > 0);
    return hasContent ? [prefixRow, ...body.map(row => clampRow(row, width))] : [prefixRow];
  }

  const bodyRows = wrapStyledSpans(spans, width - prefixWidth, mode);
  return bodyRows.map((row, index) =>
    clampRow([...(index === 0 ? firstPrefix : continuationPrefix), ...row], width)
  );
}

function wrapStyledSpans(spans: StyledSpan[], width: number, mode: WrapMode): StyledRow[] {
  const safeWidth = normalizeWidth(width);
  const lines = splitStyledUnitsIntoLines(spans);
  const rows: StyledRow[] = [];

  for (const units of lines) {
    if (units.length === 0) {
      rows.push([]);
      continue;
    }

    let start = 0;
    while (start < units.length) {
      let used = 0;
      let end = start;
      let whitespace = -1;
      let seenWord = false;

      while (end < units.length && used + units[end].width <= safeWidth) {
        used += units[end].width;
        if (/^\s+$/u.test(units[end].text)) {
          if (seenWord) whitespace = end;
        } else {
          seenWord = true;
        }
        end += 1;
      }

      if (end === units.length) {
        rows.push(unitsToRow(units.slice(start)));
        break;
      }

      if (end === start) {
        rows.push([{ text: '…', style: units[start].style }]);
        start += 1;
        continue;
      }

      const wordBreak = mode !== 'hard' && whitespace !== -1;
      const breakAt = wordBreak ? whitespace + Number(mode === 'code') : end;
      rows.push(unitsToRow(units.slice(start, breakAt)));
      start = breakAt;
      if (mode === 'word') {
        while (start < units.length && /^\s+$/u.test(units[start].text)) start += 1;
      }
    }
  }

  return rows.length > 0 ? rows : [[]];
}

function splitStyledUnitsIntoLines(spans: StyledSpan[]): StyledUnit[][] {
  const lines: StyledUnit[][] = [[]];
  for (const span of spans) {
    for (const part of span.text.split(/(\n)/u)) {
      if (part === '\n') {
        lines.push([]);
        continue;
      }
      for (const grapheme of segmentGraphemes(part)) {
        lines[lines.length - 1].push({
          text: grapheme.segment,
          style: span.style,
          width: stringWidth(grapheme.segment),
        });
      }
    }
  }
  return lines;
}

function unitsToRow(units: StyledUnit[]): StyledRow {
  const row: StyledRow = [];
  for (const unit of units) {
    const previous = row[row.length - 1];
    if (previous && styleKey(previous.style) === styleKey(unit.style)) {
      previous.text += unit.text;
    } else {
      row.push({ text: unit.text, style: unit.style });
    }
  }
  return row;
}

function resolveSpanStyle(
  span: RichTextSpan,
  baseStyle: TuiStyle,
  theme: RichTextThemeResolver
): TuiStyle {
  let style = baseStyle;
  if (span.linkUrl) style = mergeStyles(style, theme('link'));
  if (span.code) style = mergeStyles(style, theme('inlineCode'));
  if (span.bold) style = { ...style, bold: true };
  if (span.italic) style = { ...style, italic: true };
  return style;
}

function mergeStyles(base: TuiStyle, overlay: TuiStyle): TuiStyle {
  return { ...base, ...overlay };
}

function padRow(row: StyledRow, targetWidth: number, style: TuiStyle): StyledRow {
  const padding = Math.max(0, targetWidth - rowWidth(row));
  return padding > 0 ? [...row, { text: ' '.repeat(padding), style }] : row;
}

function clampRow(row: StyledRow, width: number): StyledRow {
  const result: StyledRow = [];
  let used = 0;

  for (const span of row) {
    let text = '';
    for (const grapheme of segmentGraphemes(span.text.replace(/\n/gu, ''))) {
      const graphemeWidth = stringWidth(grapheme.segment);
      if (used + graphemeWidth > width) break;
      text += grapheme.segment;
      used += graphemeWidth;
    }
    if (text) result.push({ text, style: span.style });
    if (used >= width) break;
  }

  return result;
}

function truncateToWidth(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return '';
  if (stringWidth(text) <= maxWidth) return text;
  if (maxWidth === 1) return '…';

  let result = '';
  for (const grapheme of segmentGraphemes(text)) {
    if (stringWidth(result + grapheme.segment) > maxWidth - 1) break;
    result += grapheme.segment;
  }
  return `${result}…`;
}

function rowWidth(row: StyledRow): number {
  return stringWidth(row.map(span => span.text).join(''));
}

function normalizeWidth(width: number): number {
  return Math.max(1, Number.isFinite(width) ? Math.floor(width) : 1);
}

function normalizeIndent(indent: number, width: number): number {
  const normalized = Number.isFinite(indent) ? Math.floor(indent) : 0;
  return Math.max(0, Math.min(width - 1, normalized));
}
