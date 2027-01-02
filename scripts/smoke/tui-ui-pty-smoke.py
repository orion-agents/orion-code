#!/usr/bin/env python3
"""PTY smoke test for the explicit renderer-owned TUI."""

from __future__ import annotations

import base64
import errno
import fcntl
import hashlib
import json
import os
import pty
import re
import select
import shlex
import signal
import struct
import subprocess
import sys
import tempfile
import termios
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from pty_test_config import write_mock_orion_config
from pty_runner_identity import find_package_root, resolve_orion_command
from pty_terminal_screen import TerminalModel, char_width


ANSI_RE = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)|\x1b[()][A-Za-z0-9]")
SLASH_CANDIDATE_RE = re.compile(r"^\s*(?:›\s*)?(/[a-z][a-z0-9-]*)(?:\s|$)")
RUNNING_PHASE_RE = re.compile(r"\b(?:Working|Running tools|Running agents)\b")
ELAPSED_RE = re.compile(r"\b[0-9]+s\b")
SHELL_SENTINEL = "PREVIOUS SHELL"
ALT_UP = b"\x1b[1;3A"
DOWN = b"\x1b[B"
DELETE = b"\x1b[3~"
PAGE_UP = b"\x1b[5~"
PAGE_DOWN = b"\x1b[6~"
HOME = b"\x1b[H"
END = b"\x1b[F"
CTRL_T = b"\x14"
CTRL_O = b"\x0f"
OSC_52_CLIPBOARD_RE = re.compile(rb"\x1b\]52;c;([A-Za-z0-9+/]*={0,2})(?:\x07|\x1b\\)")
CLIPBOARD_MARKDOWN = """# Markdown Heading

## Secondary Heading

**bold** and *italic* 中文 🧭 with `inline code` and [docs](https://example.com)

> quoted text

- list item
- [x] verified fixture
- [ ] pending fixture

1. first ordered item
2. second ordered item

```javascript
const answer = 42;
```

```python
print("python block")
```

```diff
+added line
-removed line
@@ -1 +1 @@
```

| Key | Value | Status |
| --- | --- | --- |
| one | two | ready |"""
RESUMED_DURABLE_TAIL = "FULL-RESTORED-REPLY-TAIL"
# Cross the 64 KiB chat preview limit while fitting the rendered reply in one screen.
RESUMED_CLIPBOARD_MARKDOWN = (
    "# Persisted response\n\n**恢复会话 🧭**\n"
    + "\n" * (65 * 1024)
    + RESUMED_DURABLE_TAIL
)
LIVE_CLIPBOARD_PREFIX = "clipboard-live-partial"
LIVE_CLIPBOARD_SUFFIX = "\n\nclipboard-live-final"
MULTILINE_DRAFT = "line one\n第二行 🧭\nline three"
MULTILINE_SUBMISSION = "line one\n第二行 🧭\nline mid three"
V4_QUEUE_ORIGIN = "v4 exploration and queue fixture"
V4_QUEUE_PREFIX = "v4-queued-"


def strip_ansi(value: str) -> str:
    return ANSI_RE.sub("", value)


def set_window_size(fd: int, rows: int = 24, cols: int = 100) -> None:
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))


def read_available(fd: int, timeout: float = 0.05) -> bytes:
    chunks: list[bytes] = []
    while True:
        readable, _, _ = select.select([fd], [], [], timeout)
        if not readable:
            break
        try:
            chunk = os.read(fd, 65536)
        except OSError as exc:
            if exc.errno in (errno.EIO, errno.EBADF):
                break
            raise
        if not chunk:
            break
        chunks.append(chunk)
        timeout = 0
    return b"".join(chunks)


def wait_for(
    fd: int,
    output: list[bytes],
    needle: str | tuple[str, ...],
    timeout: float = 8.0,
    start_offset: int = 0,
) -> str:
    markers = (needle,) if isinstance(needle, str) else needle
    deadline = time.time() + timeout
    plain = ""
    while time.time() < deadline:
        output.append(read_available(fd))
        plain = strip_ansi(b"".join(output)[start_offset:].decode("utf-8", errors="replace"))
        for marker in markers:
            if marker in plain:
                return marker
        time.sleep(0.05)
    raise AssertionError(f"Timed out waiting for {needle!r}. Tail:\n{plain[-2000:]}")


def assert_ordered(haystack: str, needles: list[str]) -> None:
    cursor = 0
    for needle in needles:
        index = haystack.find(needle, cursor)
        if index < 0:
            raise AssertionError(f"Missing ordered text {needle!r}. Tail:\n{haystack[-3000:]}")
        cursor = index + len(needle)


def assert_user_submission_once(value: str, label: str, model: TerminalModel) -> None:
    # The terminal model stores the trailing cell of a wide CJK glyph as a
    # blank. Compare whitespace-free cell text so ASCII and CJK submissions use
    # the same exactly-once assertion.
    expected = re.sub(r"\s+", "", f"› {value}")
    matches = [
        line for line in model.lines()
        if re.sub(r"\s+", "", line) == expected
    ]
    if len(matches) != 1:
        raise AssertionError(
            f"{label}: expected one committed user row for {value!r}, observed {len(matches)}"
        )


def slash_candidate_rows(visible: str, composer_row: int) -> list[tuple[int, str]]:
    return [
        (row, match.group(1))
        for row, line in enumerate(visible.splitlines())
        if row > composer_row and (match := SLASH_CANDIDATE_RE.match(line))
    ]


def assert_composer(
    model: TerminalModel, label: str, expected_input: str | None = None
) -> int:
    lines = model.lines()
    visible = "\n".join(lines)
    start = model.composer_start()
    if start is None or model.row >= model.rows - 1:
        raise AssertionError(f"{label}: no editable draft above the footer:\n{visible}")
    prompts = [row for row, line in enumerate(lines) if line.startswith("› ")]
    if prompts != [start]:
        raise AssertionError(f"{label}: expected a single composer marker:\n{visible}")
    if not lines[-1].strip() or any(
        not line.startswith("  ") for line in lines[start + 1:-1]
    ):
        raise AssertionError(f"{label}: composer rows or footer are misplaced:\n{visible}")
    if expected_input is not None:
        draft = "".join(line[2:].rstrip() for line in lines[start:-1])
        if "".join(draft.split()) != "".join(expected_input.split()):
            raise AssertionError(f"{label}: expected draft {expected_input!r}:\n{visible}")
    return start


def activity_above_composer(visible: str, composer_start: int) -> str:
    if composer_start > 0:
        row = visible.splitlines()[composer_start - 1].strip()
        if RUNNING_PHASE_RE.search(row):
            return row
    return ""


class MockOpenAIHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    slash_stream_continue = threading.Event()
    clipboard_stream_continue = threading.Event()

    def log_message(self, _format: str, *_args: object) -> None:
        return

    def do_POST(self) -> None:
        if self.path != "/v1/chat/completions":
            self.send_error(404)
            return

        length = int(self.headers.get("content-length", "0"))
        body = self.rfile.read(length) if length else b""
        try:
            request = json.loads(body.decode("utf-8")) if body else {}
        except json.JSONDecodeError:
            request = {}

        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "close")
        self.end_headers()

        try:
            messages = request.get("messages", [])
            last_user_index = next(
                (
                    index
                    for index in range(len(messages) - 1, -1, -1)
                    if messages[index].get("role") == "user"
                ),
                -1,
            )
            last_user = (
                messages[last_user_index].get("content", "") if last_user_index >= 0 else ""
            )
            has_tool_result = any(
                message.get("role") == "tool" for message in messages[last_user_index + 1 :]
            )
            if last_user == V4_QUEUE_ORIGIN:
                results = [
                    json.loads(message["content"])
                    for message in messages[last_user_index + 1 :]
                    if message.get("role") == "tool"
                ]
                if not results:
                    self.write_fixture_tool_calls([
                        ("read_file", {"path": ".prettierrc", "maxLines": 5}),
                        ("glob", {"pattern": "cli-guide.md", "path": "docs"}),
                    ])
                elif len(results) == 2:
                    gate = shlex.quote(str(self.server.v4_tool_gate))
                    self.write_exec_tool_call(
                        "call-v4-gated-tool",
                        f"until test -f {gate}; do sleep 0.05; done; printf '%s%s\\n' v4-gated -tool-output",
                    )
                elif len(results) == 3:
                    self.write_fixture_tool_calls([
                        ("read_file", {"path": "does-not-exist-orion-v4-pty.txt"}),
                    ], first_id=3)
                else:
                    successful = [result.get("success") for result in results]
                    marker = "v4-tools-ok" if successful == [True, True, True, False] else "v4-tools-failed"
                    self.write_text_stream([marker], delay=0.04)
            elif last_user.startswith(V4_QUEUE_PREFIX):
                self.server.v4_user_requests.append(last_user)
                self.write_text_stream([f"v4-ack {last_user}"], delay=0.04)
            elif last_user == "queue origin":
                self.write_chunk({"content": "queue-origin-active "})
                self.server.queue_stream_continue.wait(timeout=15)
                self.write_text_stream(["queue-origin-finished"], delay=0.04)
            elif last_user == "stream revise":
                self.write_chunk({"content": "revision-stream-active "})
                if not self.server.steer_stream_continue.wait(timeout=15):
                    raise AssertionError("The PTY did not release the original sample")
                effect = shlex.quote(str(self.server.obsolete_steer_tool_effect))
                self.write_exec_tool_call("call-obsolete-after-steer", f"touch {effect}")
            elif last_user == "修正目标":
                users = [message.get("content") for message in messages if message.get("role") == "user"]
                matched = users.count("stream revise") == 1 and users.count(last_user) == 1
                marker = "revision-final-response" if matched else "revision-context-invalid"
                self.write_text_stream([marker], delay=0.05)
            elif last_user == "steer during running tool":
                gate = shlex.quote(str(self.server.steer_tool_gate))
                effect = shlex.quote(str(self.server.steer_tool_effect))
                self.write_exec_tool_call(
                    "call-tool-live-when-steered",
                    f"printf 'ran\\n' >> {effect}; until test -f {gate}; do sleep 0.05; done; "
                    "printf '%s%s\\n' steered-tool -receipt",
                )
            elif last_user == "use the running tool result":
                completed = [
                    json.loads(message["content"])
                    for message in messages
                    if message.get("role") == "tool"
                    and message.get("tool_call_id") == "call-tool-live-when-steered"
                ]
                matched = (
                    len(completed) == 1
                    and completed[0].get("success") is True
                    and "steered-tool-receipt" in completed[0].get("output", "")
                )
                marker = "steered-tool-result-kept" if matched else "steered-tool-result-lost"
                self.write_text_stream([marker], delay=0.04)
            elif "default exec probe" in last_user and has_tool_result:
                receipt = next(
                    message for message in messages[last_user_index + 1 :]
                    if message.get("role") == "tool"
                )
                result = json.loads(receipt.get("content", "{}"))
                exec_passed = result.get("success") is True and "deploy-check" in result.get("output", "")
                marker = "default-exec-completed" if exec_passed else "default-exec-failed"
                self.write_text_stream([marker], delay=0.05)
            elif last_user == "resize during tool":
                if has_tool_result:
                    receipt = next(
                        message for message in messages[last_user_index + 1 :]
                        if message.get("role") == "tool"
                    )
                    result = json.loads(receipt.get("content", "{}"))
                    finished = result.get("success") is True and "resize-gate-released" in result.get("output", "")
                    marker = "active-tool-resize-finished" if finished else "active-tool-resize-failed"
                    self.write_text_stream([marker], delay=0.05)
                else:
                    gate = shlex.quote(str(self.server.resize_tool_gate))
                    self.write_exec_tool_call(
                        "call-active-resize",
                        f"while [ ! -f {gate} ]; do sleep 0.05; done; "
                        "printf '%s%s\\n' resize-console -receipt resize-gate -released",
                    )
            elif has_tool_result:
                self.write_text_stream(["tool-final-response "], delay=0.05)
            elif "tool order test" in last_user:
                self.write_tool_call_stream()
            elif "markdown render test" in last_user:
                self.write_markdown_stream()
            elif "long output test" in last_user:
                self.write_long_tool_output_stream()
            elif "default exec probe" in last_user:
                self.write_default_exec_stream()
            elif "config repaired probe" in last_user:
                self.write_text_stream(["config-repaired-answer"], delay=0.35)
            elif last_user == "narrow status probe":
                self.write_chunk({"content": "narrow-status-active "})
                time.sleep(1.1)
                self.write_text_stream(["narrow-status-complete"], delay=0.01)
            elif last_user == "slash menu history probe":
                self.write_text_stream([
                    "The earlier answer should stay on its original row.\n"
                    "slash-menu-history-final"
                ], delay=0.01)
            elif last_user == "slash menu streaming probe":
                self.write_chunk({"content": "slash-menu-stream-first"})
                self.slash_stream_continue.wait(10)
                self.write_text_stream(["\nslash-menu-stream-final"], delay=0)
            elif last_user == "clipboard active stream probe":
                self.write_chunk({"reasoning_content": "clipboard-private-reasoning-marker"})
                self.write_chunk({"content": LIVE_CLIPBOARD_PREFIX})
                self.clipboard_stream_continue.wait(20)
                self.write_text_stream([LIVE_CLIPBOARD_SUFFIX], delay=0)
            elif last_user == "thinking history resize":
                self.write_chunk({
                    "reasoning_content": "THINKING-REFLOW-START 对话布局检查\n"
                    + "The history detail should follow the current terminal width. " * 6
                    + "\nTHINKING-REFLOW-END"
                })
                self.write_text_stream(["thinking-history-final-answer"], delay=0.1)
            elif last_user == "escape interrupt test":
                self.write_text_stream(["escape-turn-started ", "escape-turn-finished"], delay=1.0)
            elif last_user == "long session reasoning-only probe":
                self.write_chunk({"reasoning_content": "reasoning-only-session-probe"})
                self.write_chunk(
                    {},
                    finish_reason="stop",
                    usage={"prompt_tokens": 12, "completion_tokens": 4},
                )
            elif last_user == "long session recovery probe":
                self.write_text_stream(["long-session-visible-reply"], delay=0.05)
            elif "queued follow-up" in last_user:
                self.write_text_stream(["queued-followup-response "], delay=0.05)
            elif last_user == MULTILINE_SUBMISSION:
                self.write_text_stream(["multiline-exact-receipt"], delay=0.05)
            else:
                self.write_text_stream([
                    "first-response-part-1 ",
                    "first-response-part-2 ",
                    "first-response-part-3 ",
                    "first-response-part-4 ",
                ], delay=0.35)
            self.wfile.write(b"data: [DONE]\n\n")
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            return

    def write_text_stream(self, chunks: list[str], delay: float) -> None:
        for chunk in chunks:
            self.write_chunk({"content": chunk})
            time.sleep(delay)

        self.write_chunk(
            {},
            finish_reason="stop",
            usage={"prompt_tokens": 12, "completion_tokens": 4},
        )

    def write_chunk(self, delta: dict, finish_reason: str | None = None, usage: dict | None = None) -> None:
        payload = {
            "id": "chatcmpl-orion-code-tui-pty",
            "object": "chat.completion.chunk",
            "created": int(time.time()),
            "model": "mock-tui-stream",
            "choices": [{"index": 0, "delta": delta, "finish_reason": finish_reason}],
        }
        if usage is not None:
            payload["usage"] = usage
        self.wfile.write(f"data: {json.dumps(payload)}\n\n".encode("utf-8"))
        self.wfile.flush()

    def write_tool_call_stream(self) -> None:
        self.write_chunk({"content": "tool-intro-before-call "})
        time.sleep(0.05)
        self.write_chunk({
            "tool_calls": [{
                "index": 0,
                "id": "call-list-files",
                "type": "function",
                "function": {"name": "list_files", "arguments": "{\"path\":\".\",\"maxDepth\":0}"},
            }],
        })
        time.sleep(0.05)
        self.write_chunk(
            {},
            finish_reason="tool_calls",
            usage={"prompt_tokens": 12, "completion_tokens": 4},
        )

    def write_long_tool_output_stream(self) -> None:
        """Generate text taller than the viewport without invoking tools."""
        long_lines = [f"### line-{i:04d} " + f"long-output-{'word-' * 20}" + f" end-line-{i:04d}" for i in range(40)]
        for line in long_lines:
            self.write_chunk({"content": line + "\n"})
            time.sleep(0.02)
        self.write_chunk(
            {},
            finish_reason="stop",
            usage={"prompt_tokens": 12, "completion_tokens": 4},
        )

    def write_markdown_stream(self) -> None:
        self.write_text_stream([CLIPBOARD_MARKDOWN], delay=0.05)

    def write_default_exec_stream(self) -> None:
        self.write_chunk({"reasoning_content": "Checking workspace status. " * 40})
        self.write_chunk({"content": "I will run a command to check the deploy status.\n\n"})
        time.sleep(0.05)
        self.write_exec_tool_call("call-exec", "echo deploy-check")

    def write_exec_tool_call(self, call_id: str, command: str) -> None:
        self.write_chunk({
            "tool_calls": [{
                "index": 0,
                "id": call_id,
                "type": "function",
                "function": {
                    "name": "exec_command",
                    "arguments": json.dumps({"command": command}),
                },
            }],
        })
        time.sleep(0.05)
        self.write_chunk(
            {},
            finish_reason="tool_calls",
            usage={"prompt_tokens": 12, "completion_tokens": 4},
        )

    def write_fixture_tool_calls(self, calls: list[tuple[str, dict]], first_id: int = 0) -> None:
        self.write_chunk({
            "tool_calls": [
                {
                    "index": index,
                    "id": f"call-v4-{first_id + index}",
                    "type": "function",
                    "function": {"name": name, "arguments": json.dumps(args)},
                }
                for index, (name, args) in enumerate(calls)
            ],
        })
        self.write_chunk(
            {},
            finish_reason="tool_calls",
            usage={"prompt_tokens": 12, "completion_tokens": 4},
        )


def start_mock_openai_server() -> tuple[ThreadingHTTPServer, str]:
    server = ThreadingHTTPServer(("127.0.0.1", 0), MockOpenAIHandler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    host, port = server.server_address
    return server, f"http://{host}:{port}/v1"


def encode_project_path(project_path: Path) -> str:
    normalized = str(project_path).replace("\\", "/")
    encoded = re.sub(r"[^A-Za-z0-9]+", "-", normalized).strip("-")
    suffix = hashlib.sha256(normalized.encode("utf-8")).hexdigest()[:8]
    return f"{encoded or 'root'}-{suffix}"


def seed_resume_sessions(config_dir: str, repo: Path, orion_command: list[str]) -> list[str]:
    project_path = repo.resolve()
    sessions_dir = Path(config_dir) / "projects" / encode_project_path(project_path) / "sessions"
    sessions_dir.mkdir(parents=True, exist_ok=True)
    foreign_project = Path(config_dir).resolve() / "v4-foreign-project"
    foreign_project.mkdir()
    foreign_sessions = Path(config_dir) / "projects" / encode_project_path(foreign_project) / "sessions"
    foreign_sessions.mkdir(parents=True)
    session_ids: list[str] = []
    base_time = int(time.time() * 1000)

    for index in range(1013):
        session_id = str(uuid.uuid4())
        session_ids.append(session_id)
        updated_at = base_time - index * 1000
        foreign = index == 1012
        label = (
            "跨项目预览"
            if foreign
            else f"resume fixture {index + 1}" if index < 12 else f"catalog item {index:04d}"
        )
        project = foreign_project if foreign else project_path
        # A long restored session exercises the visible tail and the older
        # records in the renderer's bounded resume window.
        if index == 2:
            messages = [
                {
                    "role": "user",
                    "content": f"long-resume-{i:03d}",
                    "timestamp": updated_at - (160 - i) * 1000,
                }
                for i in range(160)
            ]
        else:
            messages = [{
                "role": "user",
                "content": f"{label} " + ("V4-FOREIGN-CONTENT" if foreign else "content"),
                "timestamp": updated_at,
            }]
        if index == 0:
            messages.append({
                "role": "assistant",
                "content": RESUMED_CLIPBOARD_MARKDOWN,
                "timestamp": updated_at,
            })
        meta = {
            "id": session_id,
            "projectPath": str(project),
            "projectKey": encode_project_path(project),
            "cwd": str(project),
            "model": "mock-tui-stream",
            "startTime": updated_at,
            "createdAt": time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(updated_at / 1000)),
            "updatedAt": updated_at,
            "updatedAtIso": time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(updated_at / 1000)),
            "messageCount": len(messages),
            "historySizeBytes": sum(len(json.dumps(m)) for m in messages),
            "tokenCount": 0,
            "cost": 0,
            "name": label,
            "taskSummary": label,
        }
        directory = foreign_sessions if foreign else sessions_dir
        (directory / f"{session_id}.json").write_text(json.dumps(meta), encoding="utf-8")
        (directory / f"{session_id}.jsonl").write_text(
            "\n".join(json.dumps(message) for message in messages) + "\n",
            encoding="utf-8",
        )

    # Test history paging and copying against the same authoritative Thread
    # facts used by the selected runner, before Orion opens the sessions.
    thread_sessions = [session_ids[0], session_ids[2]]
    loader = ["node"]
    if len(orion_command) == 1:
        package = find_package_root(Path(orion_command[0]))
        module = package / "dist" / "runtime" / "legacy-thread-materializer.js"
    else:
        loader.extend(["-r", "ts-node/register/transpile-only"])
        module = project_path / "src" / "runtime" / "legacy-thread-materializer.ts"
    subprocess.run(
        [
            *loader,
            "-e",
            """
const [modulePath, projectPath, ...sessionIds] = process.argv.slice(1);
const { materializeLegacyThreadV1 } = require(modulePath);
const { loadThreadSessionSnapshotPageV1 } = require(
  modulePath.replace('legacy-thread-materializer', 'thread-session-view')
);
for (const sessionId of sessionIds) {
  materializeLegacyThreadV1({ projectPath, sessionId });
  if (!loadThreadSessionSnapshotPageV1(projectPath, sessionId, undefined, 40)) {
    throw new Error('Could not seed authoritative index for PTY preview');
  }
}
""",
            str(module),
            str(project_path),
            *thread_sessions,
        ],
        cwd=repo,
        env={**os.environ, "ORION_CODE_CONFIG_DIR": config_dir, "ORION_CODE_DISABLE_ENV_FILES": "1"},
        check=True,
        timeout=15,
    )
    for session_id in thread_sessions:
        (sessions_dir / f"{session_id}.jsonl").unlink()

    return session_ids


