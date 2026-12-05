#!/usr/bin/env python3
"""Real PTY acceptance for Goal V2 control, pause/resume and cleared tombstones.

This scenario does not claim compact or verified completion. Those are exercised
by compact-resume-pty-smoke.py with real npm test evidence. The default run covers
both the product-default TUI and technical terminal renderer; set
ORION_GOAL_PTY_RENDERERS=tui or terminal to isolate one renderer while debugging.
"""

from __future__ import annotations

import errno
import hashlib
import json
import os
import pty
import re
import select
import signal
import subprocess
import tempfile
import termios
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

from pty_test_config import write_mock_orion_config
from pty_runner_identity import resolve_orion_command
from pty_terminal_screen import TerminalModel


ANSI_RE = re.compile(
    r"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)|\x1b[()][A-Za-z0-9]"
)


def strip_ansi(value: str) -> str:
    return ANSI_RE.sub("", value)


def read_available(fd: int, timeout: float = 0.05) -> bytes:
    chunks: list[bytes] = []
    while True:
        readable, _, _ = select.select([fd], [], [], timeout)
        if not readable:
            break
        try:
            chunk = os.read(fd, 65536)
        except OSError as error:
            if error.errno in (errno.EIO, errno.EBADF):
                break
            raise
        if not chunk:
            break
        chunks.append(chunk)
        timeout = 0
    return b"".join(chunks)


class PtyOutput:
    def __init__(self, fd: int, renderer: str) -> None:
        self.fd = fd
        self.renderer = renderer
        self.chunks: list[bytes] = []
        self.screen = None
        if renderer == "tui":
            size = os.get_terminal_size(fd)
            self.screen = TerminalModel(size.lines or 24, size.columns or 80)
        self.auto_approve_permissions = True
        self.permission_pending = False
        self.permission_scan_offset = 0

    def mark(self) -> int:
        self.drain()
        return len(b"".join(self.chunks))

    def drain(self, timeout: float = 0.05) -> None:
        chunk = read_available(self.fd, timeout)
        self.chunks.append(chunk)
        if self.screen:
            self.screen.feed(chunk)

    def plain(self, start: int = 0) -> str:
        return strip_ansi(b"".join(self.chunks)[start:].decode("utf-8", errors="replace"))

    def wait(self, needle: str, timeout: float = 15.0, start: int = 0) -> str:
        deadline = time.time() + timeout
        plain = ""
        while time.time() < deadline:
            self.drain()
            plain = self.plain(start)
            self._approve_visible_permission(plain)
            if needle in plain:
                return plain
            time.sleep(0.05)
        raise AssertionError(f"Timed out waiting for {needle!r}. Tail:\n{plain[-4000:]}")

    def wait_for_provider(self, started: threading.Event, timeout: float = 15.0) -> None:
        # The UI can hold the assistant draft until its completion audit.
        # Check provider admission while draining the real PTY.
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline and not started.wait(0.05):
            self.drain(0)
        if not started.is_set():
            raise AssertionError(f"Goal did not start its provider request. Tail:\n{self.plain()[-4000:]}")

    def _approve_visible_permission(self, plain: str) -> None:
        if not self.auto_approve_permissions:
            return
        permission_visible = "Tool Permission" in plain or "Allow tool" in plain
        if not permission_visible:
            return
        full_plain = self.plain()
        if self.permission_pending:
            completion = re.search(
                r"Goal evidence (?:passed|failed)|was not executed because permission was denied",
                full_plain[self.permission_scan_offset:],
            )
            if completion is None:
                return
            self.permission_scan_offset += completion.end()
            self.permission_pending = False

        searchable = full_plain[self.permission_scan_offset:]
        permission_prompts = list(re.finditer(r"Tool Permission|\? Allow tool", searchable))
        if not permission_prompts:
            return
        latest_permission = searchable[permission_prompts[-1].start():]
        allowed_markers = ("npm test", "lifecycle-fixture.txt", "npm run build")
        if not any(marker in latest_permission for marker in allowed_markers):
            return
        self.permission_pending = True
        self.permission_scan_offset = len(full_plain)
        os.write(self.fd, b"y" if self.renderer == "tui" else b"y\r")
        time.sleep(0.15)


