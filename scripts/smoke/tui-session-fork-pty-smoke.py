#!/usr/bin/env python3
"""Exercise /fork through the default Orion TUI and its persisted session store."""

from __future__ import annotations

import argparse
import fcntl
import hashlib
import json
import os
import pty
import runpy
import shutil
import struct
import subprocess
import tempfile
import termios
import threading
import time
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from pty_runner_identity import find_package_root, resolve_orion_command
from pty_test_config import write_mock_orion_config


SCRIPT = Path(__file__).resolve()
HELPERS = runpy.run_path(str(SCRIPT.with_name("goal-lifecycle-pty-smoke.py")))
MODEL = "mock-session-fork"
SHARED_FIRST = "FORK_SHARED_USER_A"
SHARED_SECOND = "FORK_SHARED_USER_B"
INTERRUPTED = "FORK_INTERRUPTED_USER"
PARENT_GOAL = "FORK_PARENT_GOAL"
FORK_ONLY = "FORK_CHILD_ONLY"
PARENT_ONLY = "FORK_PARENT_ONLY"
CHILD_RESTART = "FORK_CHILD_RESTART"
NAMED_FORK = "FORK_NAMED_CHILD"
SOURCE_NAME = "fork-parent-saved"
BASELINE_RESUME = "FORK_BASELINE_RESUME"
BASELINE_NEW = "FORK_BASELINE_NEW"
WORKSPACE_PROOF = "session-fork-workspace-proof.txt"
WORKSPACE_CONTENT = "FORK_TOOL_EFFECT_ONCE\n"
REPLIES = {
    SHARED_FIRST: "FORK_SHARED_ASSISTANT_A",
    SHARED_SECOND: "FORK_SHARED_ASSISTANT_B",
    FORK_ONLY: "FORK_CHILD_REPLY",
    PARENT_ONLY: "FORK_PARENT_REPLY",
    CHILD_RESTART: "FORK_CHILD_RESTART_REPLY",
    NAMED_FORK: "FORK_NAMED_CHILD_REPLY",
    BASELINE_RESUME: "FORK_BASELINE_RESUME_REPLY",
    BASELINE_NEW: "FORK_BASELINE_NEW_REPLY",
}


def require(condition: object, message: str) -> None:
    if not condition:
        raise AssertionError(message)


