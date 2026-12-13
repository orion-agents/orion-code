#!/usr/bin/env python3
"""Crash Orion's real TUI after durable shell receipts and resume the same session."""

from __future__ import annotations

import argparse
import fcntl
import json
import os
import pty
import re
import runpy
import signal
import struct
import subprocess
import tempfile
import termios
import threading
import time
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from pty_runner_identity import find_package_root, resolve_orion_command, sha256_file
from pty_test_config import write_mock_orion_config

SCRIPT = Path(__file__).resolve()
HELPERS = runpy.run_path(str(SCRIPT.with_name("goal-lifecycle-pty-smoke.py")))
MODEL = "mock-tui-runtime-recovery"
SEED = "RECOVERY_PREVIOUS_TURN"
SEED_REPLY = "RECOVERY_PREVIOUS_REPLY"
ORIGINAL = (
    "Repair the calculation and its consumer, then run npm test. "
    "Retain this requirement RECOVERY_ORIGINAL_MARKER."
)
STEER = "Keep the repair limited to the two calculation files RECOVERY_STEER_MARKER."
CONTINUE = "Continue the same task."
FINAL = "RECOVERY_FINISHED_FROM_ORIGINAL_SESSION"
WRITE_ID = "recovery-fixture-write"
BEFORE_TEST_ID = "recovery-fixture-test-before-crash"
AFTER_TEST_ID = "recovery-fixture-test-after-restart"
REPAIR_COMMAND = "node repair.cjs"
TEST_COMMAND = "npm test"
CASES = ("write-before-test", "test-before-final")


def check(condition: object, message: str) -> None:
    if not condition:
        raise AssertionError(message)


def message_text(message: dict) -> str:
    body = message.get("content")
    if isinstance(body, str):
        return body
    return "\n".join(
        item["text"] for item in body or []
        if isinstance(item, dict) and isinstance(item.get("text"), str)
    )


def model_text(messages: list[dict]) -> str:
    return "\n".join(message_text(message) for message in messages)


def latest_user(messages: list[dict]) -> str:
    return next(message_text(message) for message in reversed(messages) if message.get("role") == "user")


def first_request_facts(messages: list[dict]) -> dict:
    text = model_text(messages)
    recovery_heading = "[Interrupted turn recovery]"
    system = model_text([message for message in messages if message["role"] == "system"])
    block = re.split(r"\n\[[^\n]+\]\n", system.partition(recovery_heading)[2], maxsplit=1)[0]
    return {
        "originalInput": ORIGINAL in text or "RECOVERY_ORIGINAL_MARKER" in text,
        "steeredInput": STEER in text or "RECOVERY_STEER_MARKER" in text,
        "lastUser": latest_user(messages),
        "recoverySection": bool(block),
        "originalInputInRecoverySection": any(
            line.startswith("Original user instruction:") and "RECOVERY_ORIGINAL_MARKER" in line
            for line in block.splitlines()
        ),
        "steeredInputInRecoverySection": any(
            line.startswith("Last user correction:") and "RECOVERY_STEER_MARKER" in line
            for line in block.splitlines()
        ),
        "completedRecoveryOperation": bool(re.search(r"(?:Workspace write|Tool outcome): completed", block)),
        "passedRecoveryVerification": any(
            "Verification: passed" in line and "npm test" in line for line in block.splitlines()
        ),
        "noRecoveryVerification": "No persisted verification result for this interrupted turn." in block,
        "toolCallProtocolPresent": any(
            message.get("tool_call_id") in (WRITE_ID, BEFORE_TEST_ID)
            or any(
                item.get("id") in (WRITE_ID, BEFORE_TEST_ID)
                for item in message.get("tool_calls") or []
            )
            for message in messages
        ),
        "verificationStatePresent": "Verification state:" in text,
        "passedNpmTest": "Verification state:" in text and "Passed:" in text and "npm test" in text,
    }


