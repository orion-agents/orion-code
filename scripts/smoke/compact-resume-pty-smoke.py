#!/usr/bin/env python3
"""Real CLI compact/restart/Goal completion, with no seeded success receipts.

The controlled loopback Provider supplies model responses only. Orion itself
creates the session/Goal, reads the file, executes npm test, compacts and commits
every receipt. Completion must link the real structured test evidence.
"""
from __future__ import annotations

import importlib.util
import io
import json
import os
import re
from pathlib import Path
import signal
import tempfile
import termios
import threading
import time

from pty_test_config import write_mock_orion_config

SCRIPT = Path(__file__).resolve()
spec = importlib.util.spec_from_file_location("orion_goal_pty_helpers", SCRIPT.with_name("goal-lifecycle-pty-smoke.py"))
assert spec and spec.loader
helpers = importlib.util.module_from_spec(spec)
spec.loader.exec_module(helpers)

SUMMARY = "Compact checkpoint: read lifecycle-fixture.txt and run npm test; npm test must pass. Preserve the paused Goal. No file has been modified."


def handler_for(scenario):
    base = helpers.make_handler(scenario)

    class Handler(base):
        def do_POST(self):
            raw = self.rfile.read(int(self.headers.get("content-length", "0")))
            request = json.loads(raw or b"{}")
            with scenario.lock:
                scenario.http_requests += 1
            # The actual summarizer uses a non-streaming chat request.
            if scenario.get_phase() == "compact" and not request.get("stream"):
                body = json.dumps({
                    "id": "compact-fixture", "object": "chat.completion",
                    "created": int(time.time()), "model": "mock-compact-resume",
                    "choices": [{"index": 0, "message": {"role": "assistant", "content": SUMMARY}, "finish_reason": "stop"}],
                    "usage": {"prompt_tokens": 20, "completion_tokens": 10},
                }).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Connection", "close")
                self.end_headers()
                self.wfile.write(body)
                self.wfile.flush()
                return
            self.rfile = io.BytesIO(raw)
            super().do_POST()

        def respond(self, messages):
            if scenario.get_phase() == "compact":
                self.finish_text(SUMMARY)
                return
            if scenario.get_phase() == "finish_read":
                tool = helpers.last_tool_name(messages)
                if tool == "read_file":
                    content = str(messages[-1].get("content", ""))
                    if "repaired-marker" not in content or '"success":false' in content.replace(" ", ""):
                        raise AssertionError("Real read_file result did not contain the fixture value")
                    scenario.real_read.set()
                    self.tool("exec_command", {"command": "npm test", "timeout": 15000})
                elif tool == "exec_command":
                    content = str(messages[-1].get("content", ""))
                    if "lifecycle verification passed" not in content:
                        raise AssertionError("The actual npm test did not pass")
                    scenario.real_test.set()
                    self.finish_text("COMPACT_GOAL_READ_COMPLETE: npm test passed")
                else:
                    self.tool("read_file", {"path": "lifecycle-fixture.txt"})
                return
            super().respond(messages)

    return Handler



def owned_draft_visible(plain, value):
    """Only the last owned composer row may acknowledge the current draft."""
    rows = re.findall(r"│ › ([^\r\n]*)", plain)
    return bool(rows) and value[-48:] in rows[-1]


def send(output, value):
    # The startup banner precedes raw mode/input ownership. A kernel echo or an
    # older intermediate frame is not an acknowledgement of an editable draft.
    deadline = time.monotonic() + 12
    while time.monotonic() < deadline:
        output.drain(0.01)
        flags = termios.tcgetattr(output.fd)[3]
        plain = output.plain()
        if not flags & (termios.ICANON | termios.ECHO) and "MODE " in plain and "│ › " in plain:
            break
    else:
        raise AssertionError("TUI did not acquire editable raw composer ownership")
    mark = output.mark()
    os.write(output.fd, value.encode())
    deadline = time.monotonic() + 12
    while time.monotonic() < deadline:
        output.drain(0.01)
        if owned_draft_visible(output.plain(mark), value):
            os.write(output.fd, b"\r")
            return
    raise AssertionError(f"Current owned composer never acknowledged {value!r}: {output.plain(mark)[-1500:]}")