def digest(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def message_text(message: dict) -> str:
    content = message.get("content", "")
    if isinstance(content, str):
        return content
    return "".join(item.get("text", "") for item in content if isinstance(item, dict))


class Scenario:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.requests: list[dict] = []
        self.error: str | None = None
        self.holds = {
            marker: (threading.Event(), threading.Event())
            for marker in (INTERRUPTED, PARENT_GOAL)
        }

    def snapshot(self) -> list[dict]:
        with self.lock:
            return list(self.requests)

    def release(self) -> None:
        for _, release in self.holds.values():
            release.set()

    def handler(self) -> type[BaseHTTPRequestHandler]:
        scenario = self

        class FixtureHandler(BaseHTTPRequestHandler):
            def log_message(self, *_args: object) -> None:
                pass

            def chunk(self, delta: dict, finish_reason: str | None = None) -> None:
                payload = {
                    "id": "session-fork-pty",
                    "object": "chat.completion.chunk",
                    "created": int(time.time()),
                    "model": MODEL,
                    "choices": [{"index": 0, "delta": delta, "finish_reason": finish_reason}],
                }
                self.wfile.write(f"data: {json.dumps(payload)}\n\n".encode())
                self.wfile.flush()

            def finish_stream(self, reason: str) -> None:
                self.chunk({}, reason)
                self.wfile.write(b"data: [DONE]\n\n")
                self.wfile.flush()

            def do_POST(self) -> None:
                if self.path != "/v1/chat/completions":
                    self.send_error(404)
                    return
                try:
                    request = json.loads(self.rfile.read(int(self.headers["content-length"])))
                    messages = request["messages"]
                    latest_user = next(
                        message_text(item) for item in reversed(messages) if item["role"] == "user"
                    )
                    # Use exact matching for ordinary turns. Goal input is wrapped
                    # in a runtime-generated context message.
                    marker = latest_user if latest_user in REPLIES else next(
                        (name for name in scenario.holds if name in latest_user), None
                    )
                    with scenario.lock:
                        scenario.requests.append({"marker": marker, "messages": messages})
                    require(request.get("stream"), "The scenario did not use the normal streaming path")
                    require(marker is not None, f"Unexpected fixture prompt: {latest_user!r}")
                    self.send_response(200)
                    self.send_header("Content-Type", "text/event-stream")
                    self.send_header("Connection", "close")
                    self.end_headers()
                    if marker in scenario.holds:
                        started, release = scenario.holds[marker]
                        self.chunk({"content": f"{marker}_PARTIAL"})
                        started.set()
                        require(release.wait(25), f"Held provider request {marker} was never released")
                        self.finish_stream("stop")
                        return
                    if marker == SHARED_FIRST and messages[-1]["role"] != "tool":
                        self.chunk({"tool_calls": [{
                            "index": 0,
                            "id": "call-session-fork-proof",
                            "type": "function",
                            "function": {
                                "name": "exec_command",
                                "arguments": json.dumps({
                                    "command": f"printf 'FORK_TOOL_EFFECT_ONCE\\n' >> {WORKSPACE_PROOF}",
                                    "timeout": 5_000,
                                }),
                            },
                        }]})
                        self.finish_stream("tool_calls")
                        return
                    self.chunk({"content": REPLIES[marker]})
                    self.finish_stream("stop")
                except (BrokenPipeError, ConnectionResetError):
                    return
                except Exception as error:
                    scenario.error = str(error)
                    self.close_connection = True

        return FixtureHandler


class SessionStore:
    def __init__(self, config: Path, project: Path) -> None:
        root = config / "projects" / HELPERS["encode_project_path"](project)
        self.threads = root / "threads-v2"
        self.sessions = root / "sessions"

    def entries(self) -> dict:
        path = self.threads / "index.v1.json"
        return json.loads(path.read_text())["sessions"] if path.exists() else {}

    def log(self, session_id: str) -> Path:
        return self.threads / f"{self.entries()[session_id]['threadId']}.events.v1.jsonl"

    def events(self, session_id: str) -> list[dict]:
        path = self.log(session_id)
        if not path.is_file():
            return []
        # The last line may be in flight. Snapshot only complete log records.
        rows = path.read_text().splitlines(keepends=True)
        return [json.loads(line)["event"] for line in rows if line.endswith("\n")]

    def turn(self, marker: str, terminal: str = "completed") -> tuple[str, dict] | None:
        for session_id in self.entries():
            events = self.events(session_id)
            starts = [
                event for event in events
                if event["payload"]["type"] == "turn.started"
                and event["payload"]["data"].get("input") == marker
            ]
            if not starts:
                continue
            require(len(starts) == 1, f"Repeated durable input: {marker}")
            turn_id = starts[0]["turnId"]
            owned = [event for event in events if event.get("turnId") == turn_id]
            if not any(event["payload"]["type"] == f"turn.{terminal}" for event in owned):
                continue
            commits = [
                json.loads(event["payload"]["data"]["receipt"])
                for event in owned if event["payload"]["type"] == "turn.committed"
            ]
            require(len(commits) == 1, f"Expected a single commit for {marker}")
            require(commits[0]["terminal"] == terminal, f"Wrong committed terminal for {marker}")
            return session_id, commits[0]
        return None

    def goal(self, session_id: str) -> dict | None:
        for event in reversed(self.events(session_id)):
            if event["payload"]["type"] == "turn.committed":
                receipt = json.loads(event["payload"]["data"]["receipt"])
                if receipt.get("goalState"):
                    return json.loads(receipt["goalState"])
        return None

    def meta(self, session_id: str) -> dict:
        return json.loads((self.sessions / f"{session_id}.json").read_text())


@contextmanager
def launch(command: list[str], project: Path, config: Path, evidence: Path, label: str):
    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 45, 150, 0, 0))
    home = config.parent / "home"
    home.mkdir(exist_ok=True)
    env = {
        **os.environ,
        "HOME": str(home),
        "ORION_CODE_CONFIG_DIR": str(config),
        "ORION_CODE_DISABLE_ENV_FILES": "1",
        "ORION_CODE_API_KEY": "sk-local-session-fork-fixture",
        "TERM": "xterm-256color",
        "NO_COLOR": "1",
        "FORCE_COLOR": "0",
    }
    env.pop("TMUX", None)
    env.pop("TMUX_PANE", None)
    try:
        process = subprocess.Popen(
            command, cwd=project, stdin=slave, stdout=slave, stderr=slave,
            env=env, start_new_session=True,
        )
    finally:
        os.close(slave)
    output = HELPERS["PtyOutput"](master, "tui")
    output.auto_approve_permissions = False
    try:
        output.wait("ORION CODE | 猎户座", timeout=25)
        yield output
        HELPERS["send"](output, "/quit")
        deadline = time.monotonic() + 10
        while process.poll() is None and time.monotonic() < deadline:
            output.drain(0.05)
        require(process.poll() == 0, f"{label} TUI did not quit cleanly: {process.poll()}")
    finally:
        output.drain(0)
        (evidence / f"{label}.pty.txt").write_text(output.plain(), encoding="utf-8")
        HELPERS["stop_process"](process, master)