def owned_draft_visible(screen: TerminalModel, value: str) -> bool:
    """Read past wrapped prompt rows only up to the real cursor."""
    start = screen.composer_start()
    if start is None:
        return False
    lines = screen.lines()
    preceding = [line[2:].rstrip() for line in lines[start:screen.row]]
    draft = "".join(preceding) + lines[screen.row][2:screen.col]
    return "".join(draft.split()) == "".join(value.split())


def send(output: PtyOutput, value: str, key: bytes = b"\r") -> None:
    if output.renderer == "terminal":
        # The raw terminal parser processes text and Enter in order within one
        # batch, preventing an asynchronous permission modal from taking input
        # ownership between those events.
        os.write(output.fd, value.encode("utf-8") + key)
        return
    screen = output.screen
    assert screen is not None

    # The startup banner precedes raw mode and input ownership. Kernel echo
    # cannot acknowledge a draft, and the palette may show intermediary rows.
    deadline = time.monotonic() + 12
    while time.monotonic() < deadline:
        output.drain(0.01)
        flags = termios.tcgetattr(output.fd)[3]
        if (
            not flags & (termios.ICANON | termios.ECHO)
            and screen.composer_start() is not None
        ):
            break
    else:
        raise AssertionError("TUI did not acquire editable raw composer ownership")

    mark = output.mark()
    os.write(output.fd, value.encode("utf-8"))
    deadline = time.monotonic() + 12
    while time.monotonic() < deadline:
        output.drain(0.01)
        if owned_draft_visible(screen, value):
            os.write(output.fd, key)
            return
    raise AssertionError(f"Current owned composer never acknowledged {value!r}: {output.plain(mark)[-1500:]}")


def stop_process(process: subprocess.Popen[bytes], master: int) -> None:
    try:
        os.close(master)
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


def exit_interactively(process: subprocess.Popen[bytes], output: PtyOutput) -> None:
    os.write(output.fd, b"\x03")
    time.sleep(0.2)
    os.write(output.fd, b"\x03")
    deadline = time.time() + 8
    while process.poll() is None and time.time() < deadline:
        output.drain()
        time.sleep(0.05)
    if process.poll() is None:
        raise AssertionError("Orion did not exit after repeated Ctrl+C")


def stop_without_goal_shutdown(process: subprocess.Popen[bytes], output: PtyOutput) -> None:
    """Simulate process loss so restart recovery must pause an active Goal."""
    os.killpg(process.pid, signal.SIGKILL)
    process.wait(timeout=5)
    output.drain()


def last_tool_name(messages: list[dict[str, Any]]) -> str | None:
    if not messages or messages[-1].get("role") != "tool":
        return None
    tool_call_id = messages[-1].get("tool_call_id")
    for message in reversed(messages[:-1]):
        if message.get("role") != "assistant":
            continue
        for call in message.get("tool_calls") or []:
            if call.get("id") == tool_call_id:
                function = call.get("function") or {}
                return str(function.get("name") or "")
    return None


def tool_output_payload(message: dict[str, Any]) -> dict[str, Any]:
    content: Any = message.get("content", "")
    if isinstance(content, list):
        content = "".join(
            str(item.get("text", "")) if isinstance(item, dict) else str(item)
            for item in content
        )
    value: Any = content
    for _ in range(3):
        if isinstance(value, dict) and isinstance(value.get("output"), str):
            value = value["output"]
            continue
        if not isinstance(value, str):
            break
        try:
            value = json.loads(value)
            continue
        except json.JSONDecodeError:
            start = value.find("{")
            end = value.rfind("}")
            if start >= 0 and end > start:
                try:
                    value = json.loads(value[start : end + 1])
                    continue
                except json.JSONDecodeError:
                    pass
            break
    return value if isinstance(value, dict) else {}


class GoalScenario:
    def __init__(self) -> None:
        self.phase = "plan"
        self.lock = threading.Lock()
        self.request_count = 0
        self.completed = threading.Event()
        self.hold_started = threading.Event()
        self.restart_hold_started = threading.Event()

    def set_phase(self, phase: str) -> None:
        with self.lock:
            self.phase = phase

    def get_phase(self) -> str:
        with self.lock:
            return self.phase

    def next_call_id(self, name: str) -> str:
        with self.lock:
            self.request_count += 1
            return f"call-goal-{self.request_count}-{name}"