def committed_records(config):
    result = []
    for line in helpers.find_thread_event_log(config).read_text().splitlines():
        event = json.loads(line).get("event") or {}
        if event.get("payload"):
            result.append(event)
    return result


def wait_goal(config, status, output, seconds=25):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        output.drain()
        try:
            state = helpers.latest_goal_state(config)
            if state.get("status") == status:
                return state
        except (AssertionError, FileNotFoundError):
            pass
        time.sleep(0.05)
    raise AssertionError(f"Goal did not reach {status}: {output.plain()[-2500:]}")


def main():
    repo = SCRIPT.parents[2]
    scenario = helpers.GoalScenario()
    scenario.http_requests = 0
    scenario.real_read = threading.Event()
    scenario.real_test = threading.Event()
    scenario.set_phase("hold")
    server = helpers.ThreadingHTTPServer(("127.0.0.1", 0), handler_for(scenario))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    host, port = server.server_address
    process = master = None
    try:
        with tempfile.TemporaryDirectory(prefix="orion-compact-resume-") as value:
            root = Path(value)
            project, config = root / "project", root / "config"
            project.mkdir()
            config.mkdir()
            helpers.seed_fixture(project)
            # The test setup supplies an already-valid fixture; only Orion's
            # real exec_command result may satisfy the required test criterion.
            (project / "lifecycle-fixture.txt").write_text("repaired-marker\n")
            write_mock_orion_config(config, base_url=f"http://{host}:{port}/v1", model="mock-compact-resume")
            process, master = helpers.spawn_orion(repo, project, config, "tui")
            output = helpers.PtyOutput(master, "tui")
            output.wait("ORION CODE | 猎户座", timeout=30)
            send(output, "/goal Read lifecycle-fixture.txt and run npm test to verify its marker. npm test must pass.")
            output.wait("READY_FOR_COMPACT", timeout=25)
            send(output, "/goal pause")
            output.wait("Goal paused.", timeout=20)
            before = wait_goal(config, "paused", output)
            session_id = helpers.thread_id_from_log(config)

            scenario.set_phase("compact")
            mark = output.mark()
            send(output, "/compact 2")
            output.wait("Compaction committed in maintenance turn", timeout=40, start=mark)
            events = committed_records(config)
            completed = [e for e in events if e["payload"]["type"] == "compact.completed"]
            if not completed:
                raise AssertionError("No durable compact.completed event")
            state_path = helpers.find_thread_event_log(config).with_name(f"{session_id}.compact-state.v1.json")
            state = json.loads(state_path.read_text())
            data = completed[-1]["payload"]["data"]
            if state["pointer"]["checkpointId"] != data["checkpointId"] or state["commit"]["digest"] != data["commitReceiptDigest"]:
                raise AssertionError("Compact pointer and durable receipt disagree")
            pointer = state["pointer"]
            print("COMPACT_RECEIPT_PERSISTED_OK", flush=True)
            # The pause and compact receipts are durable before hard process loss.
            helpers.stop_without_goal_shutdown(process, output)
            helpers.stop_process(process, master)
            process = master = None
            request_count = scenario.http_requests
            process, master = helpers.spawn_orion(repo, project, config, "tui")
            output = helpers.PtyOutput(master, "tui")
            output.wait("ORION CODE | 猎户座", timeout=30)
            send(output, f"/resume {session_id}")
            output.wait("Resumed session", timeout=25)
            restored = wait_goal(config, "paused", output)
            if (restored["goalId"], restored["objective"]) != (before["goalId"], before["objective"]):
                raise AssertionError("Resume replaced the Goal identity or objective")
            state_after = json.loads(state_path.read_text())
            if state_after["pointer"] != pointer:
                raise AssertionError("Resume replaced the committed compact pointer")
            time.sleep(0.4)
            output.drain()
            if scenario.http_requests != request_count:
                raise AssertionError("Restart/resume replayed Provider work before authorization")
            if (project / "lifecycle-fixture.txt").read_text().strip() != "repaired-marker":
                raise AssertionError("Readonly fixture unexpectedly changed")
            print("COMPACT_RESTART_NO_REPLAY_OK", flush=True)

            scenario.set_phase("finish_read")
            send(output, "/goal resume")
            output.wait("COMPACT_GOAL_READ_COMPLETE", timeout=30)
            final = wait_goal(config, "completed", output)
            if not scenario.real_read.is_set() or not scenario.real_test.is_set():
                raise AssertionError("Goal completed without real read_file and npm test results")
            if final.get("lastStopDecision", {}).get("reason", {}).get("code") != "verified_completion":
                raise AssertionError("Goal did not commit the production completion audit")
            if final["goalId"] != before["goalId"]:
                raise AssertionError("Completion belongs to another Goal")
            receipts = [
                json.loads(e["payload"]["data"]["receipt"])
                for e in committed_records(config)
                if e["payload"]["type"] == "turn.committed"
            ]
            completion = next(r for r in reversed(receipts)
                if json.loads(r.get("goalState") or "{}").get("status") == "completed")
            task = json.loads(completion["taskContext"])
            criteria = (task.get("contract") or {}).get("criteria") or []
            passed = [c for c in criteria if c.get("status") == "passed" and c.get("evidenceRefs")]
            if not passed:
                raise AssertionError("Completion had no passed criterion with evidence refs")
            trusted = [e for e in task.get("ledger", [])
                if (e.get("metadata") or {}).get("command") == "npm test"
                and (e.get("metadata") or {}).get("success") is True
                and (e.get("metadata") or {}).get("resultTrust") == "structured"]
            refs = {ref for c in passed for ref in c["evidenceRefs"]}
            if not any(e.get("id") in refs or f"ledger:{e.get('id')}" in refs for e in trusted):
                raise AssertionError("Passed criterion was not bound to real structured npm test evidence")
            completed_requests = scenario.http_requests
            time.sleep(0.4)
            output.drain()
            if scenario.http_requests != completed_requests:
                raise AssertionError("A completed Goal started another Provider request")
            print("GOAL_COMPLETION_AUDIT_OK", flush=True)
            helpers.exit_interactively(process, output)
            helpers.stop_process(process, master)
            process = master = None
            process, master = helpers.spawn_orion(repo, project, config, "tui")
            output = helpers.PtyOutput(master, "tui")
            output.wait("ORION CODE | 猎户座", timeout=30)
            mark = output.mark()
            send(output, f"/resume {session_id}")
            output.wait("✓ read_file", timeout=20, start=mark)
            output.wait("✓ exec_command", timeout=20, start=mark)
            output.wait("Resumed session", timeout=20, start=mark)
            if scenario.http_requests != completed_requests:
                raise AssertionError("Restoring tool rows restarted model work")
            print("RESTORED_TOOL_TRANSCRIPT_OK", flush=True)
            inspector_start = output.mark()
            os.write(output.fd, b"\x0f")
            inspector = output.wait("q exit", timeout=8, start=inspector_start)
            _, title, frame = inspector.partition("Orion Code Tool Inspector")
            if not title or not all(name in frame for name in ("read_file", "exec_command")):
                raise AssertionError(f"Inspector did not restore both tools:\n{inspector}")
            if "summary only" not in frame:
                raise AssertionError(f"Inspector did not label the restored summary:\n{frame}")
            os.write(output.fd, b"q")
            output.wait("MODE BUILD", timeout=8, start=inspector_start)
            print("RESTORED_TOOL_INSPECTOR_OK", flush=True)
            helpers.exit_interactively(process, output)
            helpers.stop_process(process, master)
            process = master = None
            print("COMPACT_RESUME_PTY_OK", flush=True)
    finally:
        if process is not None:
            helpers.stop_process(process, master)
        server.shutdown()
        server.server_close()
    return 0


if __name__ == "__main__":
    # Matrix timeouts ask for graceful cleanup of the PTY process group first.
    signal.signal(signal.SIGTERM, lambda *_: (_ for _ in ()).throw(SystemExit(124)))
    raise SystemExit(main())
