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

HISTORY_PROBE = "compact history seed"
QUEUED_INPUT = "Reply with the recovered marker."
QUEUED_REPLY = "RECOVERED_COMPACT_FOLLOWUP"
SUMMARY = "Compact checkpoint: read lifecycle-fixture.txt and run npm test; npm test must pass. Preserve the paused Goal. No file has been modified."


def handler_for(scenario):
    base = helpers.make_handler(scenario)

    class Handler(base):
        def do_POST(self):
            raw = self.rfile.read(int(self.headers.get("content-length", "0")))
            request = json.loads(raw or b"{}")
            with scenario.lock:
                scenario.http_requests += 1
            if scenario.get_phase() == "interrupt_compact":
                scenario.compact_requested.set()
                scenario.release_compact.wait(timeout=20)
                self.close_connection = True
                return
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
            latest_user = next((m for m in reversed(messages) if m.get("role") == "user"), {})
            content = latest_user.get("content") or ""
            phase = scenario.get_phase()
            # Later Goal continuations still carry the preceding user message.
            # Only respond to these probes in the phase that submitted them.
            if phase == "seed_history" and isinstance(content, str) and content.startswith(HISTORY_PROBE):
                self.finish_text(f"COMPACT_HISTORY_SEEDED_{content.rsplit(' ', 1)[-1]}")
                return
            if phase == "queued_recovery" and content == QUEUED_INPUT:
                with scenario.lock:
                    scenario.queued_requests += 1
                self.finish_text(QUEUED_REPLY)
                return
            if phase == "compact":
                self.finish_text(SUMMARY)
                return
            if phase == "finish_read":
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


def send(output, value, key=b"\r"):
    # The startup banner precedes raw mode/input ownership. A kernel echo or an
    # older intermediate frame is not an acknowledgement of an editable draft.
    deadline = time.monotonic() + 12
    while time.monotonic() < deadline:
        output.drain(0.01)
        flags = termios.tcgetattr(output.fd)[3]
        plain = output.plain()
        if not flags & (termios.ICANON | termios.ECHO) and any(mode in plain for mode in ("BUILD", "PLAN", "AUTO")) and "│ › " in plain:
            break
    else:
        raise AssertionError("TUI did not acquire editable raw composer ownership")
    mark = output.mark()
    os.write(output.fd, value.encode())
    deadline = time.monotonic() + 12
    while time.monotonic() < deadline:
        output.drain(0.01)
        if owned_draft_visible(output.plain(mark), value):
            os.write(output.fd, key)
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


def start_blocked_compact(config, scenario, output):
    scenario.compact_requested.clear()
    scenario.release_compact.clear()
    scenario.set_phase("interrupt_compact")
    send(output, "/compact 2")
    deadline = time.monotonic() + 20
    while not scenario.compact_requested.is_set():
        if time.monotonic() >= deadline:
            events = [e["payload"]["type"] for e in committed_records(config)[-12:]]
            raise AssertionError(f"Orion did not request compaction. Events: {events}\n{output.plain()[-1800:]}")
        output.drain()
    return next(
        e for e in reversed(committed_records(config)) if e["payload"]["type"] == "compact.started"
    )


def verify_interrupt_cancels_compact(config, scenario, output):
    started = start_blocked_compact(config, scenario, output)
    mark = output.mark()
    os.write(output.fd, b"\x1b")
    try:
        # The server is still holding the response. Waiting for its response,
        # retry window, or deadline would leave the composer stuck here.
        output.wait("Compact maintenance turn", timeout=5, start=mark)
        events = [
            e["payload"]["type"]
            for e in committed_records(config)
            if e.get("turnId") == started["turnId"]
        ]
        if not {"compact.failed", "turn.interrupted"}.issubset(events) or "compact.completed" in events:
            raise AssertionError(f"Interrupted compact did not preserve the last checkpoint: {events}")
        print("COMPACT_REQUEST_CANCELLED_OK", flush=True)
    finally:
        scenario.release_compact.set()