def spawn_orion(
    repo: Path, config_dir: str, command: list[str], rows: int = 24, cols: int = 100
) -> tuple[subprocess.Popen[bytes], int, int]:
    master, slave = pty.openpty()
    set_window_size(slave, rows=rows, cols=cols)
    os.write(slave, (SHELL_SENTINEL + "\n" + "shell output row\n" * rows).encode("ascii"))
    env = os.environ.copy()
    # Request terminal-host clipboard delivery. This test only reads the OSC
    # frame from its PTY master and leaves the system pasteboard alone.
    env.pop("TMUX", None)
    env.pop("TMUX_PANE", None)
    env.update(
        {
            "ORION_CODE_CONFIG_DIR": config_dir,
            "ORION_CODE_DISABLE_ENV_FILES": "1",
            "TERM": "xterm-256color",
            "NO_COLOR": "1",
            "FORCE_COLOR": "0",
            "ORION_CODE_API_KEY": "sk-orion-code-tui-pty",
            "SSH_CONNECTION": "127.0.0.1 62222 127.0.0.1 22",
            # Stale renderer env values must not override the product default.
            "ORION_CODE_UI": "terminal",
            "ORION_CODE_UI_RENDERER": "terminal",
        }
    )
    process = subprocess.Popen(
        command,
        cwd=repo,
        stdin=slave,
        stdout=slave,
        stderr=slave,
        env=env,
        start_new_session=True,
    )
    return process, master, slave


def stop_process(process: subprocess.Popen[bytes], master: int | None, slave: int | None = None) -> None:
    if master is not None:
        try:
            os.close(master)
        except OSError:
            pass
    if slave is not None:
        try:
            os.close(slave)
        except OSError:
            pass
    if process.poll() is None:
        try:
            os.killpg(process.pid, signal.SIGTERM)
        except OSError:
            process.kill()
    try:
        process.wait(timeout=5)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except OSError:
            process.kill()
        process.wait(timeout=5)


