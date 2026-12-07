import { existsSync } from 'fs';

import { buildTool, type ToolContext, type ToolResult } from '../../framework/tool';
import { coreToolDescriptorV1 } from '../../runtime/core-tools/descriptors';
import { errorMessage } from '../../utils/errors';
import {
  isWithinWorkspace,
  normalizeToolPath,
  safePath,
  safeReadFileSync,
  safeStatSync,
} from './common';
import { writeWorkspaceText } from './workspace-file-review';

const descriptor = coreToolDescriptorV1('edit_file');

export const coreTool = buildTool({
  name: descriptor.name,
  aliases: [...descriptor.aliases],
  description: descriptor.description,
  parameters: structuredClone(descriptor.parameters),
  execute: async (args, context) => {
    // Ensure required parameters are valid strings
    const path = args.path;
    const old_string = args.old_string;
    const new_string = args.new_string;
    if (!path || typeof path !== 'string') {
      return { success: false, output: '', error: 'edit_file requires a path parameter' };
    }
    if (!old_string || typeof old_string !== 'string') {
      return { success: false, output: '', error: 'edit_file requires an old_string parameter' };
    }
    if (typeof new_string !== 'string') {
      return { success: false, output: '', error: 'edit_file requires a new_string parameter' };
    }
    return editFile_(
      path,
      old_string,
      new_string,
      args.replace_all as boolean | undefined,
      args.fuzzy_match as boolean | undefined,
      args.preview as boolean | undefined,
      context
    );
  },
  isDestructive: () => true,
  isFileEdit: () => true,
  checkPermissions: (_args, _context) => {
    return { behavior: 'ask', reason: 'Edit operation modifies file contents' };
  },
  userFacingName: args => `Edit ${args.path as string}`,
  getSummary: (args, result) => {
    const path = args.path as string;
    if (!result.success) return `✏️ edit ${path} → error`;
    const replaceAll = args.replace_all ? ' (all)' : '';
    return `✏️ edit ${path}${replaceAll}`;
  },
});

/**
 * Fuzzy match result
 */
interface EditMatch {
  index: number;
  text: string;
}

interface FuzzyMatchResult {
  matches: EditMatch[];
  strategy: 'whitespace' | 'line';
}

function lineNumberForIndex(content: string, index: number): number {
  return content.slice(0, Math.max(0, index)).split('\n').length;
}

function findAllMatchIndexes(content: string, needle: string, limit = 20): number[] {
  const indexes: number[] = [];
  let cursor = 0;
  while (indexes.length < limit) {
    const index = content.indexOf(needle, cursor);
    if (index < 0) break;
    indexes.push(index);
    cursor = index + Math.max(needle.length, 1);
  }
  return indexes;
}

function previewLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 120);
}

export interface EditPreviewCandidate {
  index: number;
  line: number;
  match: string;
  contextBefore: string;
  contextAfter: string;
  isReplaceAll: boolean;
}

function buildEditCandidates(
  content: string,
  matches: readonly EditMatch[],
  count: number
): EditPreviewCandidate[] {
  const allLines = content.split(/\r?\n/u);
  return matches.slice(0, 20).map((match, index) => {
    const line = lineNumberForIndex(content, match.index);
    const endLine = lineNumberForIndex(content, match.index + match.text.length - 1);
    return {
      index,
      line,
      match: match.text,
      contextBefore: allLines.slice(Math.max(0, line - 4), line - 1).join('\n'),
      contextAfter: allLines.slice(endLine, endLine + 3).join('\n'),
      isReplaceAll: count > 1,
    };
  });
}

function editPreview(params: {
  content: string;
  matches: readonly EditMatch[];
  count: number;
  newString: string;
  strategy?: FuzzyMatchResult['strategy'];
}): ToolResult {
  const candidates = buildEditCandidates(params.content, params.matches, params.count);
  const kind = params.strategy ? 'Fuzzy ' + params.strategy : 'Exact match';
  const lines = [`Preview: ${kind} candidates (${params.count})`];

  for (const candidate of candidates) {
    lines.push(`${candidate.index + 1}. line ${candidate.line}: "${previewLine(candidate.match)}"`);
  }
  if (params.count > candidates.length) {
    lines.push(`... ${params.count - candidates.length} more candidates omitted`);
  }
  lines.push(`Would replace with: "${previewLine(params.newString)}"`);
  return { success: true, output: lines.join('\n'), metadata: { candidates } };
}

/**
 * Attempt to find old_string in content using fuzzy matching strategies.
 * Keep the selected offsets so identical text elsewhere cannot change the target.
 */
function fuzzyMatch(content: string, oldString: string): FuzzyMatchResult | null {
  const trimmed = oldString.trim();
  if (!trimmed) return null;
  // Strategy 1: Line-by-line matching (allow different indentation)
  const oldLines = trimmed.split('\n').map(line => line.trim());
  const contentLines = content.split('\n');
  const lineMatches: EditMatch[] = [];

  let offset = 0;
  for (let i = 0; i <= contentLines.length - oldLines.length; i++) {
    const index = offset;
    offset += contentLines[i].length + 1;
    let allMatch = true;
    for (let j = 0; j < oldLines.length; j++) {
      if (contentLines[i + j].trim() !== oldLines[j]) {
        allMatch = false;
        break;
      }
    }
    if (allMatch) {
      const end = i + oldLines.length;
      const raw = contentLines.slice(i, end).join('\n');
      // Leave the delimiter after the selected lines intact on CRLF files.
      const text = end < contentLines.length && raw.endsWith('\r') ? raw.slice(0, -1) : raw;
      lineMatches.push({ index, text });
    }
  }

  if (lineMatches.length > 0) {
    return { matches: lineMatches, strategy: 'line' };
  }

  // Strategy 2: Whitespace-tolerant token match. This preserves the actual
  // matched span without consuming unrelated leading/trailing blank lines.
  const tokens = trimmed.split(/\s+/u);

  const pattern = tokens.map(escapeRegExp).join('\\s+');
  const regex = new RegExp(pattern, 'g');
  const wsMatches: EditMatch[] = [];
  let match: RegExpExecArray | null;
  while ((match = regex.exec(content)) !== null) {
    if (match[0]) {
      wsMatches.push({ index: match.index, text: match[0] });
    }
    if (wsMatches.length > 5) break; // Safety limit
    if (match.index === regex.lastIndex) regex.lastIndex++;
  }

  if (wsMatches.length > 0) {
    return { matches: wsMatches, strategy: 'whitespace' };
  }

  return null;
}