class Fixture:
    def __init__(self, case: str) -> None:
        self.case = case
        self.original_started = threading.Event()
        self.release_original = threading.Event()
        self.fault_ready = threading.Event()
        self.release_fault = threading.Event()
        self.requests: list[dict] = []
        self.failure: Exception | None = None
        self.lock = threading.Lock()

    def snapshot(self) -> list[dict]:
        with self.lock:
            return list(self.requests)

    def handler(self) -> type[BaseHTTPRequestHandler]:
        fixture = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_args: object) -> None:
                pass

            def do_POST(self) -> None:
                if self.path != "/v1/chat/completions":
                    self.send_error(404)
                    return
                try:
                    request = json.loads(self.rfile.read(int(self.headers["content-length"])))
                    check(request.get("stream"), "The fixture expected a streamed request")
                    messages = request["messages"]
                    with fixture.lock:
                        fixture.requests.append({"latestUser": latest_user(messages), "messages": messages})
                    self.send_response(200)
                    self.send_header("Content-Type", "text/event-stream")
                    self.send_header("Connection", "close")
                    self.end_headers()
                    self.respond(messages)
                except (BrokenPipeError, ConnectionResetError):
                    return
                except Exception as error:
                    fixture.failure = error
                    self.close_connection = True

            def chunk(self, delta: dict, reason: str | None = None) -> None:
                payload = {
                    "id": "runtime-recovery-tui-pty",
                    "object": "chat.completion.chunk",
                    "model": MODEL,
                    "created": int(time.time()),
                    "choices": [{"index": 0, "delta": delta, "finish_reason": reason}],
                }
                self.wfile.write(f"data: {json.dumps(payload)}\n\n".encode())
                self.wfile.flush()

            def finish_stream(self, reason: str = "stop") -> None:
                self.chunk({}, reason)
                self.wfile.write(b"data: [DONE]\n\n")
                self.wfile.flush()

            def reply(self, text: str) -> None:
                self.chunk({"content": text})
                self.finish_stream()

            def send_command(self, call_id: str, command: str) -> None:
                self.chunk({"tool_calls": [{
                    "index": 0,
                    "id": call_id,
                    "type": "function",
                    "function": {
                        "name": "exec_command",
                        "arguments": json.dumps({"command": command, "timeout": 10_000}),
                    },
                }]})
                self.finish_stream("tool_calls")

            def hold_after_receipt(self) -> None:
                self.chunk({"content": "RECOVERY_AT_FAULT_BOUNDARY"})
                fixture.fault_ready.set()
                check(fixture.release_fault.wait(40), "PTY did not reach the planned process fault")

            def respond(self, messages: list[dict]) -> None:
                prompt = latest_user(messages)
                tool_results = {
                    message.get("tool_call_id"): message.get("content", "")
                    for message in messages if message["role"] == "tool"
                }
                if prompt == SEED:
                    self.reply(SEED_REPLY)
                    return
                if prompt == CONTINUE:
                    if fixture.case == "write-before-test" and AFTER_TEST_ID not in tool_results:
                        self.send_command(AFTER_TEST_ID, TEST_COMMAND)
                        return
                    self.reply(FINAL)
                    return
                if prompt == ORIGINAL and not fixture.original_started.is_set():
                    self.chunk({"content": "RECOVERY_BEFORE_STEERING"})
                    fixture.original_started.set()
                    check(fixture.release_original.wait(30), "PTY never steered the original sample")
                    self.send_command("stale-proposal", "touch should-not-exist.txt")
                    return
                check("RECOVERY_STEER_MARKER" in model_text(messages), f"Steering lost: {prompt!r}")
                if WRITE_ID not in tool_results:
                    self.send_command(WRITE_ID, REPAIR_COMMAND)
                    return
                check("RECOVERY_WRITE_OK" in tool_results[WRITE_ID], "Real repair command failed")
                if fixture.case == "test-before-final" and BEFORE_TEST_ID not in tool_results:
                    self.send_command(BEFORE_TEST_ID, TEST_COMMAND)
                    return
                if fixture.case == "test-before-final":
                    check("RECOVERY_TEST_OK" in tool_results[BEFORE_TEST_ID], "Real npm test failed")
                self.hold_after_receipt()

        return Handler


