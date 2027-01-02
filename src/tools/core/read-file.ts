import { createReadStream, existsSync } from 'fs';
import { relative, sep } from 'path';

import { formatReadFilePage, type ReadFilePage } from '../../framework/read-file-page';
import { buildTool, type ToolResult } from '../../framework/tool';
import {
  coreToolDescriptorV1,
  DEFAULT_READ_FILE_MAX_LINES,
} from '../../runtime/core-tools/descriptors';
import { digestRuntimeValue } from '../../runtime/protocol/canonical';
import { errorMessage } from '../../utils/errors';
import { truncateToBytes } from '../../utils/utf8';
import { isWithinWorkspace, normalizeToolPath, safePath, safeStatSync } from './common';

const descriptor = coreToolDescriptorV1('read_file');
const MAX_PAGE_BYTES = 51_200;

export const coreTool = buildTool({
  name: descriptor.name,
  aliases: [...descriptor.aliases],
  description: descriptor.description,
  parameters: structuredClone(descriptor.parameters),
  execute: async (args, context) => {
    // Ensure path is a valid string
    const path = args.path;
    if (!path || typeof path !== 'string') {
      return { success: false, output: '', error: 'read_file requires a path parameter' };
    }
    const maxLines = readPositiveInteger(args.maxLines, 'maxLines', DEFAULT_READ_FILE_MAX_LINES);
    if (typeof maxLines === 'string') {
      return { success: false, output: '', error: maxLines };
    }
    const offset = readPositiveInteger(args.offset, 'offset', 1);
    if (typeof offset === 'string') {
      return { success: false, output: '', error: offset };
    }
    return readFile(path, maxLines, offset, context.cwd, context.abortSignal);
  },
  isReadOnly: () => true,
  isConcurrencySafe: () => true,
  userFacingName: args => `Read ${args.path as string}`,
  getSummary: (args, result) => {
    const path = args.path as string;
    if (!result.success) return `📄 read ${path} → error`;
    const lines = result.output.split('\n').length;
    const bytes = Buffer.byteLength(result.output, 'utf8');
    return `📄 read ${path} (${lines}L, ${bytes}B)`;
  },
});

function readPositiveInteger(value: unknown, name: string, defaultValue: number): number | string {
  if (value === undefined) return defaultValue;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    return `read_file ${name} must be a positive integer`;
  }
  return value;
}

async function readFile(
  path: string,
  maxLines: number,
  offset: number,
  cwd: string,
  signal?: AbortSignal
): Promise<ToolResult> {
  try {
    const normalizedPath = normalizeToolPath(path);
    const resolved = safePath(path, cwd);
    const workspaceRoot = cwd;
    if (!isWithinWorkspace(resolved, workspaceRoot)) {
      return {
        success: false,
        output: '',
        error: `Refusing to read outside the workspace: ${normalizedPath}`,
      };
    }
    if (!existsSync(resolved)) {
      return { success: false, output: '', error: `File not found: ${normalizedPath}` };
    }
    const st = safeStatSync(resolved);
    if (!st) {
      return {
        success: false,
        output: '',
        error: `Cannot access file: ${normalizedPath} (may be a dangling symlink or missing)`,
      };
    }
    if (st.isDirectory()) {
      return {
        success: false,
        output: '',
        error: `Path is a directory, not a file: ${normalizedPath}`,
      };
    }

    if (!st.isFile()) {
      return { success: false, output: '', error: `Cannot read file: ${normalizedPath}` };
    }

    let result: Awaited<ReturnType<typeof readFilePage>>;
    try {
      result = await readFilePage(resolved, maxLines, offset, signal);
    } catch {
      return {
        success: false,
        output: '',
        error: signal?.aborted
          ? `File read cancelled: ${normalizedPath}`
          : `Cannot read file: ${normalizedPath}`,
      };
    }
    const { output, page } = result;
    if (offset > page.totalLines) {
      return {
        success: false,
        output: '',
        error: `read_file offset ${offset} is beyond the file (${page.totalLines} lines)`,
      };
    }

    return {
      success: true,
      output: formatReadFilePage(output, page),
      metadata: {
        readFilePage: page,
        readFilePathDigest: digestRuntimeValue(
          relative(workspaceRoot, resolved).split(sep).join('/')
        ),
      },
    };
  } catch (err) {
    return { success: false, output: '', error: errorMessage(err) };
  }
}

/** Count every line, retaining only the requested page and a bounded line prefix. */
async function readFilePage(
  resolved: string,
  maxLines: number,
  offset: number,
  signal?: AbortSignal
): Promise<{ output: string; page: ReadFilePage }> {
  const lines: string[] = [];
  let totalLines = 1;
  let pageBytes = 0;
  let lineBytes = 0;
  let linePrefix = '';
  let pageClosed = false;
  let partialLine = false;
  let endsWithNewline = false;

  const capturingPage = () => totalLines >= offset && lines.length < maxLines && !pageClosed;

  const finishLine = () => {
    if (!capturingPage()) return;
    const nextPageBytes = pageBytes + (lines.length ? 1 : 0) + lineBytes;
    if (nextPageBytes <= MAX_PAGE_BYTES) {
      lines.push(linePrefix);
      pageBytes = nextPageBytes;
    } else {
      if (lines.length === 0) {
        const keptBytes = Buffer.byteLength(linePrefix, 'utf8');
        lines.push(linePrefix + `\n\n[... truncated at ${keptBytes}B of ${lineBytes}B]`);
        partialLine = true;
      }
      pageClosed = true;
    }
    linePrefix = '';
    lineBytes = 0;
  };

  const stream = createReadStream(resolved, { encoding: 'utf8', signal });
  for await (const value of stream) {
    const chunk: string = value;
    endsWithNewline = chunk.endsWith('\n');
    const parts = chunk.split('\n');
    for (let index = 0; index < parts.length; index++) {
      if (index !== 0) {
        finishLine();
        totalLines++;
      }
      if (!capturingPage()) continue;
      const part = parts[index];
      const bytes = Buffer.byteLength(part, 'utf8');
      const remaining = MAX_PAGE_BYTES - lineBytes;
      if (remaining > 0) {
        linePrefix += bytes <= remaining ? part : truncateToBytes(part, remaining).text;
      }
      lineBytes += bytes;
    }
  }
  finishLine();

  // The empty segment after the final newline does not consume a page line.
  if (
    endsWithNewline &&
    !pageClosed &&
    lines.length > 0 &&
    offset + lines.length === totalLines &&
    pageBytes < MAX_PAGE_BYTES
  ) {
    lines.push('');
  }
  return {
    output: lines.join('\n'),
    page: {
      startLine: offset,
      endLine: offset + lines.length - 1,
      totalLines,
      ...(partialLine ? { partialLine: true } : {}),
    },
  };
}
