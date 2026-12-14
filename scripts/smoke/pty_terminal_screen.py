"""Model committed PTY cells and hardware cursor ownership."""

from __future__ import annotations

import codecs
import unicodedata


SYNC_FRAME_START = "\x1b[?2026h"
SYNC_FRAME_END = "\x1b[?2026l"


class TerminalModel:
    def __init__(self, rows: int, cols: int) -> None:
        self.rows = rows
        self.cols = cols
        self.row = 0
        self.col = 0
        self.cursor_visible = True
        self.autowrap = True
        self.pending_wrap = False
        self.decoder = codecs.getincrementaldecoder("utf-8")("replace")
        self.pending_escape = ""
        self.full_repaint_count = 0
        self.scrollback: list[list[str]] = []
        self.screen = [[" "] * cols for _ in range(rows)]
        self.primary: TerminalModel | None = None

    def feed(self, data: bytes) -> None:
        text = self.pending_escape + self.decoder.decode(data)
        self.pending_escape = ""
        index = 0
        while index < len(text):
            if text.startswith(SYNC_FRAME_START, index):
                # A PTY read can split one DEC synchronized repaint. Publish
                # its cells and cursor together when the terminal would.
                start = index + len(SYNC_FRAME_START)
                end = text.find(SYNC_FRAME_END, start)
                if end == -1:
                    self.pending_escape = text[index:]
                    break
                if "\x1b[2J" in text[start:end]:
                    self.full_repaint_count += 1
                index = start
                continue
            char = text[index]
            if char == "\x1b":
                next_index = self._consume_escape(text, index)
                if next_index == index:
                    self.pending_escape = text[index:]
                    break
                index = next_index
                continue
            if char == "\r":
                self.col = 0
                self.pending_wrap = False
            elif char == "\n":
                self._line_feed()
            elif char == "\b":
                self.col = max(0, self.col - 1)
            elif ord(char) >= 32:
                self._put(char)
            index += 1

    def lines(self) -> list[str]:
        return ["".join(row) for row in self.screen]

    def scrollback_lines(self) -> list[str]:
        return ["".join(row) for row in self.scrollback]

    def all_lines(self) -> list[str]:
        return [*self.scrollback_lines(), *self.lines()]

    def shell_lines(self) -> list[str]:
        return (self.primary or self).all_lines()

    def composer_start(self) -> int | None:
        """Find the prompt above the visible hardware cursor in the TUI."""
        if self.primary is None or not self.cursor_visible or self.col < 2:
            return None
        for row in range(self.row, -1, -1):
            line = self.screen[row]
            if line[:2] == ["›", " "]:
                return row
            if line[:2] != [" ", " "]:
                break
        return None

    def resize(self, rows: int, cols: int) -> None:
        if self.primary:
            self.primary.resize(rows, cols)
        old_lines = self.lines()
        old_rows = self.rows
        self.rows = rows
        self.cols = cols
        if rows < old_rows:
            removed_count = old_rows - rows
            if self.primary is None:
                self.scrollback.extend([list(line) for line in old_lines[:removed_count]])
            kept = old_lines[removed_count:]
            self.row = max(0, self.row - removed_count)
        else:
            added_count = rows - old_rows
            kept = (["" for _ in range(added_count)] + old_lines)
            self.row += added_count
        self.screen = []
        for line in kept:
            chars = list(line[:cols])
            self.screen.append(chars + [" "] * (cols - len(chars)))
        self.screen = self.screen[-rows:]
        self.row = min(self.row, rows - 1)
        self.col = min(self.col, cols - 1)
        self.pending_wrap = False

    def _consume_escape(self, text: str, index: int) -> int:
        if index + 1 >= len(text):
            return index
        marker = text[index + 1]
        if marker == "]":
            # OSC packets such as OSC 52 are terminal commands, not visible cells.
            bell = text.find("\x07", index + 2)
            st = text.find("\x1b\\", index + 2)
            if bell >= 0 and (st < 0 or bell < st):
                return bell + 1
            return st + 2 if st >= 0 else index
        if marker != "[":
            return min(len(text), index + 2)

        end = index + 2
        while end < len(text) and not ("@" <= text[end] <= "~"):
            end += 1
        if end >= len(text):
            return index

        params = text[index + 2:end].lstrip("?")
        parts = [int(part) if part.isdigit() else 0 for part in params.split(";") if part != ""]
        first = parts[0] if parts else 0
        count = first or 1
        final = text[end]

        if final == "A":
            self.row = max(0, self.row - count)
            self.pending_wrap = False
        elif final == "B":
            self.row = min(self.rows - 1, self.row + count)
            self.pending_wrap = False
        elif final == "C":
            self.col = min(self.cols - 1, self.col + count)
            self.pending_wrap = False
        elif final == "D":
            self.col = max(0, self.col - count)
        elif final == "G":
            self.col = min(self.cols - 1, max(0, count - 1))
        elif final in ("H", "f"):
            row = (parts[0] if len(parts) >= 1 and parts[0] else 1) - 1
            col = (parts[1] if len(parts) >= 2 and parts[1] else 1) - 1
            self.row = min(self.rows - 1, max(0, row))
            self.col = min(self.cols - 1, max(0, col))
            self.pending_wrap = False
        elif final == "K":
            start = 0 if first == 2 else self.col
            end_col = self.col + 1 if first == 1 else self.cols
            for col in range(start, end_col):
                self.screen[self.row][col] = " "
            self.pending_wrap = False
        elif final in ("h", "l") and text[index + 2:end] == "?7":
            self.autowrap = final == "h"
            self.pending_wrap = False
        elif final in ("h", "l") and text[index + 2:end] == "?25":
            self.cursor_visible = final == "h"
        elif final in ("h", "l") and text[index + 2:end] == "?1049":
            if final == "h" and self.primary is None:
                self.primary = TerminalModel(self.rows, self.cols)
                self.primary.screen, self.primary.scrollback = self.screen, self.scrollback
                self.primary.row, self.primary.col = self.row, self.col
                self.primary.cursor_visible = self.cursor_visible
                self.screen = [[" "] * self.cols for _ in range(self.rows)]
                self.scrollback = []
                self.row = self.col = 0
            elif final == "l" and self.primary:
                self.screen, self.scrollback = self.primary.screen, self.primary.scrollback
                self.row, self.col = self.primary.row, self.primary.col
                self.cursor_visible = self.primary.cursor_visible
                self.primary = None
            self.pending_wrap = False
        elif final == "J":
            if first == 3:
                self.scrollback.clear()
            elif first == 2:
                self.screen = [[" "] * self.cols for _ in range(self.rows)]
            elif first == 0:
                for col in range(self.col, self.cols):
                    self.screen[self.row][col] = " "
                for row in range(self.row + 1, self.rows):
                    self.screen[row] = [" "] * self.cols

        return end + 1

    def _line_feed(self) -> None:
        self.pending_wrap = False
        self.row += 1
        if self.row >= self.rows:
            removed = self.screen.pop(0)
            if self.primary is None:
                self.scrollback.append(removed)
            self.screen.append([" "] * self.cols)
            self.row = self.rows - 1

    def _put(self, char: str) -> None:
        width = char_width(char)
        if width <= 0:
            return
        if self.pending_wrap and self.autowrap:
            self.col = 0
            self._line_feed()
        self.pending_wrap = False
        self.screen[self.row][self.col] = char
        for offset in range(1, width):
            if self.col + offset < self.cols:
                self.screen[self.row][self.col + offset] = " "
        if self.col + width >= self.cols:
            self.pending_wrap = self.autowrap
            self.col = self.cols - 1
        else:
            self.col += width


def char_width(char: str) -> int:
    if unicodedata.combining(char):
        return 0
    return 2 if unicodedata.east_asian_width(char) in ("F", "W") else 1
