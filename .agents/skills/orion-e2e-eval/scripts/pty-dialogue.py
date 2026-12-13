"""Drive a configured Orion TUI or Terminal through a real POSIX PTY."""

from __future__ import annotations

import json
import os
import pty
import runpy
import subprocess
import sys
import termios
import time
from pathlib import Path


root = Path(__file__).resolve().parents[4]
sys.path.insert(0, str(root / "scripts" / "smoke"))


def turn_finished(profile: Path) -> bool:
    for logfile in profile.glob("projects/*/threads-v2/*.events.v1.jsonl"):
        for line in logfile.read_text(encoding="utf-8").splitlines():
            try:
                payload = json.loads(line)["event"]["payload"]
            except json.JSONDecodeError:
                continue
            if payload["type"] == "turn.committed":
                return True
    return False


def main() -> int:
    spec = json.load(sys.stdin)
    surface = spec["surface"]
    fixture = "tui-ui-pty-smoke.py" if surface == "tui" else "terminal-ui-pty-smoke.py"
    pty_helpers = runpy.run_path(str(root / "scripts" / "smoke" / fixture))
    rows, cols = 26, 110
    screen = pty_helpers["TerminalModel"](rows, cols)
    master, slave = pty.openpty()
    process = None
    proof = {"ready": False, "draftVisible": False, "answerVisible": False, "turnRecorded": False}
    try:
        pty_helpers["set_window_size"](slave, rows, cols)
        process = subprocess.Popen(
            [spec["binary"], "--ui", surface],
            cwd=spec["cwd"],
            stdin=slave,
            stdout=slave,
            stderr=slave,
            start_new_session=True,
            env={**os.environ, "TERM": "xterm-256color", "NO_COLOR": "1", "FORCE_COLOR": "0"},
        )
        os.close(slave)
        slave = None
        if surface == "terminal":
            booted = []
            try:
                pty_helpers["wait_for"](master, booted, "Ready. Terminal editor supports", timeout=15)
            except AssertionError:
                return 1
            for chunk in booted:
                screen.feed(chunk)

        # Check the rendered composer and raw-mode ownership before typing.
        deadline = time.monotonic() + (15 if surface == "tui" else 5)
        while time.monotonic() < deadline and process.poll() is None:
            screen.feed(pty_helpers["read_available"](master, timeout=0.1))
            flags = termios.tcgetattr(master)[3]
            composer_ready = surface != "tui" or screen.composer_start() is not None
            if composer_ready and not flags & (termios.ICANON | termios.ECHO):
                proof["ready"] = True
                break
        if not proof["ready"]:
            return 1
        os.write(master, spec["prompt"].encode("utf-8"))
        draft = "".join(spec["prompt"].split())
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline and process.poll() is None:
            screen.feed(pty_helpers["read_available"](master, timeout=0.1))
            # The terminal model pads the second cell of wide characters with a space.
            if draft in "".join("".join(screen.lines()).split()):
                proof["draftVisible"] = True
                break
        if not proof["draftVisible"]:
            return 1
        os.write(master, b"\r")
        deadline = time.monotonic() + spec["timeoutSeconds"]
        visible = screen.all_lines if surface == "tui" else screen.lines
        while time.monotonic() < deadline and process.poll() is None:
            screen.feed(pty_helpers["read_available"](master, timeout=0.12))
            proof["answerVisible"] |= spec["expectedAnswer"] in "\n".join(visible())
            if not proof["turnRecorded"] and turn_finished(Path(os.environ["ORION_CODE_CONFIG_DIR"])):
                proof["turnRecorded"] = True
                deadline = min(deadline, time.monotonic() + 2.0)
            if proof["answerVisible"] and proof["turnRecorded"]:
                return 0
        return 1
    finally:
        print(json.dumps(proof))
        if slave is not None:
            os.close(slave)
        if process is None:
            os.close(master)
        else:
            pty_helpers["stop_process"](process, master)


if __name__ == "__main__":
    sys.exit(main())
