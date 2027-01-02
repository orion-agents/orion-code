#!/usr/bin/env python3
"""Exercise Print structured delivery with a real CLI, local SSE and filesystem."""

from __future__ import annotations

import json
import os
import signal
import subprocess
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from pty_runner_identity import resolve_orion_command
from pty_test_config import write_mock_orion_config


SCHEMA = {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {"date": {"type": "string", "format": "date"}},
    "required": ["date"],
    "additionalProperties": False,
}
REPORT = '{"date":"2026-12-04"}'
PREVIOUS = "previous artifact\n"


class FixtureProvider(BaseHTTPRequestHandler):
    def log_message(self, _format, *_args):
        pass

    def do_POST(self):
        if self.path != "/v1/chat/completions":
            self.send_error(404)
            return
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        messages = request["messages"]
        prompt = next(m["content"] for m in reversed(messages) if m["role"] == "user")
        tools = [json.loads(m["content"]) for m in messages if m["role"] == "tool"]
        self.server.requests.append((prompt, request))
        if prompt == "compatible" and "response_format" in request:
            self.reject(400, "response_format is not supported", "response_format")
            return
        if prompt == "provider failure":
            self.reject(401, "test authorization failed")
            return

        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Connection", "close")
        self.end_headers()

        sse_error_prompts = (
            "sse compatible", "sse role prelude", "sse invalid final", "sse late rejection",
            "sse tool fragment", "sse auth",
        )
        if prompt in sse_error_prompts and "response_format" in request:
            if prompt in ("sse role prelude", "sse invalid final", "sse tool fragment"):
                self.chunk({"role": "assistant", "content": ""})
            if prompt == "sse late rejection":
                self.chunk({"content": "already visible"})
            if prompt == "sse tool fragment":
                self.chunk({"tool_calls": [{
                    "index": 0, "id": "uncommitted-call", "type": "function",
                    "function": {"name": "read_file", "arguments": '{"path":"sample.txt"}'},
                }]})
            error = {
                "code": "invalid_api_key" if prompt == "sse auth" else "unsupported_response_format",
                "param": "response_format",
                "message": "Native structured output is unsupported",
            }
            self.wfile.write(f"event: error\ndata: {json.dumps({'error': error})}\n\n".encode())
            self.wfile.flush()
            return

        if prompt == "cancel":
            self.chunk({"content": "partial response"})
            self.server.sending.set()
            self.server.release.wait(timeout=15)
            return

        if prompt == "native shell":
            self.shell_response(tools)
        elif prompt == "output destination" and not tools:
            self.tool("write_file", {"path": "tool-ran.txt", "content": "executed"}, 0)
        elif prompt == "destination changed":
            (self.server.workspace / "late-report.json").mkdir()
            self.answer(REPORT)
        elif prompt == "destination became a link":
            (self.server.workspace / "late-link-report.json").symlink_to("link-content.txt")
            self.answer(REPORT)
        elif prompt == "compatible" and not tools:
            self.chunk({"content": "interim text outside the final reply"})
            self.tool("read_file", {"path": "sample.txt"}, 0)
        elif prompt == "split final message":
            self.chunk({"content": REPORT[:9]})
            self.end_stream("stop", message=REPORT)
        elif prompt == "check snapshot history":
            count = sum(m["role"] == "assistant" and m["content"] == REPORT for m in messages)
            self.answer("SNAPSHOT_HISTORY_OK" if count == 1 else "Final reply missing from history")
        else:
            reply = {
                "mismatch": '{"date":42}',
                "invalid date": '{"date":"2026-02-30"}',
                "sse invalid final": '{"date":42}',
                "not JSON": "unstructured answer",
                "empty final": "",
                "--help": "literal flag prompt",
            }.get(prompt, REPORT)
            self.answer(reply)

    def shell_response(self, receipts):
        if not receipts:
            self.tool("exec_command", {
                "command": (
                    "while [ ! -f release-process-output ]; do sleep 0.05; done; "
                    "printf 'READY\\n'; IFS= read -r line; printf 'GOT:%s\\n' \"$line\""
                ),
                "interactive": True,
                "yieldMs": 0,
                "timeout": 12000,
            }, 0)
            return
        first = receipts[0]
        process = first["metadata"]["processId"]
        if len(receipts) == 1:
            if first["metadata"]["processStatus"] != "running" or first["output"]:
                self.answer("expected an empty running process receipt")
                return
            (self.server.workspace / "release-process-output").touch()

        observed = "".join(receipt["output"] for receipt in receipts)
        state = receipts[-1]["metadata"]
        valid = all(receipt["success"] and receipt["metadata"]["processId"] == process
                    for receipt in receipts)
        if valid and state["processStatus"] == "running" and len(receipts) < 8:
            written = any(receipt["metadata"].get("inputQueued") for receipt in receipts)
            args = {"processId": process, "action": "poll", "yieldMs": 1000}
            if "READY\n" in observed and not written:
                args.update(action="write", input="ping\n")
            self.tool("process_session", args, len(receipts))
            return
        self.answer(
            REPORT if valid and state.get("exitCode") == 0 and observed.count("GOT:ping") == 1
            else "process interaction did not finish as expected"
        )

    def chunk(self, delta, finish=None, *, message=None):
        choice = {"index": 0, "delta": delta, "finish_reason": finish}
        if message is not None:
            choice["message"] = {"role": "assistant", "content": message}
        chunk = {
            "id": "chatcmpl-orion-delivery",
            "object": "chat.completion.chunk",
            "model": "mock-print-delivery",
            "choices": [choice],
        }
        self.wfile.write(f"data: {json.dumps(chunk)}\n\n".encode())
        self.wfile.flush()

    def answer(self, reply):
        self.chunk({"content": reply})
        self.end_stream("stop")

    def tool(self, name, args, index):
        self.chunk({"tool_calls": [{
            "index": 0,
            "id": f"delivery-fixture-tool-{index}",
            "type": "function",
            "function": {"name": name, "arguments": json.dumps(args)},
        }]})
        self.end_stream("tool_calls")

    def end_stream(self, reason, *, message=None):
        self.chunk({}, reason, message=message)
        self.wfile.write(b"data: [DONE]\n\n")
        self.wfile.flush()

    def reject(self, status, message, param=None):
        body = json.dumps({"error": {"message": message, "param": param}}).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(body)