def make_handler(scenario: GoalScenario) -> type[BaseHTTPRequestHandler]:
    class GoalHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, _format: str, *_args: object) -> None:
            return

        def do_POST(self) -> None:
            if self.path != "/v1/chat/completions":
                self.send_error(404)
                return
            length = int(self.headers.get("content-length", "0"))
            raw = self.rfile.read(length) if length else b"{}"
            request = json.loads(raw.decode("utf-8"))
            messages = request.get("messages") or []

            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Connection", "close")
            self.end_headers()

            try:
                self.respond(messages)
            except (BrokenPipeError, ConnectionResetError):
                return

        def chunk(
            self,
            delta: dict[str, Any],
            finish_reason: str | None = None,
            usage: dict[str, int] | None = None,
        ) -> None:
            payload: dict[str, Any] = {
                "id": "chatcmpl-goal-lifecycle-pty",
                "object": "chat.completion.chunk",
                "created": int(time.time()),
                "model": "mock-goal-lifecycle",
                "choices": [{"index": 0, "delta": delta, "finish_reason": finish_reason}],
            }
            if usage is not None:
                payload["usage"] = usage
            self.wfile.write(f"data: {json.dumps(payload)}\n\n".encode("utf-8"))
            self.wfile.flush()

        def finish_text(self, text: str) -> None:
            self.chunk({"content": text})
            self.chunk(
                {},
                finish_reason="stop",
                usage={"prompt_tokens": 20, "completion_tokens": 5},
            )
            self.wfile.write(b"data: [DONE]\n\n")
            self.wfile.flush()

        def tool(self, name: str, args: dict[str, Any]) -> None:
            self.chunk(
                {
                    "tool_calls": [
                        {
                            "index": 0,
                            "id": scenario.next_call_id(name),
                            "type": "function",
                            "function": {
                                "name": name,
                                "arguments": json.dumps(args, separators=(",", ":")),
                            },
                        }
                    ]
                }
            )
            self.chunk(
                {},
                finish_reason="tool_calls",
                usage={"prompt_tokens": 20, "completion_tokens": 5},
            )
            self.wfile.write(b"data: [DONE]\n\n")
            self.wfile.flush()

        def hold(self, marker: str) -> None:
            if marker == "READY_FOR_COMPACT":
                scenario.hold_started.set()
            elif marker == "READY_FOR_RESTART":
                scenario.restart_hold_started.set()
            self.chunk({"content": marker})
            for _ in range(300):
                time.sleep(0.1)
                self.chunk({"content": ""})

        def completion_mapping(self, result: dict[str, Any]) -> list[dict[str, Any]]:
            criteria = result.get("successCriteria") or []
            evidence = result.get("recentEvidence") or []
            mappings: list[dict[str, Any]] = []
            used: set[str] = set()
            for criterion in criteria:
                statement = str(criterion.get("statement") or "")
                if "lifecycle-test-check" in statement:
                    kind = "test"
                    marker = "lifecycle-test-check"
                elif "lifecycle-fixture" in statement:
                    kind = "file"
                    marker = "lifecycle-fixture"
                elif "lifecycle-build-check" in statement:
                    kind = "build"
                    marker = "lifecycle-build-check"
                else:
                    raise AssertionError(f"Unexpected criterion: {criterion}")
                match = next(
                    (
                        item
                        for item in reversed(evidence)
                        if item.get("kind") == kind
                        and item.get("result") == "passed"
                        and marker in str(item.get("subject") or "")
                        and item.get("id") not in used
                    ),
                    None,
                )
                if not match:
                    raise AssertionError(
                        f"No fresh {kind} evidence containing {marker}: {evidence}"
                    )
                used.add(str(match["id"]))
                mappings.append(
                    {
                        "criterion_id": criterion["id"],
                        "evidence_ids": [match["id"]],
                    }
                )
            if len(mappings) != 3:
                raise AssertionError(f"Expected three criterion mappings, got {mappings}")
            return mappings

        def respond(self, messages: list[dict[str, Any]]) -> None:
            phase = scenario.get_phase()
            last_tool = last_tool_name(messages)

            if phase == "compact":
                self.finish_text(
                    "Durable Goal compact checkpoint: three criteria, repaired fixture, "
                    "fresh verification pending final audit."
                )
                return
            if phase == "restart_hold":
                self.hold("READY_FOR_RESTART")
                return
            if phase == "hold":
                self.hold("READY_FOR_COMPACT")
                return

            if phase == "plan":
                if last_tool == "update_goal_plan":
                    scenario.set_phase("repair")
                    self.finish_text("GOAL_PLAN_WITH_THREE_CRITERIA_READY")
                else:
                    self.tool(
                        "update_goal_plan",
                        {
                            "phase": "implementation",
                            "steps": [
                                {"description": "Run lifecycle test", "done": False},
                                {"description": "Repair lifecycle fixture", "done": False},
                                {"description": "Reverify test and build", "done": False},
                            ],
                            "next_action": "Run the intentionally failing lifecycle test",
                            "derived_criteria": [
                                {
                                    "statement": "lifecycle-fixture.txt stores the repaired marker",
                                    "evidence_kinds": ["file"],
                                },
                                {
                                    "statement": "lifecycle-build-check passes after repair",
                                    "evidence_kinds": ["build"],
                                },
                            ],
                        },
                    )
                return

            if phase == "repair":
                if last_tool == "exec_command":
                    self.tool(
                        "write_file",
                        {"path": "lifecycle-fixture.txt", "content": "repaired-marker\n"},
                    )
                elif last_tool == "write_file":
                    scenario.set_phase("verify")
                    self.finish_text("FAILED_TEST_REPAIRED_WITH_FILE_CHANGE")
                else:
                    self.tool(
                        "exec_command",
                        {"command": "npm test -- lifecycle-test-check", "timeout": 15000},
                    )
                return

            if phase == "verify":
                if last_tool == "exec_command":
                    last_content = str(messages[-1].get("content") or "")
                    if "lifecycle-build-check" in last_content:
                        scenario.set_phase("hold")
                        self.finish_text("FRESH_TEST_AND_BUILD_REVERIFY_COMPLETE")
                    else:
                        self.tool(
                            "exec_command",
                            {
                                "command": "npm run build -- lifecycle-build-check",
                                "timeout": 15000,
                            },
                        )
                else:
                    self.tool(
                        "exec_command",
                        {"command": "npm test -- lifecycle-test-check", "timeout": 15000},
                    )
                return

            if phase == "complete":
                if last_tool == "get_goal":
                    result = tool_output_payload(messages[-1])
                    self.tool(
                        "update_goal",
                        {
                            "status": "complete",
                            "criterion_evidence": self.completion_mapping(result),
                        },
                    )
                elif last_tool == "update_goal":
                    scenario.completed.set()
                    self.finish_text("GOAL_LIFECYCLE_COMPLETION_REQUEST_SUBMITTED")
                else:
                    self.tool("get_goal", {})
                return

            raise AssertionError(f"Unknown scenario phase: {phase}")

    return GoalHandler