def wait_until(output, scenario: Scenario, get_value, description: str, timeout: float = 15):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        output.drain(0.04)
        require(not scenario.error, f"Fixture provider failed: {scenario.error}")
        value = get_value()
        if value:
            return value
    raise AssertionError(f"{description}. TUI tail:\n{output.plain()[-2500:]}")


def submit_turn(output, store: SessionStore, scenario: Scenario, marker: str) -> tuple[str, dict]:
    mark = output.mark()
    HELPERS["send"](output, marker)
    result = wait_until(
        output, scenario, lambda: store.turn(marker), f"No completed turn for {marker}"
    )
    output.wait(REPLIES[marker], start=mark)
    return result


def resume(output, session_id: str) -> None:
    mark = output.mark()
    HELPERS["send"](output, f"/resume {session_id}")
    output.wait(f"Resumed session {session_id[:8]}", start=mark)


def request_for(scenario: Scenario, marker: str) -> list[dict]:
    matches = [row["messages"] for row in scenario.snapshot() if row["marker"] == marker]
    require(len(matches) == 1, f"{marker} expected one model request, found {len(matches)}")
    return matches[0]


def assert_context(messages: list[dict], included: list[str], excluded: list[str], label: str) -> None:
    text = "\n".join(message_text(message) for message in messages)
    for marker in included:
        require(marker in text, f"{label} missing inherited marker {marker}")
    for marker in excluded:
        require(marker not in text, f"{label} unexpectedly included {marker}")


def run_baseline(command, project, config, evidence, scenario, store) -> dict:
    with launch(command, project, config, evidence, "baseline") as output:
        source_id, _ = submit_turn(output, store, scenario, SHARED_FIRST)
        mark = output.mark()
        HELPERS["send"](output, "/fork")
        output.wait("Unknown command /fork", start=mark)
        resume(output, source_id)
        resumed, _ = submit_turn(output, store, scenario, BASELINE_RESUME)
        require(resumed == source_id, "/resume did not retain the original session ID")
        assert_context(
            request_for(scenario, BASELINE_RESUME),
            [SHARED_FIRST, REPLIES[SHARED_FIRST]], [], "baseline /resume",
        )
        mark = output.mark()
        HELPERS["send"](output, "/new")
        output.wait("New session", start=mark)
        fresh, _ = submit_turn(output, store, scenario, BASELINE_NEW)
        require(fresh != source_id, "/new unexpectedly reused the source ID")
        assert_context(
            request_for(scenario, BASELINE_NEW), [],
            [SHARED_FIRST, REPLIES[SHARED_FIRST]], "baseline /new",
        )
    return {"sourceSession": source_id, "newSession": fresh, "forkCommand": "unknown"}