def result_records(stdout, exit_code, expected_code, reason=None):
    rows = [json.loads(line) for line in stdout.splitlines()]
    assert rows and rows[-1]["type"] == "result", rows
    assert sum(row["type"] == "result" for row in rows) == 1, rows
    assert [row["sequence"] for row in rows] == list(range(1, len(rows) + 1)), rows
    assert rows[-1]["exitCode"] == exit_code == expected_code, rows[-1]
    assert reason is None or rows[-1]["reasonCode"] == reason, rows[-1]
    return rows


def verify_delivery(server, workspace, command, env):
    server.workspace = workspace
    schema = workspace / "report.schema.json"
    schema.write_text(json.dumps(SCHEMA), encoding="utf-8")
    report = workspace / "report.json"
    report.write_text(PREVIOUS, encoding="utf-8")
    (workspace / "sample.txt").write_text("fixture", encoding="utf-8")
    jsonl = [*command, "-p", "--output-format", "jsonl"]
    output_args = ["--output-schema=report.schema.json", "-o", "report.json"]

    def run(args, options=None):
        return subprocess.run(
            [*(jsonl if options is None else options), *args],
            cwd=workspace, env=env, stdin=subprocess.DEVNULL,
            text=True, capture_output=True, timeout=30,
        )

    existing_directory = workspace / "target-directory"
    existing_directory.mkdir()
    (workspace / "parent-is-file").write_text(PREVIOUS, encoding="utf-8")
    tool_marker = workspace / "tool-ran.txt"
    invalid_destinations = [
        "target-directory",
        "missing-parent/report.json",
        "parent-is-file/report.json",
        "parent-is-file/nested/report.json",
    ]
    linked_content = workspace / "link-content.txt"
    linked_content.write_text(PREVIOUS, encoding="utf-8")
    linked_leaf = workspace / "linked-leaf.json"
    linked_leaf.symlink_to(linked_content.name)
    invalid_destinations.append(linked_leaf.name)
    fifo = workspace / "report.pipe"
    if hasattr(os, "mkfifo"):
        os.mkfifo(fifo)
        invalid_destinations.append(fifo.name)
    failures = []
    for target in invalid_destinations:
        request_count = len(server.requests)
        rejected = run([f"--output-last-message={target}", "output destination"])
        rows = result_records(rejected.stdout, rejected.returncode, 1, "output_write_failed")
        new_requests = len(server.requests) - request_count
        tool_ran = tool_marker.exists()
        if new_requests or tool_ran or any(row["type"] == "tool.started" for row in rows):
            failures.append((target, new_requests, tool_ran))
        tool_marker.unlink(missing_ok=True)
    assert not failures, failures
    assert list(existing_directory.iterdir()) == []
    assert (workspace / "parent-is-file").read_text() == PREVIOUS
    assert not (workspace / "missing-parent").exists()
    assert linked_leaf.is_symlink() and linked_content.read_text() == PREVIOUS
    if hasattr(os, "mkfifo"):
        assert fifo.is_fifo()

    output_parent = workspace / "output-parent"
    output_parent.mkdir()
    linked_parent = workspace / "linked-parent"
    linked_parent.symlink_to(output_parent, target_is_directory=True)
    valid_report = output_parent / "report.json"
    valid_report.write_text(PREVIOUS, encoding="utf-8")
    valid = run(["-o", "linked-parent/report.json", "output destination"])
    rows = result_records(valid.stdout, valid.returncode, 0)
    assert tool_marker.read_text() == "executed"
    assert valid_report.read_text() == REPORT + "\n"
    assert sum(row["type"] == "tool.finished" and row["name"] == "write_file" for row in rows) == 1

    failed_write = run(["-o", "late-report.json", "destination changed"])
    result_records(failed_write.stdout, failed_write.returncode, 1, "output_write_failed")
    assert list((workspace / "late-report.json").iterdir()) == []
    assert {path.name for path in workspace.glob("*late-report.json*")} == {"late-report.json"}
    failed_link = run(["-o", "late-link-report.json", "destination became a link"])
    result_records(failed_link.stdout, failed_link.returncode, 1, "output_write_failed")
    assert (workspace / "late-link-report.json").is_symlink()
    assert linked_content.read_text() == PREVIOUS
    print("PRINT_OUTPUT_DESTINATION_PREFLIGHT_OK")

    native = run([*output_args, "native shell"])
    rows = result_records(native.stdout, native.returncode, 0)
    assert report.read_text() == REPORT + "\n"
    processes = [row for row in rows if row["type"] == "tool.finished"]
    assert [row["name"] for row in processes[:2]] == ["exec_command", "process_session"], processes
    assert processes[0]["processStatus"] == "running" and "exitCode" not in processes[0], processes
    assert processes[1]["processStatus"] == "running" and "exitCode" not in processes[1], processes
    assert processes[-1]["processStatus"] == "exited" and processes[-1]["exitCode"] == 0, processes
    assert len({row["processId"] for row in processes}) == 1, processes
    assert all(row.get("receiptDigest") for row in processes), processes
    requests = [request for prompt, request in server.requests if prompt == "native shell"]
    assert len(requests) == len(processes) + 1, requests
    assert all(
        request.get("response_format", {}).get("json_schema", {}).get("schema") == SCHEMA
        for request in requests
    )

    compatible = run([*output_args, "compatible"])
    rows = result_records(compatible.stdout, compatible.returncode, 0)
    previous_session = rows[-1]["sessionId"]
    assert report.read_text() == REPORT + "\n"
    assert any(row["type"] == "item.delta" and "interim text" in row["delta"] for row in rows), rows
    assert any(row["type"] == "tool.finished" and row["name"] == "read_file" for row in rows), rows
    requests = [request for prompt, request in server.requests if prompt == "compatible"]
    assert ["response_format" in request for request in requests] == [True, False, False], requests
    assert all(any(
        message["role"] == "system" and "\"format\":\"date\"" in str(message["content"])
        for message in request["messages"]
    ) for request in requests)

    report.write_text(PREVIOUS, encoding="utf-8")
    sse_compatible = run([*output_args, "sse compatible"])
    result_records(sse_compatible.stdout, sse_compatible.returncode, 0)
    assert report.read_text() == REPORT + "\n"
    requests = [request for prompt, request in server.requests if prompt == "sse compatible"]
    assert ["response_format" in request for request in requests] == [True, False], requests

    report.write_text(PREVIOUS, encoding="utf-8")
    sse_prelude = run([*output_args, "sse role prelude"])
    requests = [request for prompt, request in server.requests if prompt == "sse role prelude"]
    wire_schema_flags = ["response_format" in request for request in requests]
    assert wire_schema_flags == [True, False], (
        wire_schema_flags, sse_prelude.returncode, report.read_text() == PREVIOUS,
    )
    rows = result_records(sse_prelude.stdout, sse_prelude.returncode, 0)
    assert report.read_text() == REPORT + "\n"
    assert not any(row["type"] == "tool.started" for row in rows), rows

    report.write_text(PREVIOUS, encoding="utf-8")
    sse_invalid = run([*output_args, "sse invalid final"])
    result_records(sse_invalid.stdout, sse_invalid.returncode, 1, "output_schema_mismatch")
    requests = [request for prompt, request in server.requests if prompt == "sse invalid final"]
    assert ["response_format" in request for request in requests] == [True, False], requests
    assert report.read_text() == PREVIOUS

    sse_late = run([*output_args, "sse late rejection"])
    rows = result_records(sse_late.stdout, sse_late.returncode, 1)
    assert [row["delta"] for row in rows if row["type"] == "item.delta"] == ["already visible"]
    requests = [request for prompt, request in server.requests if prompt == "sse late rejection"]
    assert requests and all("response_format" in request for request in requests), requests
    assert report.read_text() == PREVIOUS

    sse_partial_tool = run([*output_args, "sse tool fragment"])
    rows = result_records(sse_partial_tool.stdout, sse_partial_tool.returncode, 1)
    assert not any(row["type"] == "tool.started" for row in rows), rows
    requests = [request for prompt, request in server.requests if prompt == "sse tool fragment"]
    assert requests and all("response_format" in request for request in requests), requests
    assert report.read_text() == PREVIOUS

    sse_auth = run([*output_args, "sse auth"])
    result_records(sse_auth.stdout, sse_auth.returncode, 1, "provider_auth_failed")
    requests = [request for prompt, request in server.requests if prompt == "sse auth"]
    assert ["response_format" in request for request in requests] == [True], requests
    assert report.read_text() == PREVIOUS
    print("PRINT_STRUCTURED_SSE_FALLBACK_OK")
    count = len(server.requests)
    invalid_cases = [
        (["--output-schema", "missing.schema.json", "-o", "report.json"], "invalid_output_schema"),
        (["-o", "--"], "invalid_output_option"),
    ]
    for name, body in {
        "malformed": "{",
        "invalid": '{"type":"nonsense"}',
        "external-ref": '{"$ref":"https://example.invalid/schema"}',
        "async": '{"$async":true,"type":"string"}',
    }.items():
        (workspace / f"{name}.schema.json").write_text(body, encoding="utf-8")
        invalid_cases.append((["--output-schema", f"{name}.schema.json", "-o", "report.json"], "invalid_output_schema"))
    for args, reason in invalid_cases:
        rejected = run([*args, "preflight failure"])
        result_records(rejected.stdout, rejected.returncode, 1, reason)
        assert len(server.requests) == count and report.read_text() == PREVIOUS

    for prompt, reason in [
        ("mismatch", "output_schema_mismatch"),
        ("invalid date", "output_schema_mismatch"),
        ("not JSON", "invalid_final_json"),
        ("provider failure", "provider_auth_failed"),
    ]:
        rejected = run([*output_args, prompt])
        result_records(rejected.stdout, rejected.returncode, 1, reason)
        assert sum(name == prompt for name, _ in server.requests) == 1
        assert report.read_text() == PREVIOUS

    (workspace / "own-properties.schema.json").write_text(
        json.dumps({"type": "object", "required": ["constructor"]}), encoding="utf-8",
    )
    inherited = run(["--output-schema=own-properties.schema.json", "-o", "report.json", "missing field"])
    result_records(inherited.stdout, inherited.returncode, 1, "output_schema_mismatch")
    assert report.read_text() == PREVIOUS

    empty = run([*output_args, "--resume", previous_session, "empty final"])
    rows = result_records(empty.stdout, empty.returncode, 1)
    assert rows[-1]["status"] == "failed" and rows[-1]["sessionId"] == previous_session, rows[-1]
    assert report.read_text() == PREVIOUS

    json_command = [*command, "-p", "--output-format", "json"]
    mismatch = run([*output_args, "mismatch"], json_command)
    assert mismatch.returncode == 1 and json.loads(mismatch.stdout)["errors"], mismatch
    assert report.read_text() == PREVIOUS

    draft7 = {**SCHEMA, "$schema": "https://json-schema.org/draft-07/schema#"}
    (workspace / "draft7.schema.json").write_text(json.dumps(draft7), encoding="utf-8")
    schema_only = run(["--output-schema", "draft7.schema.json", "schema only"], [*command, "-p"])
    assert schema_only.returncode == 0 and schema_only.stdout.splitlines()[-1] == REPORT, schema_only
    assert report.read_text() == PREVIOUS

    plain = run(
        ["--output-last-message=report.json", "--", "--help"],
        json_command,
    )
    assert plain.returncode == 0, plain
    assert report.read_text() == "literal flag prompt\n"
    assert json.loads(plain.stdout)["content"] == "literal flag prompt"

    snapshot = run([*output_args, "split final message"])
    rows = result_records(snapshot.stdout, snapshot.returncode, 0)
    assert report.read_text(encoding="utf-8") == REPORT + "\n"
    assert "".join(row["delta"] for row in rows if row["type"] == "item.delta") == REPORT
    assert [row.get("content") for row in rows if row["type"] == "item.completed"] == [REPORT]
    resumed = run(["--resume", rows[-1]["sessionId"], "check snapshot history"])
    resumed_rows = result_records(resumed.stdout, resumed.returncode, 0)
    assert resumed_rows[-1]["sessionId"] == rows[-1]["sessionId"]
    assert any(row.get("content") == "SNAPSHOT_HISTORY_OK" for row in resumed_rows)
    for prompt in ("split final message", "check snapshot history"):
        assert sum(name == prompt for name, _ in server.requests) == 1
    print("PRINT_FINAL_SNAPSHOT_DELIVERY_AND_RESUME_OK")

    report.write_text(PREVIOUS, encoding="utf-8")
    with subprocess.Popen(
        [*jsonl, *output_args, "cancel"], cwd=workspace, env=env,
        text=True, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
    ) as child:
        try:
            assert server.sending.wait(timeout=15), child.poll()
            child.send_signal(signal.SIGINT)
            stdout, _ = child.communicate(timeout=30)
        finally:
            server.release.set()
            if child.poll() is None:
                child.kill()
        result_records(stdout, child.returncode, 130, "cancelled")
        assert report.read_text() == PREVIOUS