def start_server(scenario: GoalScenario) -> tuple[ThreadingHTTPServer, str]:
    server = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(scenario))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    host, port = server.server_address
    return server, f"http://{host}:{port}/v1"


def seed_fixture(project: Path) -> None:
    (project / "package.json").write_text(
        json.dumps(
            {
                "name": "goal-lifecycle-pty-fixture",
                "private": True,
                "scripts": {
                    "test": "node check-test.js",
                    "build": "node check-build.js",
                },
            }
        ),
        encoding="utf-8",
    )
    check = (
        "const fs = require('fs');\n"
        "const value = fs.readFileSync('lifecycle-fixture.txt', 'utf8').trim();\n"
        "if (value !== 'repaired-marker') {\n"
        "  console.error('lifecycle fixture is not repaired');\n"
        "  process.exit(1);\n"
        "}\n"
        "console.log('lifecycle verification passed');\n"
    )
    (project / "check-test.js").write_text(check, encoding="utf-8")
    (project / "check-build.js").write_text(check, encoding="utf-8")
    (project / "lifecycle-fixture.txt").write_text("broken-marker\n", encoding="utf-8")
    subprocess.run(["git", "init", "-q"], cwd=project, check=True)
    subprocess.run(["git", "config", "user.name", "Orion PTY"], cwd=project, check=True)
    subprocess.run(
        ["git", "config", "user.email", "orion-pty@example.invalid"],
        cwd=project,
        check=True,
    )
    subprocess.run(["git", "add", "."], cwd=project, check=True)
    subprocess.run(
        ["git", "commit", "-q", "-m", "test: seed broken lifecycle fixture"],
        cwd=project,
        check=True,
    )


