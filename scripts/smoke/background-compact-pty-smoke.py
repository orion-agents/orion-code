#!/usr/bin/env python3
"""Exercise speculative auto-compaction through the installed Orion TUI."""

from __future__ import annotations

import importlib.util
import json
import math
import os
import re
import runpy
import signal
import tempfile
import threading
import time
from pathlib import Path

from pty_test_config import write_mock_orion_config

SCRIPT = Path(__file__).resolve()
helper_spec = importlib.util.spec_from_file_location(
    "orion_background_pty_helpers", SCRIPT.with_name("goal-lifecycle-pty-smoke.py")
)
assert helper_spec and helper_spec.loader
pty = importlib.util.module_from_spec(helper_spec)
helper_spec.loader.exec_module(pty)

MODEL = "mock-background-compact"
CONTEXT_WINDOW = 32_000
OUTPUT_LIMIT = 9_500
SAFE_BUDGET = CONTEXT_WINDOW - OUTPUT_LIMIT - 1_024
SEED_TURNS = 8
CONTINUE = "Continue the conversation."
SUMMARY = "BACKGROUND_SUMMARY_FIXTURE: earlier notes were recorded; preserve the latest tool result."
TOOL_RESULT = "READ_DURING_BACKGROUND_MARKER"
FINAL_TAIL = "FOREGROUND_TAIL_RETAINED"
SCREEN_SIZE = (24, 112)


def approximate_history_tokens(messages):
    """Place fixture replies near the intended thresholds using ASCII padding."""
    total = 0
    for message in messages:
        content = message_text(message)
        if content.startswith("[Orion Code Context Harness v2]"):
            continue
        total += 4
        for piece in re.findall(r"[!-~]+|[^\x00-\x7f]|[ \t\r]+|\n", content):
            if piece == "\n":
                total += 1
            elif piece[0].isspace():
                total += len(piece) / 2
            elif piece[0].isascii():
                total += math.ceil(len(piece) / 4)
            else:
                total += 1.5
        total += 8 + len(message.get("tool_call_id") or "") // 4 if message.get("tool_call_id") else 0
        for tool_call in message.get("tool_calls") or []:
            total += 4 + math.ceil(len(json.dumps(tool_call, separators=(",", ":"))) / 4)
    return math.ceil(total)


def message_text(message):
    content = message.get("content")
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "".join(block.get("text") or "" for block in content if block.get("type") == "text")
    return ""


def padded_reply(marker, tokens):
    assert 0 <= tokens < OUTPUT_LIMIT, (marker, tokens)
    return marker + " " + "x" * (tokens * 4) + " " + marker


class Scenario(pty.GoalScenario):
    def __init__(self, hold_summary):
        super().__init__()
        self.set_phase("seed")
        self.summary_seen = threading.Event()
        self.release_summary = threading.Event()
        self.summary_sent = threading.Event()
        self.tool_read_back = threading.Event()
        self.finish_foreground = threading.Event()
        self.probe_after_restart = threading.Event()
        self.summary_requests = 0
        self.foreground_requests = 0
        self.total_requests = 0
        self.foreground_started_at = 0.0
        self.overlap_ms = 0
        self.hold_summary = hold_summary
        self.expected_summary = SUMMARY
        self.failure = None