def run_candidate(command, project, config, evidence, scenario, store) -> dict:
    with launch(command, project, config, evidence, "candidate-initial") as output:
        source_id, _ = submit_turn(output, store, scenario, SHARED_FIRST)
        second_id, boundary = submit_turn(output, store, scenario, SHARED_SECOND)
        require(second_id == source_id, "The seed turns were saved under different sessions")
        mark = output.mark()
        HELPERS["send"](output, f"/rename {SOURCE_NAME}")
        output.wait('Renamed session', start=mark)
        require(store.meta(source_id).get("name") == SOURCE_NAME, "Source rename was not durable")
        workspace = project / WORKSPACE_PROOF
        require(workspace.read_text() == WORKSPACE_CONTENT, "The sample tool did not write exactly once")

        started, release = scenario.holds[INTERRUPTED]
        HELPERS["send"](output, INTERRUPTED)
        output.wait_for_provider(started)
        during = len(scenario.snapshot())
        mark = output.mark()
        HELPERS["send"](output, "/fork")
        output.wait("/fork rejected: an agent operation is active.", start=mark)
        require(len(scenario.snapshot()) == during, "Rejected fork started a provider request")
        require(set(store.entries()) == {source_id}, "Rejected fork published a session")
        os.write(output.fd, b"\x1bX")
        _, interrupted = wait_until(
            output, scenario, lambda: store.turn(INTERRUPTED, "interrupted"),
            "The interrupted tail was not committed",
        )
        release.set()
        os.write(output.fd, b"\x15")

        started, release = scenario.holds[PARENT_GOAL]
        HELPERS["send"](output, f"/goal Follow the separate objective {PARENT_GOAL}")
        output.wait_for_provider(started)
        mark = output.mark()
        HELPERS["send"](output, "/goal pause")
        output.wait("Goal paused.", start=mark)
        def paused_goal():
            state = store.goal(source_id)
            return state if state and state.get("status") == "paused" else None

        goal = wait_until(output, scenario, paused_goal, "Source Goal was not durably paused")
        release.set()
        before = len(scenario.snapshot())
        source_log = store.log(source_id)
        source_before = digest(source_log)
        sessions_before = set(store.entries())
        mark = output.mark()
        HELPERS["send"](output, "/fork")
        output.wait("Workspace files are shared.", start=mark)
        new_sessions = set(store.entries()) - sessions_before
        require(len(new_sessions) == 1, f"Unexpected fork session count: {new_sessions}")
        child_id = next(iter(new_sessions))
        require(len(scenario.snapshot()) == before, "Fork itself called the provider")
        require(digest(source_log) == source_before, "Fork changed the source event log")
        require(store.goal(source_id) == goal, "Fork changed the source Goal")
        require(workspace.read_text() == WORKSPACE_CONTENT, "Fork replayed a tool effect")
        meta = store.meta(child_id)
        require(
            meta.get("forkedFrom") == {"sessionId": source_id, "turnId": boundary["turnId"]},
            f"Incorrect fork lineage: {meta.get('forkedFrom')!r}",
        )
        require(not meta.get("activeGoalId"), "Fork inherited goal metadata")
        require(store.goal(child_id) is None, "Fork acquired a Goal record")
        forbidden_events = {"turn.queued", "tool.receipt", "plan.review_requested"}
        require(
            not any(event["payload"]["type"] in forbidden_events for event in store.events(child_id)),
            "Fork inherited executable receipts, pending turns, or plan state",
        )
        actual_child_id, _ = submit_turn(output, store, scenario, FORK_ONLY)
        require(actual_child_id == child_id, "The fork did not activate the new session")

    with launch(command, project, config, evidence, "candidate-restarted") as output:
        resume(output, source_id)
        parent_restarted, next_boundary = submit_turn(output, store, scenario, PARENT_ONLY)
        require(parent_restarted == source_id, "Restart failed to restore parent session")
        require(store.goal(source_id) == goal, "Parent Goal changed after a normal continuation")
        resume(output, child_id)
        child_restarted, _ = submit_turn(output, store, scenario, CHILD_RESTART)
        require(child_restarted == child_id, "Restart failed to restore child session")
        require(store.goal(child_id) is None, "Restart promoted a Goal in the child")

        original_sessions = set(store.entries())
        before = len(scenario.snapshot())
        mark = output.mark()
        HELPERS["send"](output, f"/fork {SOURCE_NAME}")
        output.wait("Workspace files are shared.", start=mark)
        named_children = set(store.entries()) - original_sessions
        require(len(named_children) == 1, f"Unexpected named fork count: {named_children}")
        named_id = next(iter(named_children))
        require(len(scenario.snapshot()) == before, "Saved-name fork itself called the provider")
        require(
            store.meta(named_id).get("forkedFrom") ==
            {"sessionId": source_id, "turnId": next_boundary["turnId"]},
            "The saved-name fork selected the wrong source or boundary",
        )
        named_restarted, _ = submit_turn(output, store, scenario, NAMED_FORK)
        require(named_restarted == named_id, "The saved-name fork did not activate")

    shared_context = [SHARED_FIRST, SHARED_SECOND, REPLIES[SHARED_FIRST], REPLIES[SHARED_SECOND]]
    forbidden = [INTERRUPTED, PARENT_GOAL, PARENT_ONLY, "FORK_TOOL_EFFECT_ONCE", "call-session-fork-proof"]
    child_first_request = request_for(scenario, FORK_ONLY)
    child_restart_request = request_for(scenario, CHILD_RESTART)
    assert_context(child_first_request, shared_context, forbidden, "child first request")
    assert_context(child_restart_request, [*shared_context, FORK_ONLY], forbidden, "child after restart")
    assert_context(
        request_for(scenario, PARENT_ONLY), shared_context, [FORK_ONLY, CHILD_RESTART],
        "parent after restart",
    )
    named_request = request_for(scenario, NAMED_FORK)
    assert_context(
        named_request, [*shared_context, PARENT_ONLY], [FORK_ONLY, CHILD_RESTART],
        "named-source fork from a different active session",
    )
    for messages in (child_first_request, child_restart_request, named_request):
        require(
            not any(msg["role"] == "tool" or msg.get("tool_calls") for msg in messages),
            "A fork request inherited provider tool protocol",
        )
    require(workspace.read_text() == WORKSPACE_CONTENT, "A child or restart replayed the fixture tool")
    return {
        "sourceSession": source_id,
        "childSession": child_id,
        "namedSourceChildSession": named_id,
        "sourceBoundaryTurn": boundary["turnId"],
        "excludedInterruptedTurn": interrupted["turnId"],
        "sourceUnchangedThroughFork": True,
        "sourceGoalStatus": goal["status"],
        "noProviderRequestsForFork": True,
        "fixtureToolExecutions": 1,
        "restartRetainedBothSessionIDs": True,
        "providerHistoriesIsolated": True,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--baseline", action="store_true", help="Qualify the pre-fork CLI")
    parser.add_argument("--evidence", type=Path)
    args = parser.parse_args()
    repo = SCRIPT.parents[2]
    command = resolve_orion_command(repo, [str(repo / "bin" / "orion")])
    scenario = Scenario()
    server = ThreadingHTTPServer(("127.0.0.1", 0), scenario.handler())
    server_thread = threading.Thread(target=server.serve_forever, daemon=True)
    server_thread.start()
    begin = time.monotonic()
    with tempfile.TemporaryDirectory(prefix="orion-session-fork-pty-") as value:
        root = Path(value)
        project = root / "project"
        config = root / "config"
        project.mkdir()
        evidence = args.evidence or root / "evidence"
        evidence.mkdir(parents=True, exist_ok=True)
        subprocess.run(["git", "init", "-q", str(project)], check=True)
        write_mock_orion_config(
            config, base_url=f"http://127.0.0.1:{server.server_port}/v1", model=MODEL,
        )
        store = SessionStore(config, project)
        try:
            run = run_baseline if args.baseline else run_candidate
            result = run(command, project, config, evidence, scenario, store)
        finally:
            scenario.release()
            server.shutdown()
            server.server_close()
            server_thread.join()
            (evidence / "provider-requests.json").write_text(
                json.dumps(scenario.snapshot(), indent=2) + "\n", encoding="utf-8",
            )
            for session_id in store.entries():
                if store.log(session_id).is_file():
                    shutil.copyfile(store.log(session_id), evidence / f"{session_id}.events.jsonl")
        package_root = find_package_root(Path(command[0])) if os.environ.get("ORION_BIN") else repo
        implementation = [
            "commands/registry",
            "commands/session-command-handlers",
            "commands/session-commands",
            "runtime/agent-runtime-controller",
            "runtime/thread-session-view",
            "services/compact/compact",
            "services/session-storage",
        ]
        prefix, suffix = ("dist", ".js") if (package_root / "dist" / "cli.js").is_file() else ("src", ".ts")
        result.update({
            "requestCount": len(scenario.snapshot()),
            "elapsedSeconds": round(time.monotonic() - begin, 3),
            "smokeSha256": digest(SCRIPT),
            "runnerModules": {
                f"{prefix}/{module}{suffix}": digest(package_root / prefix / f"{module}{suffix}")
                for module in implementation
            },
        })
        (evidence / "receipt.json").write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
        print(json.dumps(result, sort_keys=True))
    print("TUI_SESSION_FORK_BASELINE_OK" if args.baseline else "TUI_SESSION_FORK_RESTART_ISOLATION_OK")


if __name__ == "__main__":
    main()