def spawn_orion(
    repo: Path,
    project: Path,
    config_dir: Path,
    renderer: str,
) -> tuple[subprocess.Popen[bytes], int]:
    master, slave = pty.openpty()
    env = os.environ.copy()
    env.update(
        {
            "ORION_CODE_CONFIG_DIR": str(config_dir),
            "ORION_CODE_API_KEY": "sk-goal-lifecycle-pty",
            "TERM": "xterm-256color",
            "NO_COLOR": "1",
            "FORCE_COLOR": "0",
        }
    )
    source_command = [
        str(repo / "node_modules" / ".bin" / "ts-node"),
        str(repo / "src" / "cli.ts"),
    ]
    command = resolve_orion_command(repo, source_command)
    if renderer == "terminal":
        command = [*command, "--ui", "terminal"]
    process = subprocess.Popen(
        command,
        cwd=project,
        stdin=slave,
        stdout=slave,
        stderr=slave,
        env=env,
        start_new_session=True,
    )
    os.close(slave)
    return process, master


def find_goal_sidecar(config_dir: Path) -> Path:
    # Goal locks are transient directories named `<session>.goal.json.lock`.
    # A recursive walk can enter one just before Orion removes it and fail with
    # FileNotFoundError under full-suite load. The storage layout is fixed, so
    # scan only the sessions directory level and never traverse lock contents.
    matches = list(config_dir.glob("projects/*/sessions/*.goal.json"))
    if len(matches) != 1:
        raise AssertionError(f"Expected one Goal sidecar, found {matches}")
    return matches[0]


def find_thread_event_log(config_dir: Path) -> Path:
    matches = list(config_dir.glob("projects/*/threads-v2/*.events.v1.jsonl"))
    if len(matches) != 1:
        raise AssertionError(f"Expected one v2 Thread event log, found {matches}")
    return matches[0]


def latest_goal_state(config_dir: Path) -> dict[str, Any]:
    latest: dict[str, Any] | None = None
    for line in find_thread_event_log(config_dir).read_text(encoding="utf-8").splitlines():
        record = json.loads(line)
        event = record.get("event") or {}
        payload = event.get("payload") or {}
        if payload.get("type") != "turn.committed":
            continue
        receipt = json.loads((payload.get("data") or {}).get("receipt") or "{}")
        serialized = receipt.get("goalState")
        if isinstance(serialized, str):
            latest = json.loads(serialized)
    if latest is None:
        raise AssertionError("No Goal state was persisted in the v2 Turn log")
    return latest


def thread_id_from_log(config_dir: Path) -> str:
    suffix = ".events.v1.jsonl"
    name = find_thread_event_log(config_dir).name
    if not name.endswith(suffix):
        raise AssertionError(f"Unexpected Thread log name: {name}")
    return name[: -len(suffix)]


def encode_project_path(project_path: Path) -> str:
    normalized = str(project_path.resolve()).replace("\\", "/")
    encoded = re.sub(r"[^A-Za-z0-9]+", "-", normalized).strip("-")
    suffix = hashlib.sha256(normalized.encode("utf-8")).hexdigest()[:8]
    return f"{encoded or 'root'}-{suffix}"


def load_session_meta(config_dir: Path, project: Path, session_id: str) -> dict[str, Any]:
    path = (
        config_dir
        / "projects"
        / encode_project_path(project)
        / "sessions"
        / f"{session_id}.json"
    )
    return json.loads(path.read_text(encoding="utf-8"))