def handler_for(scenario):
    class Handler(pty.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *_args):
            pass

        def chunk(self, delta, finish_reason=None):
            payload = {
                "id": "background-fixture-foreground",
                "object": "chat.completion.chunk",
                "model": MODEL,
                "created": int(time.time()),
                "choices": [{"index": 0, "delta": delta, "finish_reason": finish_reason}],
            }
            self.wfile.write(f"data: {json.dumps(payload)}\n\n".encode("utf-8"))
            self.wfile.flush()

        def do_POST(self):
            if self.path != "/v1/chat/completions":
                self.send_error(404)
                return
            try:
                request = json.loads(self.rfile.read(int(self.headers.get("content-length", "0"))))
                with scenario.lock:
                    scenario.total_requests += 1
                if not request.get("stream"):
                    self.summary(request["messages"])
                    return
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Connection", "close")
                self.end_headers()
                self.stream_response(request["messages"])
            except (BrokenPipeError, ConnectionResetError):
                return
            except Exception as error:
                scenario.failure = error
                self.close_connection = True

        def summary(self, messages):
            with scenario.lock:
                scenario.summary_requests += 1
            assert "SEED_ANSWER_00" in json.dumps(messages), "Summary missed the oldest large reply"
            assert "TRIGGER_ANSWER" not in json.dumps(messages), "Summary included the recent suffix"
            scenario.summary_seen.set()
            assert scenario.release_summary.wait(15), "Harness did not release the summary fixture"
            body = json.dumps({
                "id": "background-fixture-summary",
                "object": "chat.completion",
                "model": MODEL,
                "created": int(time.time()),
                "choices": [{
                    "index": 0, "message": {"role": "assistant", "content": SUMMARY},
                    "finish_reason": "stop",
                }],
                "usage": {"prompt_tokens": 420, "completion_tokens": 25, "total_tokens": 445},
            }).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(body)
            self.wfile.flush()
            scenario.summary_sent.set()

        def finish_text(self, text):
            self.chunk({"content": text})
            self.chunk({}, "stop")
            self.wfile.write(b"data: [DONE]\n\n")
            self.wfile.flush()

        def stream_response(self, messages):
            phase = scenario.get_phase()
            current = approximate_history_tokens(messages)
            if phase == "seed":
                prompt = next(message_text(message) for message in reversed(messages) if message["role"] == "user")
                number = int(prompt.rsplit(" ", 1)[-1])
                tokens = int(SAFE_BUDGET * 0.435) if number == 0 else 80
                assert current + tokens < SAFE_BUDGET * 0.68, (number, current, tokens)
                self.finish_text(padded_reply(f"SEED_ANSWER_{number:02}", tokens))
                return
            if phase == "trigger":
                assert current < SAFE_BUDGET * 0.68, current
                self.finish_text(padded_reply("TRIGGER_ANSWER", int(SAFE_BUDGET * 0.72) - current))
                return
            if phase == "foreground":
                with scenario.lock:
                    scenario.foreground_requests += 1
                    count = scenario.foreground_requests
                assert scenario.summary_seen.is_set() and not scenario.summary_sent.is_set()
                if count == 1:
                    scenario.foreground_started_at = time.monotonic()
                    self.chunk({"tool_calls": [{
                        "index": 0, "id": "background-read", "type": "function",
                        "function": {"name": "read_file", "arguments": '{"path":"compact-fixture.txt"}'},
                    }]})
                    self.chunk({}, "tool_calls")
                    self.wfile.write(b"data: [DONE]\n\n")
                    self.wfile.flush()
                    return
                assert count == 2, f"Unexpected repeat foreground request {count}"
                assert TOOL_RESULT in message_text(messages[-1]), "Real read_file did not return the marker"
                scenario.overlap_ms = round((time.monotonic() - scenario.foreground_started_at) * 1_000)
                scenario.tool_read_back.set()
                assert scenario.finish_foreground.wait(12), "Harness did not release the foreground response"
                self.finish_text(padded_reply(FINAL_TAIL, int(SAFE_BUDGET * 0.97) - current))
                return
            assert phase == "probe", phase
            visible = "\n".join(message_text(message) for message in messages)
            assert (
                scenario.expected_summary in visible and FINAL_TAIL in visible and TOOL_RESULT in visible
            ), "Restart lost compact summary, foreground tool, or answer"
            assert not any(
                message["role"] == "assistant" and message_text(message).startswith("SEED_ANSWER_00 ")
                for message in messages
            ), "Restart sent the evicted assistant reply"
            scenario.probe_after_restart.set()
            self.finish_text("POST_RESTART_PROVIDER_CONTEXT_OK")

    return Handler


def stored_events(config):
    try:
        log = pty.find_thread_event_log(config)
    except AssertionError:
        return []
    result = []
    for line in log.read_text(encoding="utf-8").splitlines():
        try:
            result.append(json.loads(line)["event"])
        except json.JSONDecodeError:
            continue  # Another process is appending a record.
    return result


def wait_until(output, condition, scenario, description, timeout=8):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        output.drain(0.02)
        if scenario.failure:
            raise AssertionError(description) from scenario.failure
        value = condition()
        if value:
            return value
    raise AssertionError(f"{description}. TUI:\n{output.plain()[-2600:]}")


