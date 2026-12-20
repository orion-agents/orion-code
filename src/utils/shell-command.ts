/**
 * Result of a quote-aware scan over a whole command line.
 */
export interface ShellCommandScan {
  /** The individual commands on the line, split on unquoted separators. */
  segments: string[];
  /**
   * False when the line uses a construct this scanner cannot reason about --
   * command substitution, process substitution or an unbalanced quote. Such a
   * line can hide an arbitrary command and must never be auto-approved.
   */
  supported: boolean;
  /** True when the line redirects output somewhere other than /dev/null. */
  writesFile: boolean;
}

/** The one redirect target that does not count as writing to the filesystem. */
const DISCARD_REDIRECT_TARGET = '/dev/null';

/**
 * Split a command line into the individual commands it will actually run.
 *
 * The classifier below hands out "run without confirmation" verdicts, so it has
 * to see every command on the line rather than just the leading token. Quote
 * state is tracked so `echo "a && b"` stays one segment, and substitutions are
 * reported as unsupported instead of being silently skipped over.
 */
type ShellCommandOperator = ';' | '\n' | '&' | '|' | '&&' | '||';

export function scanShellCommand(
  cmd: string,
  onOperator?: (operator: ShellCommandOperator) => void
): ShellCommandScan {
  const segments: string[] = [];
  let current = '';
  let supported = true;
  let writesFile = false;
  let inSingleQuote = false;
  let inDoubleQuote = false;
  let wordStarted = false;

  const pushSegment = (): void => {
    const segment = current.trim();
    if (segment.length > 0) {
      segments.push(segment);
    }
    current = '';
    wordStarted = false;
  };

  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    const next = cmd[i + 1];

    if (ch === '\\' && !inSingleQuote && next !== undefined) {
      current += ch + next;
      if (next !== '\n') wordStarted = true;
      i++;
      continue;
    }
    if (ch === "'" && !inDoubleQuote) {
      inSingleQuote = !inSingleQuote;
      current += ch;
      wordStarted = true;
      continue;
    }
    if (ch === '"' && !inSingleQuote) {
      inDoubleQuote = !inDoubleQuote;
      current += ch;
      wordStarted = true;
      continue;
    }
    if (inSingleQuote) {
      // Single quotes disable every expansion, so the contents stay inert.
      current += ch;
      continue;
    }
    if (inDoubleQuote) {
      // Double quotes only suppress globbing and word splitting -- bash still
      // expands `$(...)` and backticks inside them. Skipping the substitution
      // check here made `echo "$(rm -rf $HOME)"` classify as safe/read-only and
      // auto-approve, i.e. a straight command-execution bypass.
      if (ch === '`' || (ch === '$' && next === '(')) {
        supported = false;
      }
      current += ch;
      continue;
    }

    if (ch === '#' && !wordStarted) {
      while (i + 1 < cmd.length && cmd[i + 1] !== '\n') i++;
      continue;
    }

    // Command and process substitution can hide an arbitrary command inside an
    // otherwise innocent-looking line, and neither is worth modelling here.
    if (
      ch === '`' ||
      (ch === '$' && next === '(') ||
      ((ch === '<' || ch === '>') && next === '(')
    ) {
      supported = false;
      current += ch;
      continue;
    }

    if (ch === ';' || ch === '\n') {
      pushSegment();
      onOperator?.(ch);
      continue;
    }
    if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      pushSegment();
      onOperator?.(ch === '&' ? '&&' : '||');
      i++;
      continue;
    }
    if (ch === '&' || ch === '|') {
      pushSegment();
      onOperator?.(ch);
      continue;
    }

    if (ch === '>') {
      let cursor = i + 1;
      if (cmd[cursor] === '>') {
        cursor++;
      }
      if (cmd[cursor] === '&') {
        // `>&1` / `2>&1` duplicate a descriptor and `>&-` closes one; nothing
        // reaches the filesystem. Consume the whole reference so its `&` is not
        // mistaken for a background-job separator.
        const targetStart = cursor + 1;
        let end = targetStart;
        while (end < cmd.length && cmd[end] >= '0' && cmd[end] <= '9') {
          end++;
        }
        const hasDescriptorNumber = end > targetStart;
        if (!hasDescriptorNumber && cmd[end] === '-') {
          end++;
        }
        const hasDescriptorTarget =
          (hasDescriptorNumber || end === targetStart + 1) &&
          (cmd[end] === undefined || /[\s;&|<>]/u.test(cmd[end]));
        if (!hasDescriptorTarget) {
          writesFile = true;
        }
        current += cmd.slice(i, end);
        wordStarted = false;
        i = end - 1;
        continue;
      }
      while (cursor < cmd.length && (cmd[cursor] === ' ' || cmd[cursor] === '\t')) {
        cursor++;
      }
      const target = cmd.slice(cursor).split(/[\s;&|<>]/)[0];
      if (target !== DISCARD_REDIRECT_TARGET) {
        writesFile = true;
      }
      current += ch;
      wordStarted = false;
      continue;
    }

    current += ch;
    wordStarted = !/[\s<]/u.test(ch);
  }

  pushSegment();

  return {
    segments,
    supported: supported && !inSingleQuote && !inDoubleQuote,
    writesFile,
  };
}

/** Read literal arguments of an already scanned single command. */
export function literalShellWords(command: string): string[] | undefined {
  const words: string[] = [];
  let word = '';
  let quote: "'" | '"' | undefined;
  let started = false;
  const flush = () => {
    if (started) words.push(word);
    word = '';
    started = false;
  };

  for (let index = 0; index < command.length; index++) {
    const char = command[index];
    const next = command[index + 1];
    if (char === '\\' && quote !== "'") {
      if (next === undefined) return;
      if (quote === '"' && !['\\', '"', '$', '`', '\n'].includes(next)) {
        word += char;
      } else {
        index++;
        if (next !== '\n') {
          word += next;
          started = true;
        }
      }
      continue;
    }
    if (char === quote || (!quote && (char === "'" || char === '"'))) {
      quote = quote ? undefined : (char as "'" | '"');
      started = true;
      continue;
    }
    if (quote !== "'" && (char === '$' || char === '`')) return;
    if (!quote && char === '#' && !started) break;
    if (!quote && /[\s<>]/u.test(char)) {
      flush();
    } else {
      word += char;
      started = true;
    }
  }
  if (quote) return;
  flush();
  return words;
}
