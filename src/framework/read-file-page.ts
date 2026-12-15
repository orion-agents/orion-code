export interface ReadFilePage {
  readonly startLine: number;
  readonly endLine: number;
  readonly totalLines: number;
  readonly partialLine?: true;
}

export function formatReadFilePage(text: string, page: ReadFilePage): string {
  const { startLine, endLine, totalLines } = page;
  return endLine < totalLines
    ? text +
        `\n\n[... truncated, ${totalLines - endLine} more lines; showing lines ${startLine}-${endLine} of ${totalLines}]`
    : text;
}

export function parseReadFilePage(value: unknown): ReadFilePage | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { startLine, endLine, totalLines, partialLine } = value as Partial<ReadFilePage>;
  const isLine = (line: unknown): line is number =>
    typeof line === 'number' && Number.isSafeInteger(line) && line >= 1;
  if (
    !isLine(startLine) ||
    !isLine(endLine) ||
    !isLine(totalLines) ||
    startLine > endLine ||
    endLine > totalLines ||
    (partialLine !== undefined && (partialLine !== true || startLine !== endLine))
  )
    return undefined;
  return { startLine, endLine, totalLines, ...(partialLine ? { partialLine } : {}) };
}

export function fitReadFilePage(
  lines: readonly string[],
  page: ReadFilePage,
  fits: (output: string, page: ReadFilePage) => boolean
): { output: string; page: ReadFilePage } | undefined {
  const render = (count: number) => {
    const visiblePage = { ...page, endLine: page.startLine + count - 1 };
    return {
      output: formatReadFilePage(lines.slice(0, count).join('\n'), visiblePage),
      page: visiblePage,
    };
  };

  // The end-of-file page has no notice and can be shorter than a partial page.
  const full = render(lines.length);
  if (fits(full.output, full.page)) return full;

  let best: ReturnType<typeof render> | undefined;
  let low = 1;
  let high = lines.length - 1;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const candidate = render(middle);
    if (fits(candidate.output, candidate.page)) {
      best = candidate;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return best;
}

export function readFilePageLines(output: string, page: ReadFilePage): string[] {
  return output.split('\n', page.endLine - page.startLine + 1);
}