async function editFile_(
  path: string,
  old_string: string,
  new_string: string,
  replace_all: boolean | undefined,
  fuzzy_match: boolean | undefined,
  preview: boolean | undefined,
  context: ToolContext
): Promise<ToolResult> {
  try {
    const normalizedPath = normalizeToolPath(path);
    const resolved = safePath(path, context.cwd);
    const workspaceRoot = context.cwd ?? process.cwd();
    if (!isWithinWorkspace(resolved, workspaceRoot)) {
      return {
        success: false,
        output: '',
        error: `Refusing to edit outside the workspace: ${normalizedPath}`,
      };
    }
    if (!existsSync(resolved)) {
      return { success: false, output: '', error: `File not found: ${normalizedPath}` };
    }
    const fileStat = safeStatSync(resolved);
    if (!fileStat) {
      return {
        success: false,
        output: '',
        error: `Cannot access file: ${normalizedPath} (may be a dangling symlink)`,
      };
    }
    if (fileStat.isDirectory()) {
      return {
        success: false,
        output: '',
        error: `Path is a directory, not a file: ${normalizedPath}`,
      };
    }

    const content = safeReadFileSync(resolved);
    if (content === null) {
      return { success: false, output: '', error: `Cannot read file: ${normalizedPath}` };
    }

    // Check if old_string exists exactly
    const count = (content.match(new RegExp(escapeRegExp(old_string), 'g')) || []).length;

    if (count > 0 && preview) {
      const matches = findAllMatchIndexes(content, old_string).map(index => ({
        index,
        text: old_string,
      }));
      return editPreview({ content, matches, count, newString: new_string });
    }

    if (count === 0) {
      if (!fuzzy_match) {
        return {
          success: false,
          output: '',
          error: `old_string not found in file: ${old_string.slice(0, 100)}...`,
        };
      }

      // Try fuzzy match strategies
      const fuzzyResult = fuzzyMatch(content, old_string);

      if (fuzzyResult === null) {
        return {
          success: false,
          output: '',
          error: `old_string not found in file: ${old_string.slice(0, 100)}...`,
        };
      }

      if (preview) {
        return editPreview({
          content,
          matches: fuzzyResult.matches,
          count: fuzzyResult.matches.length,
          newString: new_string,
          strategy: fuzzyResult.strategy,
        });
      }

      if (fuzzyResult.matches.length > 1) {
        return {
          success: false,
          output: '',
          error: `Fuzzy match found ${fuzzyResult.matches.length} candidates. Provide a more specific string. First 3 candidates:\n${fuzzyResult.matches
            .slice(0, 3)
            .map((match, i) => `  ${i + 1}: "${match.text.slice(0, 80)}..."`)
            .join('\n')}`,
        };
      }

      // Use the single fuzzy match only.
      const { index, text } = fuzzyResult.matches[0];
      const end = index + text.length;
      const usesCrLf =
        text.includes('\r\n') ||
        (fuzzyResult.strategy === 'line' &&
          (content.startsWith('\r\n', end) ||
            (end === content.length && index >= 2 && content.startsWith('\r\n', index - 2))));
      const replacement = usesCrLf ? new_string.replace(/\r?\n/gu, '\r\n') : new_string;
      const newContent = content.slice(0, index) + replacement + content.slice(end);

      if (newContent !== content) writeWorkspaceText(resolved, newContent, context, content);
      return {
        success: true,
        output: `Fuzzy edited ${normalizedPath} (matched by ${fuzzyResult.strategy}, "${text.slice(0, 50)}...")`,
        ...(newContent !== content ? { metadata: { workspaceWritePath: normalizedPath } } : {}),
      };
    }

    // If not replace_all, require unique match
    if (!replace_all && count > 1) {
      return {
        success: false,
        output: '',
        error: `old_string found ${count} times in file. Use replace_all=true to replace all occurrences, or provide a more specific string that matches exactly once.`,
      };
    }

    // Perform replacement
    let newContent: string;
    if (replace_all) {
      newContent = content.split(old_string).join(new_string);
    } else {
      // Replace first occurrence only
      const idx = content.indexOf(old_string);
      newContent = content.slice(0, idx) + new_string + content.slice(idx + old_string.length);
    }

    if (newContent !== content) writeWorkspaceText(resolved, newContent, context, content);

    return {
      success: true,
      output: `Replaced ${count} occurrence(s) of old_string with new_string in ${normalizedPath}`,
      ...(newContent !== content ? { metadata: { workspaceWritePath: normalizedPath } } : {}),
    };
  } catch (err) {
    return { success: false, output: '', error: errorMessage(err) };
  }
}

/** Escape special regex characters for literal matching */
function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
