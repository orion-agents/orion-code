/**
 * Sanitize text for terminal display.
 *
 * Strips entire ANSI escape sequences (CSI, OSC, etc.) and all C0/C1 control
 * characters except \n and \t. Tab is expanded to spaces before entering layout.
 * This prevents model content from injecting ANSI control sequences.
 */
export function sanitizeTerminalText(text: string, tabWidth = 2): string {
  let result = '';
  let i = 0;
  while (i < text.length) {
    const codePoint = text.codePointAt(i);
    if (codePoint === undefined) break;
    const char = String.fromCodePoint(codePoint);

    // ESC (0x1b): strip the entire escape sequence that follows.
    if (codePoint === 0x1b) {
      i = skipEscapeSequence(text, i + 1);
      continue;
    }

    // 8-bit C1 forms of CSI/OSC are valid terminal control sequences too.
    // Consume their payload instead of leaving visible parameter bytes behind.
    if (codePoint === 0x9b) {
      i = skipCsiSequence(text, i + 1);
      continue;
    }
    if (codePoint === 0x9d) {
      i = skipOscSequence(text, i + 1);
      continue;
    }

    if (char === '\n') {
      result += '\n';
    } else if (char === '\t') {
      result += ' '.repeat(tabWidth);
    } else if (codePoint < 0x20 || (codePoint >= 0x7f && codePoint < 0xa0)) {
      // C0/C1 control: strip. This includes DEL (0x7f).
    } else {
      result += char;
    }

    i += char.length;
  }
  return result;
}

function skipCsiSequence(text: string, start: number): number {
  let i = start;
  while (i < text.length) {
    const code = text.charCodeAt(i++);
    if (code >= 0x40 && code <= 0x7e) break;
  }
  return i;
}

function skipOscSequence(text: string, start: number): number {
  let i = start;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    if (code === 0x07 || code === 0x9c) return i + 1;
    if (code === 0x1b && text.charCodeAt(i + 1) === 0x5c) return i + 2;
    i++;
  }
  return i;
}

/**
 * Skip past an ANSI escape sequence body starting after the ESC byte.
 * CSI: ESC [ params final-byte (0x40-0x7e)
 * OSC: ESC ] data ST (BEL 0x07 or ESC backslash)
 * Other: ESC + single intermediate/final byte
 * Returns the index after the consumed sequence.
 */
function skipEscapeSequence(text: string, start: number): number {
  if (start >= text.length) return start;
  const next = text.charCodeAt(start);

  if (next === 0x5b) {
    // CSI: ESC [ - consume params until final byte (0x40-0x7e).
    let i = start + 1;
    while (i < text.length) {
      const c = text.charCodeAt(i);
      if (c >= 0x40 && c <= 0x7e) return i + 1;
      i += 1;
    }
    return i;
  }

  if (next === 0x5d) {
    // OSC: ESC ] - consume until BEL (0x07) or ST (ESC backslash).
    let i = start + 1;
    while (i < text.length) {
      const c = text.charCodeAt(i);
      if (c === 0x07) return i + 1;
      if (c === 0x1b && i + 1 < text.length && text.charCodeAt(i + 1) === 0x5c) return i + 2;
      i += 1;
    }
    return i;
  }

  // Other escape (e.g. ESC =, ESC >): consume one byte.
  return start + 1;
}

/** Whether transcript clients have any visible assistant text to display. */
export function hasVisibleAssistantText(text: string): boolean {
  return /[^\s\p{Default_Ignorable_Code_Point}]/u.test(sanitizeTerminalText(text));
}