def verify_interrupted_compact(repo, project, config, scenario, process, output, session_id):
    started = start_blocked_compact(config, scenario, output)
    mark = output.mark()
    send(output, QUEUED_INPUT, key=b"\t")
    output.wait("QUEUE 1/16", start=mark)
    requests_before_restart = scenario.http_requests
    helpers.stop_without_goal_shutdown(process, output)
    scenario.release_compact.set()
    scenario.set_phase("queued_recovery")
    helpers.stop_process(process, output.fd)

    process, master = helpers.spawn_orion(repo, project, config, "tui")
    output = helpers.PtyOutput(master, "tui")
    try:
        output.wait("ORION CODE | 猎户座", timeout=30)
        send(output, f"/resume {session_id}")
        output.wait("Previous compaction was interrupted", timeout=20)
        output.wait("/queue resume", timeout=20)
        output.wait("Resumed session", timeout=20)
        events = committed_records(config)
        transaction_id = started["payload"]["data"]["transactionId"]
        failures = [
            e for e in events if e["payload"]["type"] == "compact.failed"
            and e["payload"]["data"]["transactionId"] == transaction_id
        ]
        if len(failures) != 1 or failures[0]["payload"]["data"]["failureCode"] != "orphaned_before_checkpoint_commit":
            raise AssertionError("Restart did not record one failure for the interrupted compact")
        if scenario.http_requests != requests_before_restart:
            raise AssertionError("Resume started provider work before the user chose to recover")

        mark = output.mark()
        send(output, "/queue resume")
        output.wait(QUEUED_REPLY, timeout=20, start=mark)
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            events = committed_records(config)
            admitted = [
                e for e in events if e["payload"]["type"] == "turn.started"
                and e["payload"]["data"]["input"] == QUEUED_INPUT
            ]
            if len(admitted) == 1 and any(
                e["payload"]["type"] == "turn.completed" and e["turnId"] == admitted[0]["turnId"]
                for e in events
            ):
                break
            output.drain(0.05)
        else:
            turns = [(e["payload"]["type"], e["payload"]["data"]) for e in events[-10:]
                     if e["payload"]["type"].startswith("turn.") and e["payload"]["type"] != "turn.committed"]
            raise AssertionError(
                f"Recovered input did not complete exactly one durable turn: {turns}\n{output.plain(mark)[-1400:]}"
            )
        if scenario.queued_requests != 1 or admitted[0]["seq"] <= failures[0]["seq"]:
            raise AssertionError("Recovered input ran more than once or before compact recovery")
        print("COMPACT_ORPHAN_QUEUE_RECOVERED_OK", flush=True)
        return process, master, output
    except BaseException:
        helpers.stop_process(process, master)
        raise


def main():
    repo = SCRIPT.parents[2]
    scenario = helpers.GoalScenario()
    scenario.http_requests = 0
    scenario.real_read = threading.Event()
    scenario.real_test = threading.Event()
    scenario.compact_requested = threading.Event()
    scenario.release_compact = threading.Event()
    scenario.queued_requests = 0
    scenario.set_phase("seed_history")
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
            # Create several independent durable turns so manual compact must
            # evict records and call the provider for a summary.
            for index in range(3):
                mark = output.mark()
                send(output, f"{HISTORY_PROBE} {index}")
                output.wait(f"COMPACT_HISTORY_SEEDED_{index}", start=mark)
            session_id = helpers.thread_id_from_log(config)
            process, master, output = verify_interrupted_compact(
                repo, project, config, scenario, process, output, session_id
            )
            verify_interrupt_cancels_compact(config, scenario, output)

            scenario.set_phase("hold")
            send(output, "/goal Read lifecycle-fixture.txt and run npm test to verify its marker. npm test must pass.")
            # The renderer can buffer an unfinished assistant draft. Synchronize
            # the pause with the provider's active stream, then check the durable Goal.
            deadline = time.monotonic() + 25
            while not scenario.hold_started.is_set() and time.monotonic() < deadline:
                output.drain(0.05)
            if not scenario.hold_started.is_set():
                raise AssertionError(f"Goal did not start its provider request:\n{output.plain()[-1800:]}")
            send(output, "/goal pause")
            output.wait("Goal paused.", timeout=20)
            before = wait_goal(config, "paused", output)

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
            output.wait("BUILD", timeout=8, start=inspector_start)
            print("RESTORED_TOOL_INSPECTOR_OK", flush=True)
            helpers.exit_interactively(process, output)
            helpers.stop_process(process, master)
            process = master = None
            print("COMPACT_RESUME_PTY_OK", flush=True)
    finally:
        scenario.release_compact.set()
        if process is not None:
            helpers.stop_process(process, master)
        server.shutdown()
        server.server_close()
    return 0


if __name__ == "__main__":
    # Matrix timeouts ask for graceful cleanup of the PTY process group first.
    signal.signal(signal.SIGTERM, lambda *_: (_ for _ in ()).throw(SystemExit(124)))
    raise SystemExit(main())