def main():
    repo = Path(__file__).resolve().parents[2]
    command = resolve_orion_command(
        repo,
        ["node", "-r", str(repo / "node_modules/ts-node/register/transpile-only"), str(repo / "src/cli.ts")],
    )
    server = ThreadingHTTPServer(("127.0.0.1", 0), FixtureProvider)
    server.requests = []
    server.sending = threading.Event()
    server.release = threading.Event()
    threading.Thread(target=server.serve_forever, daemon=True).start()
    host, port = server.server_address
    try:
        with tempfile.TemporaryDirectory(prefix="orion-print-delivery-") as scratch:
            workspace, config = Path(scratch) / "workspace", Path(scratch) / "config"
            workspace.mkdir()
            write_mock_orion_config(config, base_url=f"http://{host}:{port}/v1", model="mock-print-delivery")
            env = {
                **os.environ,
                "ORION_CODE_CONFIG_DIR": str(config),
                "ORION_CODE_API_KEY": "sk-orion-print-delivery",
                "ORION_CODE_DISABLE_ENV_FILES": "1",
                "TS_NODE_PROJECT": str(repo / "tsconfig.json"),
                "NO_COLOR": "1",
                "FORCE_COLOR": "0",
            }
            verify_delivery(server, workspace, command, env)
    finally:
        server.shutdown()
        server.server_close()
    print("PRINT_STRUCTURED_DELIVERY_SMOKE_OK")


if __name__ == "__main__":
    main()