def main() -> int:
    repo = Path(__file__).resolve().parents[2]
    orion_command = resolve_orion_command(repo, ["npm", "run", "start"])
    mock_server, mock_base_url = start_mock_openai_server()
    config_dir = tempfile.mkdtemp(prefix="orion-code-tui-pty-")
    resize_tool_gate = Path(config_dir) / "release-active-resize-tool"
    mock_server.resize_tool_gate = resize_tool_gate
    mock_server.v4_tool_gate = Path(config_dir) / "release-v4-tool"
    mock_server.v4_user_requests = []
    mock_server.queue_stream_continue = threading.Event()
    mock_server.steer_stream_continue = threading.Event()
    mock_server.obsolete_steer_tool_effect = Path(config_dir) / "obsolete-steer-tool-ran"
    mock_server.steer_tool_gate = Path(config_dir) / "release-steered-tool"
    mock_server.steer_tool_effect = Path(config_dir) / "steered-tool-runs"
    write_mock_orion_config(
        config_dir,
        base_url=mock_base_url,
        model="mock-tui-stream",
    )
    resume_session_ids = seed_resume_sessions(config_dir, repo, orion_command)
    target_resume_session_id = resume_session_ids[2]
    project_storage = Path(config_dir) / "projects" / encode_project_path(repo.resolve())
    launched_at = time.monotonic()
    process, master, slave = spawn_orion(repo, config_dir, orion_command)
    output: list[bytes] = []
    model = TerminalModel(rows=24, cols=100)
    consumed = 0
    screen_dir = os.environ.get("ORION_PTY_SCREEN_DIR")
    if screen_dir:
        Path(screen_dir).mkdir(parents=True, exist_ok=True)

    def sync_screen() -> str:
        nonlocal consumed
        output.append(read_available(master, timeout=0.1))
        raw = b"".join(output)
        model.feed(raw[consumed:])
        consumed = len(raw)
        return "\n".join(model.lines())

    def thread_events(session_id: str) -> list[dict]:
        threads = project_storage / "threads-v2"
        binding = json.loads((threads / "index.v1.json").read_text(encoding="utf-8"))
        thread_id = binding["sessions"][session_id]["threadId"]
        log = threads / f"{thread_id}.events.v1.jsonl"
        records = [json.loads(line) for line in log.read_text(encoding="utf-8").splitlines()]
        return [record.get("event", record) for record in records]

    def assert_steered_turn(original: str, correction: str) -> list[dict]:
        events = thread_events(target_resume_session_id)
        started = [
            event for event in events
            if event["payload"]["type"] == "turn.started"
            and event["payload"]["data"].get("input") in (original, correction)
        ]
        steered = [
            event for event in events
            if event["payload"]["type"] == "turn.steered"
            and event["payload"]["data"]["input"] == correction
        ]
        if len(started) != 1 or len(steered) != 1 or started[0]["turnId"] != steered[0]["turnId"]:
            raise AssertionError(f"Enter forked or lost a turn: {started!r} {steered!r}")
        turn_events = [event for event in events if event.get("turnId") == started[0]["turnId"]]
        event_types = [event["payload"]["type"] for event in turn_events]
        if event_types.count("turn.completed") != 1 or any(
            event_type in event_types
            for event_type in ("turn.interrupt_requested", "turn.interrupted", "turn.failed")
        ):
            raise AssertionError(f"Steered turn did not complete once: {event_types!r}")
        user_item_id = steered[0]["payload"]["data"]["itemId"]
        user_completions = [
            event["payload"]["data"].get("content")
            for event in turn_events
            if event["payload"]["type"] == "item.completed" and event.get("itemId") == user_item_id
        ]
        if user_completions != [correction]:
            raise AssertionError(f"Expected one durable steered user item, got {user_completions!r}")
        return turn_events

    def wait_for_composer(
        label: str,
        expected_input: str | None = None,
        timeout: float = 5.0,
        *,
        working: bool | None = None,
        after_full_repaint: int | None = None,
    ) -> int:
        """Poll complete terminal paints for the editable composer and footer."""
        deadline = time.monotonic() + timeout
        last_exc: Exception | None = None
        while time.monotonic() < deadline:
            visible = sync_screen()
            try:
                if after_full_repaint is not None and model.full_repaint_count <= after_full_repaint:
                    raise AssertionError(f"{label}: waiting for a complete full repaint:\n{visible}")
                row = assert_composer(model, label, expected_input)
                if working is not None and bool(activity_above_composer(visible, row)) != working:
                    raise AssertionError(f"{label}: expected working={working}:\n{visible}")
                return row
            except AssertionError as exc:
                last_exc = exc
                time.sleep(0.05)
        assert last_exc is not None
        raise last_exc

    def wait_for_visible(needle: str, label: str, timeout: float = 8.0) -> str:
        """Check the terminal grid rather than text from superseded frames."""
        deadline = time.monotonic() + timeout
        visible = sync_screen()
        while needle not in visible and time.monotonic() < deadline:
            visible = sync_screen()
        if needle not in visible:
            raise AssertionError(f"{label}: {needle!r} is absent from the current screen:\n{visible}")
        return visible

    def open_transcript() -> str:
        os.write(master, CTRL_T)
        visible = wait_for_visible("Transcript", "Ctrl+T did not open the transcript")
        if not visible.splitlines()[0].strip().startswith("Transcript") or model.cursor_visible:
            raise AssertionError(f"Ctrl+T did not give the transcript control of the screen:\n{visible}")
        return visible

    def close_transcript(expected_input: str | None = None, *, key: bytes = CTRL_T) -> None:
        os.write(master, key)
        wait_for_composer("after closing the transcript", expected_input)

    def clipboard_frames(start_offset: int) -> list[bytes]:
        raw = b"".join(output)[start_offset:]
        return [base64.b64decode(match, validate=True) for match in OSC_52_CLIPBOARD_RE.findall(raw)]

    def expect_clipboard(expected_text: str, label: str) -> None:
        sync_screen()
        start = len(b"".join(output))
        os.write(master, CTRL_O)
        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline:
            sync_screen()
            frames = clipboard_frames(start)
            if frames:
                if frames != [expected_text.encode("utf-8")]:
                    raise AssertionError(f"{label}: wrong clipboard payload {frames!r}")
                return
        raise AssertionError(f"{label}: Ctrl+O produced no terminal clipboard payload")

    def expect_no_clipboard(start_offset: int, label: str) -> None:
        deadline = time.monotonic() + 0.25
        while time.monotonic() < deadline:
            sync_screen()
            if clipboard_frames(start_offset):
                raise AssertionError(f"{label}: sent an unexpected clipboard payload")

    def page_until(needle: str, key: bytes, label: str) -> list[str]:
        pages = [sync_screen()]
        for _ in range(12):
            if needle in pages[-1]:
                return pages
            os.write(master, key)
            deadline = time.monotonic() + 1
            while time.monotonic() < deadline:
                visible = sync_screen()
                if visible != pages[-1]:
                    pages.append(visible)
                    break
            else:
                break
        if needle not in pages[-1]:
            raise AssertionError(f"{label}: could not page to {needle!r}:\n{pages[-1]}")
        return pages

    def tab_complete(label: str, expect_substr: str, timeout: float = 3.0) -> None:
        """Send Tab and poll until the picker completion text appears.

        The picker opens and populates asynchronously; a single Tab + fixed
        sleep can land before the completion is rendered. Poll instead so the
        check only fails when completion genuinely never happens.
        """
        os.write(master, b"\t")
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            sync_screen()
            row = model.composer_start()
            if row is not None and model.lines()[row][2:].strip() == expect_substr:
                return
        visible = sync_screen()
        raise AssertionError(
            f"TUI {label} Tab completion did not update the prompt:\n{visible}"
        )

    def wait_for_slash_draft(
        draft: str, candidate: str | None = None, *, working: bool = False
    ) -> str:
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            visible = sync_screen()
            lines = visible.splitlines()
            row = model.composer_start()
            if row is None or row != model.row:
                continue
            names = [name for _, name in slash_candidate_rows(visible, row)]
            picker_matches = (
                candidate in names
                if candidate
                else not names and row == model.rows - 2 and bool(lines[-1].strip())
            )
            if (
                lines[row][2:].rstrip() == draft
                and picker_matches
                and working == bool(activity_above_composer(visible, row))
            ):
                return visible
        raise AssertionError(
            f"Expected draft {draft!r}, candidate {candidate!r}, working={working}:\n{visible}"
        )

    def record_screen(name: str) -> None:
        if not screen_dir:
            return
        directory = Path(screen_dir)
        (directory / f"{name}.txt").write_text("\n".join(model.lines()) + "\n", encoding="utf-8")
        (directory / f"{name}.scrollback.txt").write_text(
            "\n".join((model.primary or model).scrollback_lines()) + "\n", encoding="utf-8"
        )

    def resize_screen(rows: int, cols: int) -> int:
        sync_screen()
        before_resize = model.full_repaint_count
        model.resize(rows=rows, cols=cols)
        set_window_size(slave, rows=rows, cols=cols)
        os.killpg(process.pid, signal.SIGWINCH)
        return before_resize

    def last_active(project: Path) -> bytes | None:
        path = Path(config_dir) / "projects" / encode_project_path(project.resolve()) / "last-active-session.json"
        return path.read_bytes() if path.exists() else None

    def assert_slash_menu_stays_local(label: str) -> None:
        before = wait_for_slash_draft("")
        shell = model.shell_lines()
        before_cursor = (model.row, model.col)
        record_screen(f"{label}-before")

        os.write(master, b"/resum")
        opened = wait_for_slash_draft("/resum", "/resume")
        input_row = model.row
        shell_open = model.shell_lines()
        record_screen(f"{label}-open")

        os.write(master, b"\x1b[D")
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            sync_screen()
            if model.cursor_visible and model.col == before_cursor[1] + len("/resum") - 1:
                cursor_before_escape = (model.row, model.col)
                break
        else:
            raise AssertionError(f"{label}: Left arrow did not move the draft caret")
        os.write(master, b"\x1b")
        closed = wait_for_slash_draft("/resum")
        closed_cursor = (model.row, model.col)
        record_screen(f"{label}-escape")

        expected_row = input_row + 1
        candidates = slash_candidate_rows(opened, input_row)
        mismatches = []
        if input_row != before_cursor[0] or closed_cursor[0] != before_cursor[0]:
            mismatches.append(f"one-row menu moved the input from row {before_cursor[0]}")
        if candidates != [(expected_row, "/resume")] or 'Commands "resum"' in opened:
            mismatches.append(f"expected only /resume at row {expected_row}, got {candidates}")
        if shell_open != shell or model.shell_lines() != shell:
            mismatches.append("opening or dismissing the menu changed the shell buffer")
        history = before.splitlines()[:input_row]
        if opened.splitlines()[:input_row] != history or closed.splitlines()[:input_row] != history:
            mismatches.append("one-row menu changed the visible conversation")
        if cursor_before_escape[0] != before_cursor[0] or closed_cursor != cursor_before_escape:
            mismatches.append(
                f"caret moved between rows or on Esc: {before_cursor} -> "
                f"{cursor_before_escape} -> {closed_cursor}"
            )
        if mismatches:
            raise AssertionError(f"{label}: " + "\n".join(mismatches) + f"\n--- menu ---\n{opened}")

        os.write(master, b"\x1b[Ce")
        wait_for_slash_draft("/resume", "/resume")
        os.write(master, b"\x15")
        wait_for_slash_draft("")
        print(
            f"SLASH_MENU_{label.upper()}_OK input_row={input_row + 1} "
            f"scrollback_rows={len((model.primary or model).scrollback_lines())}",
            flush=True,
        )

    def check_slash_menu_navigation() -> None:
        def selected_name(visible: str) -> str | None:
            lines = visible.splitlines()
            return next(
                (name for row, name in slash_candidate_rows(visible, model.row)
                 if lines[row].startswith("› ")),
                None,
            )

        os.write(master, b"/res")
        original = wait_for_slash_draft("/res", "/resume")
        allowed = {"/research", "/resume"}
        candidate_rows = slash_candidate_rows(original, model.row)
        names = {name for _, name in candidate_rows}
        selected = selected_name(original)
        if names != allowed or selected not in allowed:
            raise AssertionError(f"Expected only the two /res candidates:\n{original}")
        if [row for row, _ in candidate_rows] != [model.row + 1, model.row + 2]:
            raise AssertionError(f"Command choices do not follow the editor:\n{original}")
        record_screen("navigation-prefix")
        os.write(master, b"\x1b[B")
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            visible = sync_screen()
            next_selected = selected_name(visible)
            if next_selected in allowed and next_selected != selected:
                break
        else:
            raise AssertionError(f"Down arrow did not select the second command:\n{visible}")
        changed = [
            row for row, (before, after) in enumerate(zip(original.splitlines(), visible.splitlines()))
            if before != after
        ]
        if not set(changed).issubset({row for row, _ in candidate_rows}):
            raise AssertionError(f"Down arrow changed rows outside the command menu: {changed}")
        record_screen("navigation-down")
        tab_complete("selected slash command", next_selected)

    def check_slash_menu_during_stream() -> None:
        os.write(master, b"\x15slash menu streaming probe\r")
        wait_for_visible("slash-menu-stream-first", "streaming slash menu fixture")
        wait_for_slash_draft("", working=True)
        before_row = model.row
        shell = model.shell_lines()
        record_screen("stream-before")
        try:
            os.write(master, b"/resum")
            visible = wait_for_slash_draft("/resum", "/resume", working=True)
            if model.row != before_row:
                raise AssertionError("Opening the command menu moved the composer during streaming")
            if slash_candidate_rows(visible, model.row) != [(model.row + 1, "/resume")]:
                raise AssertionError(f"Streaming command menu is outside its footer slot:\n{visible}")
            if model.shell_lines() != shell:
                raise AssertionError("Opening the command menu wrote to the shell during streaming")
            record_screen("stream-open")
            clipboard_start = len(b"".join(output))
            os.write(master, CTRL_T + CTRL_O)
            expect_no_clipboard(clipboard_start, "Ctrl+O in the slash picker")
            wait_for_slash_draft("/resum", "/resume", working=True)
            print("SHORTCUT_POPUP_PRECEDENCE_OK", flush=True)

            active_before = last_active(repo)
            os.write(master, b"\x15/resume " + target_resume_session_id.encode("ascii") + b"\r")
            wait_for_visible("Read-only", "Busy /resume did not open a read-only preview")
            wait_for_visible("long-resume-159", "Busy /resume did not preview the indexed target")
            os.write(master, b"\r\x1b")
            wait_for_composer("after cancelling a busy preview", "", working=True)

            draft = "held session preview draft"
            os.write(master, draft.encode("ascii") + b"\x1b[D")
            wait_for_composer("before session preview", draft, working=True)
            draft_column = model.col
            os.write(master, b"\x10")
            wait_for_visible("Read-only", "Ctrl+P did not open the busy picker")

            # Leave the saved metadata visible, but temporarily remove the legacy transcript.
            log = (
                Path(config_dir) / "projects" / encode_project_path(repo.resolve()) / "sessions"
                / f"{resume_session_ids[1]}.jsonl"
            )
            displaced = log.with_suffix(".unavailable")
            log.rename(displaced)
            try:
                os.write(master, resume_session_ids[1].encode("ascii"))
                wait_for_visible("history unavailable", "Unavailable preview did not settle")
            finally:
                displaced.rename(log)
            os.write(master, b"\x15" + target_resume_session_id.encode("ascii"))
            wait_for_visible("long-resume-159", "Picker could not recover from unavailable history")
            if last_active(repo) != active_before:
                raise AssertionError("Preview activated a different conversation")
            record_screen("busy-session-preview")
        finally:
            MockOpenAIHandler.slash_stream_continue.set()

        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            visible = sync_screen()
            if "Read-only" in visible and "active turn running" not in visible:
                break
        else:
            raise AssertionError(f"The turn did not settle while the preview was open:\n{visible}")
        os.write(master, b"\r")
        wait_for_visible("long-resume-159", "Enter activated a settled read-only preview")
        if last_active(repo) != active_before:
            raise AssertionError("Enter changed the active session from read-only preview")
        os.write(master, b"\x1b")
        wait_for_composer("after returning from the settled preview", draft, working=False)
        if model.col != draft_column:
            raise AssertionError("The preview lost the original draft caret")
        record_screen("stream-escape")
        wait_for_visible("slash-menu-stream-first", "TUI lost the initial streamed output")
        wait_for_visible("slash-menu-stream-final", "TUI lost the final streamed output")
        os.write(master, b"\x15")
        wait_for_slash_draft("")
        print("LIVE_SESSION_PREVIEW_OK", flush=True)
        print("SLASH_MENU_STREAM_OK", flush=True)

    try:
        wait_for(master, output, "ORION CODE | 猎户座", timeout=20)
        wait_for(master, output, "/ commands", timeout=20)
        wait_for_slash_draft("")
        if model.primary is None or sum(SHELL_SENTINEL in row for row in model.shell_lines()) != 1:
            raise AssertionError("TUI did not isolate its screen from the existing shell history")
        cold_picker_started = time.monotonic()
        os.write(master, b"/resume\r")
        wait_for_visible("Search sessions", "The first session picker did not open")
        cold_visible_at = time.monotonic()
        print(
            f"V4_COLD_PICKER_OK launch_to_picker_ms={(cold_visible_at - launched_at) * 1000:.0f} "
            f"command_to_picker_ms={(cold_visible_at - cold_picker_started) * 1000:.0f}",
            flush=True,
        )
        os.write(master, b"\x1b")
        wait_for_composer("after closing the first session picker", "")
        empty_copy_start = len(b"".join(output))
        os.write(master, CTRL_O)
        copy_notice = wait_for(
            master, output, ("No agent response to copy", "Orion Code Tool Inspector"),
            timeout=5, start_offset=empty_copy_start,
        )
        if copy_notice != "No agent response to copy":
            raise AssertionError("Ctrl+O still opens the old inspector before the first response")
        expect_no_clipboard(empty_copy_start, "Ctrl+O before the first completed reply")
        wait_for_composer("after copying an empty conversation")
        print("COPY_EMPTY_CONVERSATION_OK", flush=True)
        os.write(master, b"slash menu history probe\r")
        wait_for_visible("slash-menu-history-final", "slash menu fixture answer")
        assert_slash_menu_stays_local("short")
        check_slash_menu_navigation()
        for draft in ("/resume older session", "/tmp/orion-pty-note"):
            os.write(master, b"\x15" + draft.encode("ascii"))
            visible = wait_for_slash_draft(draft)
            if "No matching commands" in visible:
                raise AssertionError(f"Command suggestions reopened for {draft!r}:\n{visible}")
        os.write(master, b"\x15/no-such-orion-command")
        wait_for_slash_draft("/no-such-orion-command")
        check_slash_menu_during_stream()
        if "--slash-menu-only" in sys.argv[1:]:
            return 0

        # Shift+Tab is a fixed product shortcut. It cycles the base Agent mode
        # without modifying the draft or stealing ordinary Tab completion.
        wait_for(master, output, "BUILD", timeout=8)
        os.write(master, b"mode-draft")
        wait_for(master, output, "mode-draft", timeout=5)
        os.write(master, b"\x1b[Z")
        wait_for(master, output, "PLAN", timeout=5)
        wait_for(master, output, "mode-draft", timeout=5)
        os.write(master, b"\x1b[Z")
        wait_for(master, output, "AUTO", timeout=5)
        os.write(master, b"\x1b[Z")
        wait_for(master, output, "BUILD", timeout=5)
        os.write(master, b"\x15")
        wait_for_composer("after mode cycle")

        model.resize(rows=16, cols=42)
        set_window_size(slave, rows=16, cols=42)
        os.killpg(process.pid, signal.SIGWINCH)
        wait_for_composer("at 42 columns")
        head = "prefix-" * 15 + "LEFT"
        tail = "RIGHT" + "-following-text" * 5
        draft = head + tail
        os.write(master, b"\x1b[200~" + draft.encode("ascii") + b"\x1b[201~")
        os.write(master, b"\x1b[D" * len(tail))

        def assert_wrapped_draft(stage: str) -> int:
            deadline = time.monotonic() + 5.0
            while time.monotonic() < deadline:
                sync_screen()
                lines = model.lines()
                start = model.composer_start()
                if start is None or model.row >= model.rows - 1:
                    continue
                pieces = [line[2:].rstrip() for line in lines[start:-1]]
                caret = sum(map(len, pieces[:model.row - start])) + model.col - 2
                if "".join(pieces) == draft and caret == len(head) and lines[model.row][model.col] == "R":
                    record_screen(f"composer-reflow-{stage}")
                    return len(pieces)
            raise AssertionError(
                f"{stage}: TUI changed the wrapped draft or its caret:\n" + "\n".join(model.lines())
            )

        narrow_count = assert_wrapped_draft("narrow")
        model.resize(rows=24, cols=100)
        set_window_size(slave, rows=24, cols=100)
        os.killpg(process.pid, signal.SIGWINCH)
        if assert_wrapped_draft("wide") >= narrow_count:
            raise AssertionError("Widening the terminal did not give the composer more columns")
        model.resize(rows=16, cols=42)
        set_window_size(slave, rows=16, cols=42)
        os.killpg(process.pid, signal.SIGWINCH)
        if assert_wrapped_draft("narrow-again") != narrow_count:
            raise AssertionError("The composer did not return to its original narrow wrap")
        print("COMPOSER_REFLOW_CURSOR_OK", flush=True)

        narrow_start = len(b"".join(output))
        os.write(master, b"\x15narrow status probe\r")
        wait_for(master, output, "narrow-status-active", timeout=8, start_offset=narrow_start)
        narrow = wait_for_slash_draft("", working=True)
        if RUNNING_PHASE_RE.search(narrow.splitlines()[-1]):
            raise AssertionError(f"TUI duplicated the active state in the footer:\n{narrow}")
        spinner_frames = set()
        animation_deadline = time.monotonic() + 0.6
        while time.monotonic() < animation_deadline:
            current = sync_screen()
            row = model.composer_start()
            if row is not None:
                phase = activity_above_composer(current, row)
                if "Working" in phase and "Esc" in phase and phase[:1] in "⠋⠙⠹⠸⠼⠴⠦⠧":
                    spinner_frames.add(phase[0])
        if len(spinner_frames) < 2:
            raise AssertionError(f"TUI running indicator did not animate: {spinner_frames}")
        print("RUNNING_SPINNER_ANIMATION_OK", flush=True)
        wait_for(master, output, "narrow-status-complete", timeout=8, start_offset=narrow_start)
        model.resize(rows=24, cols=100)
        set_window_size(slave, rows=24, cols=100)
        os.killpg(process.pid, signal.SIGWINCH)
        wait_for_composer("after restoring wide layout")
        wait_for_visible("narrow-status-complete", "TUI lost finalized text after widening")

        os.write(master, "开源小？事收到".encode("utf-8"))
        wait_for(master, output, "开源小？事收到", timeout=5)
        os.write(master, b"\x7f")
        # Backspace + re-render are async; poll until the prompt shows the
        # truncated value and no longer the full string.
        deadline = time.time() + 3.0
        backspace_ok = False
        while time.time() < deadline:
            visible = sync_screen()
            compact_visible = visible.replace(" ", "")
            if "开源小？事收" in compact_visible and "开源小？事收到" not in compact_visible:
                backspace_ok = True
                break
            time.sleep(0.1)
        if not backspace_ok:
            visible = sync_screen()
            raise AssertionError(f"TUI Backspace did not update the visible prompt:\n{visible}")
        wait_for_composer("after CJK backspace", "开源小？事收")

        # --- v0.2.19 completion: multiline paste ---
        os.write(master, b"\x15")  # Ctrl+U to clear
        time.sleep(0.15)
        # Send bracketed paste with multiple lines
        bracketed = b"\x1b[200~" + MULTILINE_DRAFT.encode("utf-8") + b"\x1b[201~"
        os.write(master, bracketed)
        start = wait_for_composer("after multiline paste", MULTILINE_DRAFT)
        if start != model.rows - 4 or (model.row, model.col) != (model.rows - 2, 12):
            raise AssertionError(f"Multiline paste changed visual rows or the caret: {model.lines()}")
        os.write(master, b"\x1b[D" * len("three") + b"mid ")
        wait_for_composer("after editing the multiline paste", MULTILINE_SUBMISSION)
        os.write(master, b"\r")
        wait_for_visible("multiline-exact-receipt", "Provider did not receive the original edited draft")
        wait_for_composer("after multiline paste submit")
        print("COMPOSER_MULTILINE_BYTES_OK", flush=True)

        long_draft = [f"cap-row-{index:02}" for index in range(12)]
        os.write(master, b"\x1b[200~" + "\n".join(long_draft).encode("ascii") + b"\x1b[201~")
        visible = wait_for_visible(long_draft[-1], "Long draft did not scroll to its caret")
        start = model.composer_start()
        if (
            start is None
            or not 1 < model.rows - 1 - start <= 6
            or long_draft[0] in visible
            or model.lines()[model.row][2:].rstrip() != long_draft[-1]
        ):
            raise AssertionError(f"Long draft exceeded its visible row budget:\n{visible}")
        record_screen("composer-cap-tail")
        os.write(master, b"\x1b[A" * (len(long_draft) - 1) + b"!")
        first_line = long_draft[0] + "!"
        visible = wait_for_visible(first_line, "Up could not reach and edit the hidden first row")
        if model.composer_start() is None or model.lines()[model.row][2:].rstrip() != first_line:
            raise AssertionError(f"Long draft lost the caret on its first row:\n{visible}")
        record_screen("composer-cap-head")
        print("COMPOSER_HEIGHT_CAP_OK", flush=True)

        os.write(master, b"\x15/sta")
        wait_for_slash_draft("/sta", "/status")
        tab_complete("slash command", "/status")

        os.write(master, b"\x15?")
        wait_for(master, output, "Shortcuts", timeout=5)
        visible = sync_screen()
        if "Shortcuts" not in visible or "› ?" in visible:
            raise AssertionError(f"TUI shortcuts overlay polluted the prompt:\n{visible}")

        os.write(master, b"\x15@READ")
        visible = wait_for_visible('Files "READ"', "File picker did not open")
        row = model.composer_start()
        lines = visible.splitlines()
        if (
            row is None
            or lines[row][2:].rstrip() != "@READ"
            or lines[row + 1].strip() != 'Files "READ"'
            or not any("README.md" in candidate for candidate in lines[row + 2:])
        ):
            raise AssertionError(f"File picker is not attached below the composer:\n{visible}")
        tab_complete("file picker", "@README.md")

        active_before = last_active(repo)
        foreign_project = Path(config_dir).resolve() / "v4-foreign-project"
        foreign_before = last_active(foreign_project)
        picker_started = time.monotonic()
        os.write(master, b"\x15/resume\r")
        listing = wait_for_visible("Search sessions", "Session search did not open")
        open_ms = (time.monotonic() - picker_started) * 1000
        count_match = re.search(r"/(\d+)\)", listing.splitlines()[0])
        if not count_match or int(count_match[1]) < 1000:
            raise AssertionError(f"Expected the large Session catalog in the picker:\n{listing}")
        search_started = time.monotonic()
        os.write(master, b"catalog item 1001")
        wait_for_visible("(1/1)", "The old picker page did not become one filtered result")
        filter_ms = (time.monotonic() - search_started) * 1000
        wait_for_visible("catalog item 1001 content", "Filtered Session did not load its preview")
        search_ms = (time.monotonic() - search_started) * 1000
        record_screen("v4-session-search")
        os.write(master, b"\x15" + "跨项目预览".encode("utf-8") + b"\r")
        wait_for_visible("No matching sessions.", "Current scope leaked another project")
        os.write(master, b"\x1b")
        wait_for_composer("after cancelling local search", "")

        os.write(master, b"/resume --all\r")
        wait_for_visible("all projects", "All-projects Session search did not open")
        os.write(master, "跨项目预览".encode("utf-8"))
        wait_for_visible("V4-FOREIGN-CONTENT", "Cross-project preview did not render")
        if last_active(repo) != active_before or last_active(foreign_project) != foreign_before:
            raise AssertionError("Moving through previews changed the active Session on disk")
        record_screen("v4-session-search-all")
        os.write(master, b"\x1b")
        wait_for_composer("after cancelling all-projects search", "")

        os.write(master, b"/resume\r")
        wait_for_visible("Search sessions", "Could not reopen Session selector")
        os.write(master, target_resume_session_id.encode("ascii"))
        preview = wait_for_visible("long-resume-159", "Indexed tail is missing from Session preview")
        if "long-resume-000" in preview or last_active(repo) != active_before:
            raise AssertionError(f"Session preview loaded the wrong history or activated it:\n{preview}")
        record_screen("v4-indexed-preview")
        print(f"V4_SESSION_SEARCH_OK count={count_match[1]} open_ms={open_ms:.0f} filter_ms={filter_ms:.0f} search_with_preview_ms={search_ms:.0f}", flush=True)
        os.write(master, b"\r")
        wait_for(master, output, "Resumed session", timeout=8)
        wait_for(
            master,
            output,
            "Restored 160 model-context messages / 160 transcript messages",
            timeout=8,
        )
        wait_for_visible(
            "Restored 160 model-context messages / 160 transcript messages",
            "TUI did not retain the resume summary",
        )
        wait_for_visible(
            "Display: showing recent 50; older transcript remains durable",
            "TUI did not disclose the persisted-history window",
        )
        wait_for_composer("after resume long history")
        open_transcript()
        wait_for_visible("long-resume-159", "TUI lost the recent restored message")
        window_frames = page_until(
            "PgUp load earlier", PAGE_UP, "TUI did not offer older history at the resume boundary"
        )
        if any("long-resume-109" in frame for frame in window_frames):
            raise AssertionError("TUI rendered records older than the initial resume window")
        older_frame = page_until(
            "long-resume-109", PAGE_UP, "PageUp did not load earlier persisted history"
        )[-1]
        if "long-resume-059" in older_frame:
            raise AssertionError("PageUp advanced beyond the first earlier history page")
        record_screen("resumed-transcript-earlier-page")
        print("RESUMED_TRANSCRIPT_EARLIER_PAGE_OK", flush=True)
        os.write(master, HOME)
        wait_for_visible("long-resume-000", "Home did not reach the beginning across older pages")
        record_screen("resumed-transcript-home")
        print("RESUMED_TRANSCRIPT_HOME_OK", flush=True)
        os.write(master, END)
        wait_for_visible("long-resume-159", "End did not return to the recent messages")
        close_transcript()
        print("RESUMED_TRANSCRIPT_PAGER_OK", flush=True)

        # Run the restored session through an actual reasoning-only SSE turn.
        # A turn that yields no visible output must explain the failure and leave
        # the next input usable through the same PTY and session.
        empty_start = len(b"".join(output))
        os.write(master, b"\x15long session reasoning-only probe\r")
        wait_for(
            master, output, "Model returned no visible response", timeout=8, start_offset=empty_start
        )
        wait_for_visible("Model returned no visible response", "TUI hid the failed turn")
        wait_for_composer("after reasoning-only turn")

        recovery_start = len(b"".join(output))
        os.write(master, b"\x15long session recovery probe\r")
        wait_for(master, output, "long-session-visible-reply", timeout=8, start_offset=recovery_start)
        wait_for_visible("long-session-visible-reply", "TUI did not recover in the same session")
        wait_for_composer("after visible recovery response")
        print("LONG_SESSION_VISIBLE_RECOVERY_OK", flush=True)

        os.write(master, b"\x15stream revise\r")
        try:
            wait_for_visible("revision-stream-active", "The original provider response did not stream")
            os.write(master, "修正目标".encode("utf-8") + b"\r")
            wait_for_visible("Updated the active turn instruction.", "The streaming turn did not accept Enter")
            wait_for_composer("steer while the original response streams", "", working=True)
            assert_user_submission_once("修正目标", "The accepted steer did not appear once", model)
            record_screen("steer-streaming")
        finally:
            mock_server.steer_stream_continue.set()
        wait_for_visible("revision-final-response", "The next sample did not receive the steer")
        wait_for_composer("after live-steered response", "", working=False)
        assert_steered_turn("stream revise", "修正目标")
        if mock_server.obsolete_steer_tool_effect.exists():
            raise AssertionError("The obsolete model sample executed a newly proposed tool")
        print("TUI_SAME_TURN_STREAM_STEER_OK", flush=True)

        os.write(master, b"steer during running tool\r")
        correction = "use the running tool result"
        try:
            wait_for_visible("Running tools", "The actual shell command did not start")
            deadline = time.monotonic() + 5
            while not mock_server.steer_tool_effect.exists() and time.monotonic() < deadline:
                time.sleep(0.05)
            if not mock_server.steer_tool_effect.exists():
                raise AssertionError("The held shell command did not reach its first side effect")
            os.write(master, correction.encode("ascii") + b"\r")
            wait_for_visible("Updated the active turn instruction.", "The running tool turn did not accept Enter")
            wait_for_composer("steer while a shell command is held", "", working=True)
            assert_user_submission_once(correction, "The running tool steer did not appear once", model)
            record_screen("steer-running-tool")
        finally:
            mock_server.steer_tool_gate.touch()
        wait_for_visible("steered-tool-result-kept", "The next sample lost the active command receipt")
        wait_for_composer("after steered tool response", "", working=False)
        events = assert_steered_turn("steer during running tool", correction)
        tool_items = [
            event["itemId"]
            for event in events
            if event["payload"]["type"] == "item.started"
            and event["payload"]["data"].get("name") == "exec_command"
        ]
        completions = [
            event
            for event in events
            if event["payload"]["type"] == "item.completed" and event.get("itemId") in tool_items
        ]
        if len(tool_items) != 1 or len(completions) != 1:
            raise AssertionError("The held shell command did not get a single durable completion")
        if mock_server.steer_tool_effect.read_text(encoding="utf-8").splitlines() != ["ran"]:
            raise AssertionError("Steering reran the held command")
        print("TUI_SAME_TURN_TOOL_STEER_OK", flush=True)

        # Tab queues a bounded FIFO follow-up without aborting the active turn.
        queue_start = len(b"".join(output))
        os.write(master, b"queue origin\r")
        try:
            wait_for_visible("queue-origin-active", "The original turn is not streaming")
            wait_for_composer("before the first queued follow-up", "", working=True)
            os.write(master, b"queued follow-up\t")
            wait_for_visible("Next turn 1/16", "The follow-up was not queued during the turn")
        finally:
            mock_server.queue_stream_continue.set()
        wait_for(master, output, "queued-followup-response", timeout=12, start_offset=queue_start)
        wait_for(master, output, "BUILD", timeout=5, start_offset=queue_start)
        wait_for_composer("after queued follow-up", working=False)

        # Escape owns interruption; it must not enter the Ctrl+C exit flow.
        interrupt_start = len(b"".join(output))
        os.write(master, b"escape interrupt test\r")
        wait_for(master, output, "escape-turn-started", timeout=8, start_offset=interrupt_start)
        os.write(master, b"\x1bX")
        wait_for(master, output, "Interrupted current work.", timeout=8, start_offset=interrupt_start)
        if process.poll() is not None:
            raise AssertionError("Escape interruption unexpectedly exited Orion")
        os.write(master, b"\x15")
        wait_for_composer("after Escape interrupt")

        tool_start = len(b"".join(output))
        os.write(master, b"tool order test\r")
        wait_for(master, output, "tool-intro-before-call", timeout=8)
        wait_for(master, output, "tool-final-response", timeout=8)
        wait_for(
            master,
            output,
            "tool-final-response",
            timeout=8,
            start_offset=tool_start,
        )
        sync_screen()
        assert_user_submission_once(
            "tool order test",
            "TUI duplicated the runtime-owned user submission",
            model,
        )
        tool_output = strip_ansi(b"".join(output)[tool_start:].decode("utf-8", errors="replace"))
        assert_ordered(tool_output, [
            "tool-intro-before-call",
            "tool-final-response",
        ])
        open_transcript()
        for marker in ("tool-intro-before-call", "list_files", "tool-final-response"):
            wait_for_visible(marker, "Conversation and tool activity must share Ctrl+T")
        record_screen("history-tool-call")
        close_transcript(key=b"q")

        # Keep a real command active until the resize and native-input checks finish.
        resize_start = len(b"".join(output))
        os.write(master, b"resize during tool\r")
        wait_for(master, output, "Running tools", timeout=8, start_offset=resize_start)
        os.write(master, "拖动草稿".encode("utf-8"))
        wait_for_composer("running tool before resize", "拖动草稿")
        try:
            for new_cols in [98, 96, 48, 46, 44, 28, 26, 24, 74, 100]:
                sync_screen()
                offset = len(b"".join(output))
                model.resize(rows=24, cols=new_cols)
                set_window_size(slave, rows=24, cols=new_cols)
                os.killpg(process.pid, signal.SIGWINCH)
                wait_for(master, output, "Running tools", timeout=3, start_offset=offset)
                row = wait_for_composer(f"running tool at {new_cols} columns", "拖动草稿")
                visible = "\n".join(model.lines())
                activity = activity_above_composer(visible, row)
                if "Running tools" not in activity or "Esc" not in activity:
                    raise AssertionError(f"Missing tool phase and interrupt at {new_cols} columns:\n{visible}")
                if RUNNING_PHASE_RE.search(model.lines()[-1]):
                    raise AssertionError(f"Tool phase is duplicated in the footer:\n{visible}")
                if new_cols >= 96 and ("Esc to interrupt" not in activity or not ELAPSED_RE.search(activity)):
                    raise AssertionError(f"Wide active status omitted time or interrupt affordance:\n{visible}")
                if new_cols >= 96 and not ("exec_command" in activity or "while" in activity):
                    raise AssertionError(f"Wide active status omitted the current tool:\n{visible}")
                if screen_dir and new_cols in (24, 100):
                    (Path(screen_dir) / f"running-tool-{new_cols}.txt").write_text(visible, encoding="utf-8")
        finally:
            resize_tool_gate.touch()
        wait_for_visible("active-tool-resize-finished", "active command did not finish after drag")
        visible_row = wait_for_composer("after running tool resize", "拖动草稿", working=False)
        if RUNNING_PHASE_RE.search(model.lines()[-1]):
            raise AssertionError(
                f"The finished active tool left a running footer below row {visible_row}"
            )
        open_transcript()
        # The command builds this marker from separate arguments, so its label
        # cannot satisfy the stdout assertion.
        tool_history = wait_for_visible("resize-console-receipt", "Ctrl+T omitted real command output")
        if len(re.findall(r"^✓ exec_command\b", tool_history, re.MULTILINE)) != 1:
            raise AssertionError(f"Tool resize duplicated or lost the completion record:\n{tool_history}")
        record_screen("history-tool-stdout")
        page_until("tool-final-response", PAGE_UP, "Tool resize erased prior output")
        close_transcript("拖动草稿")
        print("TRANSCRIPT_TOOL_OUTPUT_OK", flush=True)
        os.write(master, b"\x15")
        print("ACTIVE_TOOL_RESIZE_OK", flush=True)

        # Resize a reasoning summary in the same view as messages and tools.
        thinking_start = len(b"".join(output))
        os.write(master, b"thinking history resize\r")
        wait_for(master, output, "thinking-history-final-answer", timeout=8, start_offset=thinking_start)
        wait_for_visible("thinking-history-final-answer", "Thinking turn did not finish")
        if any("THINKING-REFLOW-END" in row for row in model.lines()):
            raise AssertionError("Finalized reasoning summary appeared in the main conversation")
        os.write(master, "中文草稿".encode("utf-8"))
        wait_for_composer("Thinking history draft", "中文草稿")
        open_transcript()
        wait_for_visible("THINKING-REFLOW-END", "Ctrl+T omitted the reasoning summary")
        wait_for_visible("thinking-history-final-answer", "Ctrl+T omitted the completed reply")

        def thinking_span(stage: str) -> int:
            visible = sync_screen()
            lines = visible.splitlines()
            first = next(i for i, row in enumerate(lines) if "THINKING-REFLOW-START" in row)
            last = next(i for i, row in enumerate(lines) if "THINKING-REFLOW-END" in row)
            if screen_dir:
                (Path(screen_dir) / f"thinking-{stage}.txt").write_text(visible, encoding="utf-8")
            return last - first

        def inspect_thinking_resize(cols: int) -> None:
            offset = len(b"".join(output))
            model.resize(rows=24, cols=cols)
            set_window_size(slave, rows=24, cols=cols)
            os.killpg(process.pid, signal.SIGWINCH)
            wait_for(master, output, "THINKING-REFLOW-END", timeout=8, start_offset=offset)

        wide_span = thinking_span("history-100-columns")
        inspect_thinking_resize(41)
        if thinking_span("history-41-columns") <= wide_span:
            raise AssertionError("Reasoning summary did not wrap at the narrower terminal width")
        inspect_thinking_resize(100)
        if thinking_span("history-restored") != wide_span:
            raise AssertionError("Reasoning layout did not recover at the original width")
        close_transcript("中文草稿")
        if "THINKING-REFLOW-END" in sync_screen():
            raise AssertionError("Closing Ctrl+T left the reasoning summary on the chat surface")
        wait_for_visible("thinking-history-final-answer", "Thinking view altered the chat history")
        os.write(master, b"\x15")
        print("THINKING_HISTORY_RESIZE_OK", flush=True)

        # --- v0.2.22 Markdown semantic rendering ---
        markdown_start = len(b"".join(output))
        os.write(master, b"markdown render test\r")
        wait_for(master, output, "const answer = 42;", timeout=10, start_offset=markdown_start)
        wait_for(
            master,
            output,
            'print("python block")',
            timeout=10,
            start_offset=markdown_start,
        )
        open_transcript()
        rendered_markdown = "\n".join(page_until("Markdown Heading", PAGE_UP, "Markdown history"))
        for expected in (
            "Markdown Heading",
            "Secondary Heading",
            "bold",
            "italic",
            "inline code",
            "docs",
            "- [x] verified fixture",
            "- [ ] pending fixture",
            "const answer = 42;",
            'print("python block")',
            "added line",
            "removed line",
            "Status",
            "ready",
        ):
            if expected not in rendered_markdown:
                raise AssertionError(
                    f"TUI Markdown rendering lost {expected!r}:\n{rendered_markdown[-4000:]}"
                )
        for source_marker in (
            "# Markdown Heading",
            "## Secondary Heading",
            "**bold**",
            "```javascript",
            "```python",
            "```diff",
            "| --- | --- | --- |",
        ):
            if source_marker in rendered_markdown:
                raise AssertionError(
                    f"TUI leaked Markdown source marker {source_marker!r}:\n"
                    f"{rendered_markdown[-4000:]}"
                )
        # History owns the key while it is open. A completed reply is already
        # available, so a leaked Ctrl+O would reach the terminal clipboard.
        copy_in_history_start = len(b"".join(output))
        os.write(master, CTRL_O)
        expect_no_clipboard(copy_in_history_start, "Ctrl+O in transcript history")
        wait_for_visible("Transcript", "Copy hotkey closed the transcript")
        close_transcript()

        copy_draft = "草稿🧭"
        os.write(master, copy_draft.encode("utf-8"))
        wait_for_composer("before Markdown copy", copy_draft)

        def wait_for_copy_draft_caret(label: str) -> tuple[int, int]:
            deadline = time.monotonic() + 5.0
            while time.monotonic() < deadline:
                sync_screen()
                row = model.composer_start()
                if row is None or model.lines()[row][2:].replace(" ", "") != copy_draft:
                    continue
                expected = (row, 2 + sum(char_width(char) for char in copy_draft))
                if (model.row, model.col) == expected:
                    return expected
            raise AssertionError(
                f"{label}: the draft caret did not settle, last cursor {(model.row, model.col)}"
            )

        draft_caret = wait_for_copy_draft_caret("Before copy")
        expect_clipboard(CLIPBOARD_MARKDOWN, "Completed Markdown reply")
        saved = [
            json.loads(line).get("event", {}).get("payload", {})
            for log in (project_storage / "threads-v2").glob("*.events.v1.jsonl")
            for line in log.read_text(encoding="utf-8").splitlines()
            if "verified fixture" in line
        ]
        if not any(
            payload.get("type") == "item.completed"
            and payload["data"].get("content") == CLIPBOARD_MARKDOWN
            for payload in saved
        ):
            raise AssertionError("The saved Markdown reply lost task markers or other source text")
        wait_for_visible("Copied last message to clipboard", "Copy success feedback")
        if wait_for_copy_draft_caret("After copy") != draft_caret:
            raise AssertionError("Copy changed the original draft caret")
        print("COPY_MARKDOWN_BYTES_OK", flush=True)

        try:
            os.write(master, b"\x15clipboard active stream probe\r")
            wait_for_visible(LIVE_CLIPBOARD_PREFIX, "Clipboard streaming fixture")
            wait_for_slash_draft("", working=True)
            open_transcript()
            wait_for_visible(LIVE_CLIPBOARD_PREFIX, "Ctrl+T omitted the active response")
            close_transcript()
            expect_clipboard(CLIPBOARD_MARKDOWN, "Previous completed reply during a live turn")
        finally:
            MockOpenAIHandler.clipboard_stream_continue.set()
        wait_for_visible("clipboard-live-final", "Clipboard fixture did not finish")
        wait_for_slash_draft("")
        expect_clipboard(
            LIVE_CLIPBOARD_PREFIX + LIVE_CLIPBOARD_SUFFIX,
            "Completed streaming reply",
        )
        print("COPY_LATEST_COMPLETED_DURING_STREAM_OK", flush=True)

        # Resize a command menu in place, then return to normal input without submitting.
        os.write(master, b"/resum")
        wait_for_slash_draft("/resum", "/resume")
        for new_rows, new_cols in [(30, 120), (12, 40), (24, 80)]:
            model.resize(rows=new_rows, cols=new_cols)
            set_window_size(slave, rows=new_rows, cols=new_cols)
            os.killpg(process.pid, signal.SIGWINCH)
            visible = wait_for_slash_draft("/resum", "/resume")
            if slash_candidate_rows(visible, model.row) != [(model.row + 1, "/resume")]:
                raise AssertionError(f"Misplaced command menu at {new_rows}x{new_cols}:\n{visible}")
            record_screen(f"resize-{new_rows}x{new_cols}")
        os.write(master, b"\x1b")
        wait_for_slash_draft("/resum")
        os.write(master, b"\x15")
        wait_for_slash_draft("")
        print("SLASH_MENU_RESIZE_OK", flush=True)

        # Restore to standard size
        model.resize(rows=24, cols=100)
        set_window_size(slave, rows=24, cols=100)
        os.killpg(process.pid, signal.SIGWINCH)
        time.sleep(0.35)
        wait_for_composer("after restore to 24x100")

        model.resize(rows=4, cols=10)
        set_window_size(slave, rows=4, cols=10)
        os.killpg(process.pid, signal.SIGWINCH)
        if wait_for_composer("at 4x10", "") != model.rows - 2:
            raise AssertionError("Tiny terminal does not leave one line for input above the footer")
        os.write(master, "中x".encode("utf-8"))
        wait_for_composer("editable draft at 4x10", "中x")
        if (model.row, model.col) != (model.rows - 2, 5):
            raise AssertionError("Tiny terminal did not retain its editable caret")
        record_screen("tiny-composer-4x10")
        os.write(master, b"\x15")
        wait_for_composer("cleared tiny composer", "")
        print("TINY_COMPOSER_CARET_OK", flush=True)

        # Keep the composer and transcript controls usable at a low height.
        model.resize(rows=8, cols=24)
        set_window_size(slave, rows=8, cols=24)
        os.killpg(process.pid, signal.SIGWINCH)
        time.sleep(0.35)
        wait_for_composer("after resize to 8x24")
        draft = "draft-24"
        os.write(master, b"\x15" + draft.encode("ascii"))
        wait_for_composer("before narrow transcript", draft)
        open_transcript()
        close_transcript(draft, key=b"\x03")
        if process.poll() is not None:
            raise AssertionError("Ctrl+C in the narrow transcript exited Orion")
        print("NARROW_TRANSCRIPT_DRAFT_OK", flush=True)
        os.write(master, b"\x15")
        assert_slash_menu_stays_local("narrow")
        # Resize back to normal
        model.resize(rows=24, cols=100)
        set_window_size(slave, rows=24, cols=100)
        os.killpg(process.pid, signal.SIGWINCH)
        time.sleep(0.35)
        wait_for_composer("after restore from 8x24")

        # The initial profile contains only model connection fields.
        exec_start = len(b"".join(output))
        os.write(master, b"\x15default exec probe\r")
        wait_for(master, output, "exec_command", timeout=10, start_offset=exec_start)
        wait_for(
            master,
            output,
            "default-exec-completed",
            timeout=20,
            start_offset=exec_start,
        )
        tool_output_plain = strip_ansi(
            b"".join(output)[exec_start:].decode("utf-8", errors="replace")
        )
        if "Tool Permission" in tool_output_plain:
            raise AssertionError("Default exec required a tool permission prompt")
        wait_for_composer("after default exec")
        open_transcript()
        wait_for_visible("Checking workspace status.", "Ctrl+T omitted command reasoning")
        wait_for_visible("default-exec-completed", "Ctrl+T omitted the reply after the command")
        close_transcript()

        config_path = Path(config_dir) / "orion.yaml"
        valid_config = config_path.read_bytes()
        invalid_start = len(b"".join(output))
        try:
            config_path.write_text("defaultModel: PROBE_SECRET_VALUE\ndefaultModel: duplicate\n")
            os.write(master, b"\x15config repaired probe\r")
            wait_for(master, output, "duplicated mapping key", timeout=15, start_offset=invalid_start)
            invalid_output = strip_ansi(
                b"".join(output)[invalid_start:].decode("utf-8", errors="replace")
            )
            if "PROBE_SECRET_VALUE" in invalid_output or "config-repaired-answer" in invalid_output:
                raise AssertionError("invalid settings leaked source text or admitted a model turn")
        finally:
            config_path.write_bytes(valid_config)

        repaired_start = len(b"".join(output))
        os.write(master, b"\x15config repaired probe\r")
        wait_for(master, output, "config-repaired-answer", timeout=15, start_offset=repaired_start)

        # A resumed session must show its own transcript and copy target.
        # A visible answer can precede turn settlement. Retry if /resume opens
        # the read-only picker before settlement.
        deadline = time.monotonic() + 10
        resume_input = b"\x15/resume " + resume_session_ids[0].encode("ascii") + b"\r"
        while time.monotonic() < deadline:
            switch_start = len(b"".join(output))
            os.write(master, resume_input)
            response = wait_for(
                master,
                output,
                ("Resumed session", "Read-only"),
                timeout=deadline - time.monotonic(),
                start_offset=switch_start,
            )
            if response == "Resumed session":
                break
            os.write(master, b"\x1b")
            wait_for_composer("after closing preview before restore", "", working=False)
        else:
            raise AssertionError("Session did not become ready for /resume")
        wait_for_visible(
            "display truncated; full content remains durable",
            "Chat did not preserve the bounded resume preview",
        )
        open_transcript()
        visible = wait_for_visible("Persisted response", "Resumed Ctrl+T history")
        if any(old in visible for old in (
            "config-repaired-answer", "default-exec-completed", "resize-console-receipt"
        )):
            raise AssertionError("Resumed transcript includes the old session")
        wait_for_visible(RESUMED_DURABLE_TAIL, "Ctrl+T reused the clipped chat preview")
        print("RESTORED_DURABLE_REPLY_TAIL_OK", flush=True)
        close_transcript()
        expect_clipboard(RESUMED_CLIPBOARD_MARKDOWN, "Resumed session reply")
        print("TRANSCRIPT_AND_COPY_SESSION_SWITCH_OK", flush=True)

        # Explore the real workspace, then hold a real command open while the
        # TUI manages a durable queue. The provider only chooses tool calls.
        os.write(master, V4_QUEUE_ORIGIN.encode("ascii") + b"\r")
        wait_for_visible("Explored 2 calls · 1 read · 1 search", "Read and search were not grouped")
        wait_for_visible("Running tools", "The gated shell command did not start")
        for cols in (90, 42, 24, 100):
            before_resize = resize_screen(24, cols)
            row = wait_for_composer(
                f"V4 tool and grouping at {cols} columns",
                "",
                working=True,
                after_full_repaint=before_resize,
            )
            visible = "\n".join(model.lines())
            if len(RUNNING_PHASE_RE.findall(visible)) != 1 or "Esc" not in activity_above_composer(visible, row):
                raise AssertionError(f"Duplicated or hidden activity at {cols} columns:\n{visible}")
        record_screen("v4-exploration-live")

        for index, message in enumerate((
            "v4-queued-one-old", "v4-queued-two-keep", "v4-queued-three-remove"
        ), start=1):
            os.write(master, message.encode("ascii") + b"\t")
            wait_for_visible(f"Next turn {index}/16", f"Queued message {index} never appeared")
        draft = "held queue draft"
        os.write(master, draft.encode("ascii") + b"\x1b[D")
        wait_for_composer("draft while tool is running", draft, working=True)
        draft_column = model.col
        os.write(master, ALT_UP)
        wait_for_visible("Edit queued message", "Alt+Up did not recall the last queued message")
        wait_for_visible("› v4-queued-three-remove", "Alt+Up recalled the wrong message")
        os.write(master, b"\x1b")
        wait_for_visible("Queue · Next turn (3/16)", "Cancelling edit did not return to the queue")
        os.write(master, b"\x1b[A\x1b[A\r")
        wait_for_visible("› v4-queued-one-old", "Wrong message selected for editing")
        os.write(master, b"\x15v4-queued-one-edited")
        resize_screen(9, 32)
        wait_for_visible("› v4-queued-one-edited", "Shrinking the editor lost the edited text")
        record_screen("v4-queue-edit-narrow")
        resize_screen(24, 100)
        os.write(master, b"\r")
        wait_for_visible("Queue · Next turn (3/16)", "Saving edit did not return to the queue")
        os.write(master, DOWN + b"[")
        wait_for_visible("› 1. v4-queued-two-keep", "Reorder did not keep and select the moved item")
        os.write(master, DOWN + DOWN + DELETE)
        wait_for_visible("Queue · Next turn (2/16)", "The removed message stayed queued")
        record_screen("v4-queue-order")

        queue_path = project_storage / "sessions" / f"{resume_session_ids[0]}.followups.v1.json"
        submitted_queue = ["v4-queued-two-keep", "v4-queued-one-edited"]
        stored = json.loads(queue_path.read_text(encoding="utf-8"))
        if [item["text"] for item in stored["items"]] != submitted_queue:
            raise AssertionError("Queue order or edited text was not written to disk")
        os.write(master, b"\x1b")
        wait_for_composer("after closing queue", draft, working=True)
        if model.col != draft_column:
            raise AssertionError("The original draft lost its caret during queue editing")
        os.write(master, b"\x10" + resume_session_ids[1].encode("ascii"))
        wait_for_visible("resume fixture 2 content", "Could not preview another session during a tool call")
        os.write(master, b"\x1b")
        wait_for_composer("after preview with queued inputs", draft, working=True)
        if json.loads(queue_path.read_text(encoding="utf-8")) != stored:
            raise AssertionError("Read-only preview changed the active session's queued inputs")
        mock_server.v4_tool_gate.touch()
        wait_for_visible("v4-ack v4-queued-one-edited", "Edited message did not run exactly in its turn")
        wait_for_composer("after queue admission", draft, working=False)
        if mock_server.v4_user_requests != submitted_queue:
            raise AssertionError(f"Wrong requests reached the provider: {mock_server.v4_user_requests!r}")
        persisted = []
        for event in thread_events(resume_session_ids[0]):
            payload = event["payload"]
            text = payload["data"].get("input", "") if payload["type"] == "turn.started" else ""
            if text.startswith(V4_QUEUE_PREFIX):
                persisted.append(text)
        if persisted != submitted_queue:
            raise AssertionError(f"Wrong queued messages were committed to the Thread: {persisted!r}")
        print("V4_EDITABLE_QUEUE_OK", flush=True)

        visible = wait_for_visible("v4-tools-ok", "Real tool outcomes did not match")
        if "✗ read_file" not in visible or visible.count("Explored 2 calls") != 1:
            raise AssertionError(f"The failure or the group was not individually visible:\n{visible}")
        open_transcript()
        # Parallel read and glob results can finish in either order.
        transcript_pages = page_until(V4_QUEUE_ORIGIN, PAGE_UP, "Ctrl+T lost the tool turn")
        transcript = "\n".join(transcript_pages)
        for marker in ("✓ read_file", "✓ glob", "cli-guide.md", "v4-gated-tool-output", "✗ read_file"):
            if marker not in transcript:
                raise AssertionError(f"Ctrl+T lost raw tool detail {marker!r}:\n{transcript}")
        record_screen("v4-exploration-details")
        close_transcript(draft)
        os.write(master, b"\x15/new\r")
        wait_for_visible("New session", "Could not leave the grouped transcript")
        os.write(master, resume_input)
        wait_for_visible("Explored 2 calls · 1 read · 1 search", "Restored session lost the tool group")
        wait_for_composer("after restoring grouped session", "")
        record_screen("v4-exploration-restored")
        print("V4_TOOL_GROUPING_OK", flush=True)

        # The app pager must reach both ends of a response taller than the viewport.
        # Keep this turn in the selected session so exit replay can prove
        # every row remains available exactly once after returning to shell.
        os.write(master, b"\x15long output test\r")
        wait_for_visible("end-line-0039", "TUI did not retain the latest output", timeout=25)
        wait_for_composer("after long output")
        assert_slash_menu_stays_local("scrollback")
        os.write(master, b"history-draft")
        wait_for_composer("before opening long transcript", "history-draft")
        os.write(master, b"\x1b[D")
        # Let the parser finish the Left sequence before capturing the caret.
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            sync_screen()
            input_row = model.lines()[model.row]
            if input_row[model.col] == "t" and "history-draft" in input_row:
                break
        else:
            raise AssertionError("Could not place the caret inside the long-history draft")
        draft_cursor = (model.row, model.col)
        open_transcript()
        page_until("line-0000", PAGE_UP, "Long output pager lost its first line")
        record_screen("transcript-oldest")
        page_until("end-line-0039", PAGE_DOWN, "Long output pager could not return to recent text")
        record_screen("transcript-latest")
        close_transcript("history-draft")
        if (model.row, model.col) != draft_cursor:
            raise AssertionError("Closing the transcript changed the draft caret")
        if sum(SHELL_SENTINEL in row for row in model.shell_lines()) != 1 or any(
            "end-line-" in row for row in model.shell_lines()
        ):
            raise AssertionError("Interactive history modified the shell buffer")
        print("TRANSCRIPT_PAGER_LONG_OUTPUT_OK", flush=True)

        # --- Repeated interrupt / alternate screen restore ---
        exit_start = len(b"".join(output))
        for _ in range(4):
            os.write(master, b"\x03")
            time.sleep(0.25)
            output.append(read_available(master))
            if process.poll() is not None:
                break
        deadline = time.time() + 5
        while process.poll() is None and time.time() < deadline:
            output.append(read_available(master))
            time.sleep(0.05)
        if process.poll() is None:
            raise AssertionError("TUI did not exit after repeated Ctrl+C")
        if process.returncode != 0:
            raise AssertionError(f"TUI exited with status {process.returncode}")
        local_flags = termios.tcgetattr(slave)[3]
        cooked_flags = termios.ICANON | termios.ISIG | termios.ECHO
        if local_flags & cooked_flags != cooked_flags:
            raise AssertionError("TUI did not restore cooked terminal input on exit")

        sync_screen()
        final_raw = b"".join(output)
        exit_raw = final_raw[exit_start:]
        if final_raw.count(b"\x1b[?1049h") != 1 or exit_raw.count(b"\x1b[?1049l") != 1:
            raise AssertionError("TUI and its overlays did not share one terminal screen")
        for code in (b"\x1b[?2004l", b"\x1b[?1000l", b"\x1b[?1006l", b"\x1b[?7h", b"\x1b[?25h"):
            if code not in exit_raw:
                raise AssertionError(f"TUI did not restore terminal mode {code!r} on exit")

        shell = "\n".join(model.shell_lines())
        if model.primary is not None or shell.count(SHELL_SENTINEL) != 1:
            raise AssertionError("TUI did not return to the original shell screen")
        if any(marker in shell for marker in ("history-draft", "Working", "long-resume-")) or any(
            row.startswith("› ") for row in model.shell_lines()
        ):
            raise AssertionError("Shell replay contains a draft, transient UI, or previous session")
        finalized_rows = re.findall(r"end-line-([0-9]{4})", shell)
        if finalized_rows != [f"{number:04d}" for number in range(40)]:
            raise AssertionError(f"Exited transcript lost or duplicated long output rows: {finalized_rows}")
        if "resume fixture 1 content" not in shell:
            raise AssertionError("Exit replay omitted restored records from the current session")
        if any(shell.count(marker) != 1 for marker in ("✓ read_file", "✓ glob", "✗ read_file", "v4-gated-tool-output")):
            raise AssertionError("Exit replay lost or duplicated an underlying V4 tool record")
        if "Explored 2 calls" in shell or "Next turn" in shell:
            raise AssertionError("Exit replay contains a transient tool group or queue preview")
        if screen_dir:
            (Path(screen_dir) / "transcript-shell-exit.txt").write_text(shell, encoding="utf-8")
        print("TRANSCRIPT_SHELL_REPLAY_OK", flush=True)

        print("TUI_EXPLICIT_PTY_OK")
        return 0
    except Exception as exc:
        output.append(read_available(master))
        tail = strip_ansi(b"".join(output).decode("utf-8", errors="replace"))[-4000:]
        print(f"{exc}\n--- TUI PTY output tail ---\n{tail}", flush=True)
        return 1
    finally:
        mock_server.shutdown()
        mock_server.server_close()
        stop_process(process, master, slave)


if __name__ == "__main__":
    raise SystemExit(main())