def run_renderer(repo: Path, renderer: str) -> None:
    scenario = GoalScenario()
    # Keep the autonomous continuation in a cancellable provider request while
    # the PTY drives the durable control plane. Completion/no-progress/budget
    # semantics are covered by the production Goal V2 E2E suite; this smoke
    # proves real renderer input, TurnCommit persistence, restart and tombstones.
    scenario.set_phase("hold")
    server, base_url = start_server(scenario)
    try:
        with tempfile.TemporaryDirectory(prefix=f"orion-goal-{renderer}-") as root_value:
            root = Path(root_value)
            project = root / "project"
            config_dir = root / "config"
            project.mkdir()
            config_dir.mkdir()
            seed_fixture(project)
            write_mock_orion_config(
                config_dir,
                base_url=base_url,
                model="mock-goal-lifecycle",
            )

            process, master = spawn_orion(repo, project, config_dir, renderer)
            output = PtyOutput(master, renderer)
            try:
                boot_marker = "ORION CODE | 猎户座" if renderer == "tui" else "technical terminal UI"
                output.wait(boot_marker, timeout=25)
                if renderer == "terminal":
                    output.wait("Ready.", timeout=10)
                    output.wait("›", timeout=10)
                    time.sleep(0.2)

                send(output, "/goal Keep running until the durable Goal control smoke is cleared")
                output.wait_for_provider(scenario.hold_started)
                if latest_goal_state(config_dir).get("status") != "active":
                    raise AssertionError("Goal create was not committed as active")

                pause_mark = output.mark()
                send(output, "/goal pause")
                output.wait("Goal paused.", timeout=12, start=pause_mark)
                output.wait("Goal: [paused]", timeout=12, start=pause_mark)
                paused = latest_goal_state(config_dir)
                if paused.get("status") != "paused":
                    raise AssertionError(f"Goal pause was not durable: {paused}")

                scenario.hold_started.clear()
                resume_mark = output.mark()
                send(output, "/goal resume")
                output.wait("Goal resumed.", timeout=12, start=resume_mark)
                output.wait("Goal: [active]", timeout=12, start=resume_mark)
                output.wait_for_provider(scenario.hold_started)
                if latest_goal_state(config_dir).get("status") != "active":
                    raise AssertionError("Goal resume was not committed as active")

                clear_mark = output.mark()
                send(output, "/goal clear")
                output.wait("Goal cleared at the durable control boundary.", timeout=12, start=clear_mark)
                cleared = latest_goal_state(config_dir)
                if cleared.get("kind") != "goal_tombstone" or cleared.get("reason") != "user_clear":
                    raise AssertionError(f"Goal clear did not persist a tombstone: {cleared}")
                send(output, "/goal status")
                output.wait("No Goal exists; the previous Goal was cleared.", timeout=10)
                if renderer == "tui":
                    output.wait("BUILD", timeout=10)
                session_id = thread_id_from_log(config_dir)
                exit_interactively(process, output)
            finally:
                stop_process(process, master)

            # A cleared Goal must remain cleared after a real process restart and
            # /resume. No autonomous provider call may be resurrected.
            scenario.set_phase("restart_hold")
            scenario.restart_hold_started.clear()
            restarted, restarted_master = spawn_orion(repo, project, config_dir, renderer)
            restarted_output = PtyOutput(restarted_master, renderer)
            try:
                boot_marker = "ORION CODE | 猎户座" if renderer == "tui" else "technical terminal UI"
                restarted_output.wait(boot_marker, timeout=25)
                if renderer == "terminal":
                    restarted_output.wait("Ready.", timeout=10)
                    restarted_output.wait("›", timeout=10)
                    time.sleep(0.2)
                resume_mark = restarted_output.mark()
                send(restarted_output, f"/resume {session_id}")
                restarted_output.wait("Resumed session", timeout=15, start=resume_mark)
                send(restarted_output, "/goal status")
                restarted_output.wait(
                    "No Goal exists; the previous Goal was cleared.",
                    timeout=12,
                    start=resume_mark,
                )
                time.sleep(0.5)
                restarted_output.drain()
                if scenario.restart_hold_started.is_set():
                    raise AssertionError("Restart resurrected a cleared Goal continuation")
                exit_interactively(restarted, restarted_output)
            finally:
                stop_process(restarted, restarted_master)
    finally:
        server.shutdown()
        server.server_close()

    print(f"GOAL_LIFECYCLE_PTY_{renderer.upper()}_OK")


def main() -> int:
    repo = Path(__file__).resolve().parents[2]
    renderers = [
        value.strip()
        for value in os.environ.get("ORION_GOAL_PTY_RENDERERS", "tui,terminal").split(",")
        if value.strip()
    ]
    if not renderers or any(renderer not in {"tui", "terminal"} for renderer in renderers):
        raise SystemExit("ORION_GOAL_PTY_RENDERERS must contain tui and/or terminal")
    for renderer in renderers:
        run_renderer(repo, renderer)
    print("GOAL_LIFECYCLE_PTY_OK")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