@contextmanager
def scenario_fixture(case: str):
    fixture = Fixture(case)
    server = ThreadingHTTPServer(("127.0.0.1", 0), fixture.handler())
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield fixture, f"http://127.0.0.1:{server.server_port}/v1"
    finally:
        fixture.release_original.set()
        fixture.release_fault.set()
        server.shutdown()
        server.server_close()
        thread.join()


@contextmanager
def launch(command: list[str], project: Path, config: Path, log_path: Path):
    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 150, 0, 0))
    home = config.parent / "home"
    home.mkdir(exist_ok=True)
    env = {
        **os.environ,
        "HOME": str(home),
        "ORION_CODE_CONFIG_DIR": str(config),
        "ORION_CODE_DISABLE_ENV_FILES": "1",
        "ORION_CODE_API_KEY": "sk-local-tui-recovery-fixture",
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
        yield process, output
    finally:
        output.drain(0)
        log_path.write_text(output.plain(), encoding="utf-8")
        HELPERS["stop_process"](process, master)


def wait_until(output, get_value, failure: str, fixture: Fixture, timeout: float = 18):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        output.drain(0.05)
        if fixture.failure:
            raise AssertionError(failure) from fixture.failure
        value = get_value()
        if value:
            return value
    raise AssertionError(f"{failure}. TUI tail:\n{output.plain()[-2000:]}")


def event_log(config: Path) -> Path:
    return HELPERS["find_thread_event_log"](config)


def events(config: Path) -> list[dict]:
    logs = list(config.glob("projects/*/threads-v2/*.events.v1.jsonl"))
    if not logs:
        return []
    check(len(logs) == 1, f"Expected one Thread event file, found {logs}")
    return [
        json.loads(line)["event"]
        for line in logs[0].read_text().splitlines(keepends=True) if line.endswith("\n")
    ]


def matching_turn(rows: list[dict], prompt: str) -> str | None:
    turns = [
        event["turnId"] for event in rows
        if event["payload"]["type"] == "turn.started" and event["payload"]["data"]["input"] == prompt
    ]
    check(len(turns) <= 1, f"Duplicated turn for {prompt!r}: {turns}")
    return next(iter(turns), None)


def select_events(rows: list[dict], turn_id: str, event_type: str) -> list[dict]:
    return [
        event for event in rows
        if event.get("turnId") == turn_id and event["payload"]["type"] == event_type
    ]


def session_and_thread(config: Path) -> tuple[str, str]:
    index, = config.glob("projects/*/threads-v2/index.v1.json")
    session, = json.loads(index.read_text())["sessions"].items()
    return session[0], session[1]["threadId"]


def seed_project(project: Path) -> dict[str, str]:
    files = {
        "calculate.cjs": "module.exports = (left, right) => left - right;\n",
        "consumer.cjs": "module.exports = require('./calculate.cjs');\n",
        "check.cjs": """const fs = require('node:fs');
fs.appendFileSync('.git/recovery-test-count', 'tested\\n');
require('node:assert/strict').equal(require('./consumer.cjs')(2, 3), 5);
console.log('RECOVERY_TEST_OK');
""",
        "repair.cjs": """const fs = require('node:fs');
fs.appendFileSync('.git/recovery-repair-count', 'repaired\\n');
fs.writeFileSync('calculate.cjs', 'module.exports = (left, right) => left + right;\\n');
fs.writeFileSync('consumer.cjs', 'const calculate = require("./calculate.cjs");\\nmodule.exports = calculate;\\n');
console.log('RECOVERY_WRITE_OK');
""",
        "package.json": '{"private":true,"scripts":{"test":"node check.cjs"}}\n',
    }
    project.mkdir()
    for name, content in files.items():
        (project / name).write_text(content)
    for args in (
        ["init", "-q"], ["add", "--all"],
        ["-c", "user.email=fixture@example.invalid", "-c", "user.name=Fixture",
         "-c", "commit.gpgSign=false", "commit", "-qm", "seed recovery fixture"],
    ):
        subprocess.run(["git", *args], cwd=project, check=True)
    return {name: sha256_file(project / name) for name in files}


def count_effect(project: Path, name: str, expected_line: str) -> int:
    path = project / ".git" / f"recovery-{name}-count"
    if not path.exists():
        return 0
    lines = path.read_text().splitlines()
    check(all(line == expected_line for line in lines), f"Unexpected fixture counter {path.name}")
    return len(lines)


def effects(project: Path) -> dict[str, int]:
    return {
        "repairs": count_effect(project, "repair", "repaired"),
        "tests": count_effect(project, "test", "tested"),
    }


def run_case(command, case: str, baseline: bool, evidence: Path) -> dict:
    begin = time.monotonic()
    evidence.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=f"orion-tui-recovery-{case}-") as root_value:
        root = Path(root_value)
        project, config = root / "project", root / "config"
        original_tree = seed_project(project)
        with scenario_fixture(case) as (fixture, url):
            write_mock_orion_config(config, base_url=url, model=MODEL)
            expected_before = {"repairs": 1, "tests": int(case == "test-before-final")}
            try:
                with launch(command, project, config, evidence / "before-crash.pty.txt") as (proc, output):
                    HELPERS["send"](output, SEED)
                    output.wait(SEED_REPLY)
                    HELPERS["send"](output, ORIGINAL)
                    wait_until(output, fixture.original_started.is_set, "Original request did not start", fixture)
                    mark = output.mark()
                    HELPERS["send"](output, STEER)
                    output.wait("Updated the active turn instruction.", start=mark)
                    fixture.release_original.set()
                    wait_until(output, fixture.fault_ready.is_set, "The fault boundary was not reached", fixture, 25)
                    current = events(config)
                    orion_session, thread_id = session_and_thread(config)
                    turn_id = matching_turn(current, ORIGINAL)
                    check(turn_id, "Original task had no durable turn before the fault")
                    check(len(select_events(current, turn_id, "turn.steered")) == 1, "The correction was not committed exactly once")
                    check(len(select_events(current, turn_id, "tool.receipt")) == sum(expected_before.values()), "Unexpected durable tool count")
                    check(not select_events(current, turn_id, "turn.committed"), "The fault hit after final completion")
                    check(effects(project) == expected_before, "Wrong external counts at fault")
                    check(not (project / "should-not-exist.txt").exists(), "An obsolete tool proposal ran")
                    (evidence / "pre-crash.events.jsonl").write_bytes(event_log(config).read_bytes())
                    os.killpg(proc.pid, signal.SIGKILL)
                    check(proc.wait(timeout=8) == -signal.SIGKILL, "The intended process fault did not fire")
                    fixture.release_fault.set()

                before = len(fixture.snapshot())
                with launch(command, project, config, evidence / "after-restart.pty.txt") as (proc, output):
                    mark = output.mark()
                    HELPERS["send"](output, f"/resume {orion_session}")
                    output.wait(f"Resumed session {orion_session[:8]}", start=mark)
                    restored = events(config)
                    check(session_and_thread(config) == (orion_session, thread_id), "Recovered a different Session or Thread")
                    check(len(fixture.snapshot()) == before, "Session load called the provider")
                    check(effects(project) == expected_before, "Session load replayed a tool")
                    check(len(select_events(restored, turn_id, "turn.interrupted")) == 1, "Missing or duplicated recovery terminal")
                    commits = select_events(restored, turn_id, "turn.committed")
                    check(len(commits) == 1, "Expected one durable recovery commit")
                    (evidence / "after-load.events.jsonl").write_bytes(event_log(config).read_bytes())
                    mark = output.mark()
                    HELPERS["send"](output, CONTINUE)
                    output.wait(FINAL, start=mark, timeout=25)
                    check(fixture.failure is None, f"Fixture provider failed: {fixture.failure}")
                    continued = wait_until(
                        output,
                        lambda: matching_turn(events(config), CONTINUE),
                        "Continue did not persist a turn",
                        fixture,
                    )
                    wait_until(
                        output,
                        lambda: select_events(events(config), continued, "turn.completed"),
                        "Continue did not finish",
                        fixture,
                    )
                    after = fixture.snapshot()[before:]
                    expected = 2 if case == "write-before-test" else 1
                    check(len(after) == expected, f"Unexpected resumed provider request count: {len(after)}")
                    facts = first_request_facts(after[0]["messages"])
                    check(facts["lastUser"] == CONTINUE, "The first resumed request was not the user's continue")
                    check(not facts["toolCallProtocolPresent"], "Recovery replayed historical provider tool protocol")
                    check(facts["passedNpmTest"] == (case == "test-before-final"), f"First request verification state was inaccurate: {facts}")
                    check(effects(project) == {"repairs": 1, "tests": 1}, "Continue repeated the repair or a completed test")
                    HELPERS["send"](output, "/quit")
                    wait_until(output, lambda: proc.poll() is not None, "Resumed TUI did not exit", fixture)
                    check(proc.returncode == 0, "Resumed TUI did not exit normally")
                    if baseline:
                        check(not facts["recoverySection"], "Baseline already has the new recovery section")
                    else:
                        check(facts["recoverySection"], f"No interrupted-turn section in resumed request: {facts}")
                        check(
                            facts["originalInputInRecoverySection"] and facts["steeredInputInRecoverySection"],
                            f"Missing original or corrected instruction in the recovery section: {facts}",
                        )
                        check(facts["completedRecoveryOperation"], f"Missing known tool outcome: {facts}")
                        if case == "test-before-final":
                            check(facts["passedRecoveryVerification"], f"Test result was not passed: {facts}")
                        else:
                            check(facts["noRecoveryVerification"], f"Expected no durable test result: {facts}")

            finally:
                (evidence / "provider-fixture.json").write_text(
                    json.dumps(fixture.snapshot(), indent=2) + "\n", encoding="utf-8",
                )
                if list(config.glob("projects/*/threads-v2/*.events.v1.jsonl")):
                    (evidence / "final.events.jsonl").write_bytes(event_log(config).read_bytes())

            changed = subprocess.check_output(["git", "diff", "--name-only"], cwd=project, text=True).splitlines()
            check(changed == ["calculate.cjs", "consumer.cjs"], f"Unexpected repository delta: {changed}")
            model_effects = effects(project)
            host_check = subprocess.run(
                ["npm", "test"], cwd=project, check=True, text=True, capture_output=True,
            )
            check("RECOVERY_TEST_OK" in host_check.stdout, "Host verification did not finish")
            check(effects(project) == {"repairs": 1, "tests": 2}, "Host test was not counted separately")
            return {
                "case": case,
                "sessionId": orion_session,
                "threadId": thread_id,
                "recoveredTurnId": turn_id,
                "resumedTurnId": continued,
                "toolEffectsBeforeRestart": expected_before,
                "runtimeToolEffects": model_effects,
                "hostChecks": 1,
                "loadProviderRequests": 0,
                "resumedProviderRequests": len(after),
                "changedFiles": changed,
                "finalFileSha256": {name: sha256_file(project / name) for name in changed},
                "firstResumedRequest": facts,
                "fixtureSource": original_tree,
                "elapsedSeconds": round(time.monotonic() - begin, 3),
            }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--baseline", action="store_true", help="Record baseline instruction gaps")
    parser.add_argument("--case", choices=CASES)
    parser.add_argument("--evidence", type=Path, required=True)
    args = parser.parse_args()
    repo = SCRIPT.parents[2]
    command = resolve_orion_command(repo, [str(repo / "bin" / "orion")])
    cases = (args.case,) if args.case else CASES
    package_root = find_package_root(Path(command[0])) if os.environ.get("ORION_BIN") else repo
    evidence = {
        "baseline": args.baseline,
        "scriptSha256": sha256_file(SCRIPT),
        "implementation": {
            name: sha256_file(package_root / name)
            for name in (
                "dist/runtime/orion-runtime-v1.js",
                "dist/runtime/product-orion-runtime.js",
                "dist/runtime/task-context-recovery.js",
                "dist/runtime/turn-commit.js",
            ) if (package_root / name).is_file()
        },
        "results": [run_case(command, case, args.baseline, args.evidence / case) for case in cases],
    }
    (args.evidence / "receipt.json").write_text(
        json.dumps(evidence, indent=2) + "\n", encoding="utf-8",
    )
    print("TUI_RUNTIME_RECOVERY_BASELINE_OK" if args.baseline else "TUI_RUNTIME_RECOVERY_PTY_OK")


if __name__ == "__main__":
    main()