def wait_turn(output, config, scenario, input_text):
    def committed():
        facts = stored_events(config)
        started = [event for event in facts if event["payload"]["type"] == "turn.started"
                   and event["payload"]["data"].get("input") == input_text]
        return bool(started) and any(
            event.get("turnId") == started[-1]["turnId"] and event["payload"]["type"] == "turn.completed"
            for event in facts
        )

    wait_until(output, committed, scenario, f"Turn did not complete for {input_text!r}")


def context_percentages(text):
    return [int(percent) for percent in re.findall(r"CTX=(\d+)%", text)]


def save_screen(output, directory, screen_helpers, filename):
    if not directory:
        return
    output.drain(0)
    screen = screen_helpers["TerminalModel"](*SCREEN_SIZE)
    for chunk in output.chunks:
        screen.feed(chunk)
    directory.mkdir(parents=True, exist_ok=True)
    (directory / filename).write_text("\n".join(screen.lines()) + "\n", encoding="utf-8")


def main():
    repo = SCRIPT.parents[2]
    scenario = Scenario(os.environ.get("ORION_BACKGROUND_COMPACT_HOLD_SUMMARY") == "1")
    server = pty.ThreadingHTTPServer(("127.0.0.1", 0), handler_for(scenario))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    host, port = server.server_address
    process = master = None
    evidence = os.environ.get("ORION_BACKGROUND_COMPACT_EVIDENCE_DIR")
    evidence_dir = Path(evidence) if evidence else None
    screen_helpers = runpy.run_path(str(SCRIPT.with_name("tui-ui-pty-smoke.py")))
    temporary = tempfile.TemporaryDirectory(prefix="orion-background-compact-")
    try:
        root = Path(temporary.name)
        project, config = root / "project", root / "config"
        project.mkdir()
        (project / "compact-fixture.txt").write_text(TOOL_RESULT + "\n", encoding="utf-8")
        write_mock_orion_config(config, base_url=f"http://{host}:{port}/v1", model=MODEL)
        config_path = config / "orion.yaml"
        settings = json.loads(config_path.read_text())
        settings["models"][0].update(contextWindow=CONTEXT_WINDOW, maxOutputTokens=OUTPUT_LIMIT)
        config_path.write_text(json.dumps(settings), encoding="utf-8")
        process, master = pty.spawn_orion(repo, project, config, "tui")
        screen_helpers["set_window_size"](master, *SCREEN_SIZE)
        output = pty.PtyOutput(master, "tui")
        output.wait("ORION CODE | 猎户座", timeout=25)
        for number in range(SEED_TURNS):
            message = f"Record fixture history note {number:02}"
            pty.send(output, message)
            wait_turn(output, config, scenario, message)
        assert scenario.summary_requests == 0, "Background started before the triggering answer"

        scenario.set_phase("trigger")
        trigger = output.mark()
        pty.send(output, CONTINUE)
        wait_until(output, scenario.summary_seen.is_set, scenario, "No speculative provider request after the answer")
        wait_turn(output, config, scenario, CONTINUE)
        progress = output.wait("COMPACTING HISTORY 0/1", timeout=4, start=trigger)
        percentages = context_percentages(progress)
        assert any(68 <= percent < 95 for percent in percentages), percentages
        assert not any(event["payload"]["type"].startswith("compact.") for event in stored_events(config))
        save_screen(output, evidence_dir, screen_helpers, "342-preparing.txt")

        scenario.set_phase("foreground")
        foreground_mark = output.mark()
        pty.send(output, CONTINUE)
        wait_until(output, scenario.tool_read_back.is_set, scenario, "Foreground did not complete read_file during speculation", timeout=4)
        if not scenario.hold_summary:
            scenario.release_summary.set()
            output.wait("COMPACT READY", timeout=5)
        scenario.finish_foreground.set()
        try:
            committed = wait_until(
                output,
                lambda: next((event for event in stored_events(config)
                              if event["payload"]["type"] == "compact.completed"), None),
                scenario,
                "No automatic compact checkpoint committed at the hard threshold",
            )
        except AssertionError as error:
            facts = [event["payload"] for event in stored_events(config)
                     if event["payload"]["type"].startswith(("compact.", "turn."))]
            recent = [
                (fact["type"], {key: value for key, value in fact["data"].items() if key != "receipt"})
                for fact in facts[-8:]
            ]
            raise AssertionError(f"Recent durable turn/compact events: {recent}") from error
        thread_log = pty.find_thread_event_log(config)
        thread_id = committed["threadId"]
        state_path = thread_log.with_name(f"{thread_id}.compact-state.v1.json")
        state = json.loads(state_path.read_text())
        pointer = state["pointer"]
        checkpoint_id = committed["payload"]["data"]["checkpointId"]
        assert pointer["checkpointId"] == checkpoint_id
        checkpoint_path = thread_log.with_name(f"{thread_id}.compact-checkpoints.v1") / f"{checkpoint_id}.json"
        details = json.loads(checkpoint_path.read_text())["checkpoint"]
        assert details["source"] == "automatic"
        diagnostics = [item["code"] for item in details["payload"]["diagnostics"]]
        if scenario.hold_summary:
            assert "deterministic_projection" in diagnostics and not scenario.summary_sent.is_set(), diagnostics
        else:
            assert "background_summary_reused" in diagnostics, diagnostics
        assert scenario.summary_requests == 1 and scenario.foreground_requests == 2, (
            scenario.summary_requests, scenario.foreground_requests, diagnostics
        )
        scenario.expected_summary = details["payload"]["summary"]["text"]
        assert scenario.expected_summary
        visible = "\n".join(message_text(message) for message in state["history"])
        assert scenario.expected_summary in visible and TOOL_RESULT in visible and FINAL_TAIL in visible
        assert "SEED_ANSWER_00" not in visible
        transaction_start = next(
            event for event in stored_events(config)
            if event["payload"]["type"] == "compact.started"
            and event["turnId"] == committed["turnId"]
        )
        compact_ms = committed["timestamp"] - transaction_start["timestamp"]
        assert 0 <= compact_ms < 3_000, compact_ms

        def visible_compacted_context():
            observed = context_percentages(output.plain(foreground_mark))
            return observed[-1] if observed and observed[-1] <= 65 else None

        compacted_percent = wait_until(
            output, visible_compacted_context, scenario, "TUI did not show released context after adoption"
        )
        result = "FOREGROUND_FALLBACK" if scenario.hold_summary else "ADOPTED"
        proof = "342-fallback.txt" if scenario.hold_summary else "342-adopted.txt"
        save_screen(output, evidence_dir, screen_helpers, proof)
        print(
            f"BACKGROUND_COMPACT_{result}_OK summary_requests=1 foreground_requests=2 "
            f"overlap_ms={scenario.overlap_ms} transaction_ms={compact_ms} ctx_after={compacted_percent}",
            flush=True,
        )

        pty.stop_without_goal_shutdown(process, output)
        pty.stop_process(process, master)
        process = master = None
        scenario.release_summary.set()
        before = scenario.total_requests
        scenario.set_phase("probe")
        process, master = pty.spawn_orion(repo, project, config, "tui")
        screen_helpers["set_window_size"](master, *SCREEN_SIZE)
        output = pty.PtyOutput(master, "tui")
        output.wait("ORION CODE | 猎户座", timeout=20)
        pty.send(output, f"/resume {thread_id}")
        output.wait("Resumed session", timeout=15)
        assert scenario.total_requests == before
        assert json.loads(state_path.read_text())["pointer"] == pointer
        pty.send(output, "Continue after restart.")
        wait_until(output, scenario.probe_after_restart.is_set, scenario, "Provider did not consume the restored checkpoint")
        output.wait("POST_RESTART_PROVIDER_CONTEXT_OK")
        print("BACKGROUND_COMPACT_RESTART_OK", flush=True)
    finally:
        scenario.release_summary.set()
        scenario.finish_foreground.set()
        if process is not None:
            pty.stop_process(process, master)
        server.shutdown()
        server.server_close()
        temporary.cleanup()
    return 0


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, lambda *_: (_ for _ in ()).throw(SystemExit(124)))
    raise SystemExit(main())
