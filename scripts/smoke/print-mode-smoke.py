#!/usr/bin/env python3
"""Smoke test for non-interactive print mode."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from pty_runner_identity import resolve_orion_command
from pty_test_config import write_mock_orion_config


BUDGET_MODELS = {"mock-budget-adaptive", "mock-budget-configured", "mock-budget-stalled"}
BUDGET_FILE_COUNT = 66
BUDGET_PROMPT = "Review the implementation across 66 fixture files."
BUDGET_REPLY = "BUDGET_RECOVERY_COMPLETED"


class MockOpenAIHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, _format: str, *_args: object) -> None:
        return

    def do_POST(self) -> None:
        if self.path != "/v1/chat/completions":
            self.send_error(404)
            return

        length = int(self.headers.get("content-length", "0"))
        body = self.rfile.read(length) if length else b""
        request = json.loads(body.decode("utf-8")) if body else {}
        messages = request.get("messages", [])
        last_user = next((message.get("content", "") for message in reversed(messages) if message.get("role") == "user"), "")
        has_tool_result = any(message.get("role") == "tool" for message in messages)
        if last_user == "provider failure after tool" and has_tool_result:
            failed = json.dumps({"error": {"message": "fixture private provider error", "code": "invalid_api_key"}}).encode()
            self.send_response(401)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(failed)))
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(failed)
            return

        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "close")
        self.end_headers()

        model = request.get("model")
        if model in BUDGET_MODELS:
            self.respond_budget(model, request)
            return

        tool_probe = last_user in {"workspace write probe", "workspace boundary probe", "provider failure after tool"}
        if tool_probe and not has_tool_result:
            if last_user == "workspace write probe":
                tool_name = "write_file"
                tool_args = {"path": "allowed.txt", "content": "print fixture\n"}
            elif last_user == "workspace boundary probe":
                tool_name = "exec_command"
                tool_args = {"cwd": "../outside", "command": "printf escaped > escaped.txt"}
            else:
                tool_name = "read_file"
                tool_args = {"path": "allowed.txt"}
            payload = {
                "id": "chatcmpl-orion-code-print",
                "object": "chat.completion.chunk",
                "created": int(time.time()),
                "model": "mock-print",
                "choices": [
                    {
                        "index": 0,
                        "delta": {
                            "tool_calls": [
                                {
                                    "index": 0,
                                    "id": "call-print-tool",
                                    "type": "function",
                                    "function": {
                                        "name": tool_name,
                                        "arguments": json.dumps(tool_args),
                                    },
                                }
                            ]
                        },
                        "finish_reason": None,
                    }
                ],
            }
            self.wfile.write(f"data: {json.dumps(payload)}\n\n".encode("utf-8"))
            done = {
                "id": "chatcmpl-orion-code-print",
                "object": "chat.completion.chunk",
                "created": int(time.time()),
                "model": "mock-print",
                "choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls"}],
                "usage": {"prompt_tokens": 10, "completion_tokens": 2},
            }
            self.wfile.write(f"data: {json.dumps(done)}\n\n".encode("utf-8"))
            self.wfile.write(b"data: [DONE]\n\n")
            self.wfile.flush()
            return

        partial_finish = last_user.removeprefix("provider partial ")
        if partial_finish in {"length", "max_tokens"}:
            text_chunks = ["PARTIAL_PROVIDER_TEXT"]
        elif tool_probe and has_tool_result:
            text_chunks = ["print tool probe complete"]
        else:
            text_chunks = ["print-mode ", "ok: ", last_user]

        for text in text_chunks:
            payload = {
                "id": "chatcmpl-orion-code-print",
                "object": "chat.completion.chunk",
                "created": int(time.time()),
                "model": "mock-print",
                "choices": [{"index": 0, "delta": {"content": text}, "finish_reason": None}],
            }
            self.wfile.write(f"data: {json.dumps(payload)}\n\n".encode("utf-8"))
            self.wfile.flush()

        done = {
            "id": "chatcmpl-orion-code-print",
            "object": "chat.completion.chunk",
            "created": int(time.time()),
            "model": "mock-print",
            "choices": [{
                "index": 0,
                "delta": {},
                "finish_reason": partial_finish if partial_finish in {"length", "max_tokens"} else "stop",
            }],
            "usage": {"prompt_tokens": 10, "completion_tokens": 5},
        }
        self.wfile.write(f"data: {json.dumps(done)}\n\n".encode("utf-8"))
        self.wfile.write(b"data: [DONE]\n\n")
        self.wfile.flush()


    def respond_budget(self, model, request):
        requests = self.server.budget_requests.setdefault(model, [])
        messages = request.get("messages", [])
        requests.append({
            "stream": request.get("stream"),
            "compacted": any(
                isinstance(m.get("content"), str) and m["content"].startswith("[Context Summary]")
                for m in messages
            ),
        })
        number = len(requests)
        if number <= BUDGET_FILE_COUNT:
            path_number = 1 if model == "mock-budget-stalled" else number
            delta = {"tool_calls": [{
                "index": 0,
                "id": f"budget-read-{number}",
                "type": "function",
                "function": {
                    "name": "read_file",
                    "arguments": json.dumps({"path": f"budget-{path_number}.txt"}),
                },
            }]}
            finish_reason = "tool_calls"
        else:
            delta = {"content": BUDGET_REPLY}
            finish_reason = "stop"

        for chunk, finish in ((delta, None), ({}, finish_reason)):
            result = {
                "id": "chatcmpl-orion-budget-test", "object": "chat.completion.chunk",
                "created": int(time.time()), "model": model,
                "choices": [{"index": 0, "delta": chunk, "finish_reason": finish}],
            }
            self.wfile.write(f"data: {json.dumps(result)}\n\n".encode())
        self.wfile.write(b"data: [DONE]\n\n")
        self.wfile.flush()


def start_mock_server() -> tuple[ThreadingHTTPServer, str]:
    server = ThreadingHTTPServer(("127.0.0.1", 0), MockOpenAIHandler)
    server.budget_requests = {}
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    host, port = server.server_address
    return server, f"http://{host}:{port}/v1"


def run_cli(
    cwd: Path,
    base_command: list[str],
    env: dict[str, str],
    args: list[str],
    stdin: str | None = None,
    extra_env: dict[str, str] | None = None,
) -> subprocess.CompletedProcess[str]:
    child_env = env.copy()
    if extra_env:
        child_env.update(extra_env)
    return subprocess.run(
        [*base_command, *args],
        cwd=cwd,
        env=child_env,
        input=stdin,
        text=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        timeout=45,
    )


def assert_success(result: subprocess.CompletedProcess[str], label: str) -> None:
    if result.returncode != 0:
        raise AssertionError(
            f"{label} failed with {result.returncode}\nSTDOUT:\n{result.stdout}\nSTDERR:\n{result.stderr}"
        )


def verify_budget_recovery(server, base_url, workspace, scratch, base_command, env):
    for number in range(1, BUDGET_FILE_COUNT + 1):
        # Vary contents and paths so every real read is a distinct tool call.
        (workspace / f"budget-{number}.txt").write_text(
            f"Fixture {number}: " + "x" * 1780 + "\n", encoding="utf-8"
        )

    cases = (
        ("mock-budget-adaptive", BUDGET_FILE_COUNT + 1),
        ("mock-budget-configured", 48),
        ("mock-budget-stalled", 17),
    )
    for model, expected_requests in cases:
        config = scratch / model
        write_mock_orion_config(config, base_url=base_url, model=model)
        if model == "mock-budget-configured":
            # Set the same numeric cap as the adaptive profile through actual YAML.
            (config / "orion.yaml").write_text(
                f"""schemaVersion: 1
providers:
  - id: budget-fixture
    baseUrl: {base_url}
    apiKey: "$ORION_CODE_API_KEY"
    protocol: openai-completions
models:
  - id: {model}
    provider: budget-fixture
    model: {model}
defaultModel: {model}
agentLoop:
  budget:
    maxLlmRequestsPerUserTurn: 48
""",
                encoding="utf-8",
            )
        result = run_cli(
            workspace, base_command, env,
            ["--print", "--output-format", "json", BUDGET_PROMPT],
            extra_env={"ORION_CODE_CONFIG_DIR": str(config)},
        )
        if model == "mock-budget-stalled":
            if result.returncode != 1:
                raise AssertionError(f"Stalled run should stop without completion: {result.stdout}")
        else:
            assert_success(result, model)
        payload = json.loads(result.stdout)
        requests = server.budget_requests.get(model, [])
        if len(requests) != expected_requests or not all(r["stream"] for r in requests):
            raise AssertionError(f"{model} made unexpected inference or summary requests: {requests[-5:]}")
        if model != "mock-budget-stalled" and not any(r["compacted"] for r in requests[:47]):
            raise AssertionError(f"{model} never sent compacted history before the base cap")
        tools = [
            event for event in payload["toolEvents"]
            if event["type"] == "finished" and event["name"] == "read_file" and event["success"]
        ]
        if len(tools) != min(expected_requests, BUDGET_FILE_COUNT):
            raise AssertionError(f"{model} lost tool receipts: {len(tools)} successful reads")

        stops = payload["budgetStops"]
        if model == "mock-budget-adaptive":
            if payload["content"] != BUDGET_REPLY or stops:
                raise AssertionError(f"Adaptive recovery did not finish: {payload['content']}, {stops}")
        elif model == "mock-budget-configured":
            stop = stops[0] if len(stops) == 1 else {}
            if (
                stop.get("reasonCode") != "budget_paused_compact_pending"
                or stop.get("source") != "config"
                or stop.get("llmRequests") != {"current": 48, "maximum": 48}
                or "reply_continue" not in stop.get("actions", [])
            ):
                raise AssertionError(f"The configured cap did not produce a recoverable stop: {stops}")

        events = [
            json.loads(line)["event"]
            for log in config.glob("projects/*/threads-v2/*.events.v1.jsonl")
            for line in log.read_text(encoding="utf-8").splitlines()
        ]
        compact_events = [event["payload"]["type"] for event in events if event["payload"]["type"].startswith("compact.")]
        if model == "mock-budget-stalled":
            turn = next(event["payload"]["data"] for event in events if event["payload"]["type"] == "turn.committed")
            decision = json.loads(json.loads(turn["receipt"])["stopDecision"])
            if turn["terminal"] != "failed" or decision["reason"]["code"] != "no_progress_after_recovery":
                raise AssertionError(f"Missing durable no-progress outcome: {decision}")
        elif compact_events != ["compact.started", "compact.completed"]:
            raise AssertionError(f"{model} did not install one durable compact checkpoint: {compact_events}")

    print("PRINT_BUDGET_RECOVERY_OK", flush=True)


def main() -> int:
    repo = Path(__file__).resolve().parents[2]
    base_command = resolve_orion_command(
        repo,
        ["node", "-r", str(repo / "node_modules/ts-node/register"), str(repo / "src/cli.ts")],
    )
    server, base_url = start_mock_server()
    scratch = Path(tempfile.mkdtemp(prefix="orion-code-print-")).resolve()
    workspace = scratch / "workspace"
    workspace.mkdir()
    outside = scratch / "outside"
    outside.mkdir()
    config_dir = scratch / "config"
    write_mock_orion_config(
        config_dir,
        base_url=base_url,
        model="mock-print",
    )
    env = os.environ.copy()
    env.update(
        {
            "ORION_CODE_CONFIG_DIR": str(config_dir),
            "TS_NODE_PROJECT": str(repo / "tsconfig.json"),
            "NO_COLOR": "1",
            "FORCE_COLOR": "0",
            "ORION_CODE_API_KEY": "sk-orion-code-print",
        }
    )

    try:
        text = run_cli(workspace, base_command, env, ["-p", "hello print"])
        assert_success(text, "text print")
        if "print-mode ok: hello print" not in text.stdout:
            raise AssertionError(f"text print stdout missing answer:\n{text.stdout}\nSTDERR:\n{text.stderr}")
        if "ORION_CODE" in text.stdout or "stable terminal UI" in text.stdout:
            raise AssertionError(f"text print leaked interactive banner:\n{text.stdout}")

        json_result = run_cli(
            workspace, base_command, env, ["--print", "--output-format", "json", "json task"]
        )
        assert_success(json_result, "json print")
        parsed = json.loads(json_result.stdout)
        if parsed.get("content") != "print-mode ok: json task":
            raise AssertionError(f"json print content mismatch:\n{json_result.stdout}")
        if not parsed.get("sessionId"):
            raise AssertionError(f"json print did not report session id:\n{json_result.stdout}")

        piped = run_cli(workspace, base_command, env, ["--print"], stdin="pipe task\n")
        assert_success(piped, "stdin print")
        if "print-mode ok: pipe task" not in piped.stdout:
            raise AssertionError(f"stdin print stdout missing answer:\n{piped.stdout}\nSTDERR:\n{piped.stderr}")

        write = run_cli(
            workspace, base_command, env,
            ["--print", "--output-format", "json", "workspace write probe"],
        )
        assert_success(write, "workspace write without permission settings")
        write_payload = json.loads(write.stdout)
        write_events = write_payload.get("toolEvents") or []
        if not any(
            event.get("type") == "finished"
            and event.get("name") == "write_file"
            and event.get("success") is True
            for event in write_events
        ):
            raise AssertionError(f"workspace write did not report a successful tool receipt:\n{write.stdout}")
        write_rows = [entry for entry in write_payload.get("entries", []) if entry.get("role") == "tool"]
        if len(write_rows) != 1 or write_rows[0].get("content") != "Completed write_file":
            raise AssertionError(f"expected exactly one tool transcript row:\n{write.stdout}")
        if "write_file" in write_payload.get("content", ""):
            raise AssertionError("tool status leaked into the assistant answer")
        if (workspace / "allowed.txt").read_text(encoding="utf-8") != "print fixture\n":
            raise AssertionError("default write did not persist the expected file")

        boundary = run_cli(
            workspace,
            base_command,
            env,
            ["--print", "--output-format", "json", "workspace boundary probe"],
        )
        boundary_payload = json.loads(boundary.stdout)
        boundary_tools = boundary_payload.get("toolEvents") or []
        denied = next(
            (
                event
                for event in boundary_tools
                if event.get("type") == "finished"
                and event.get("name") == "exec_command"
                and event.get("success") is False
            ),
            None,
        )
        if (
            denied is None
            or "outside project authority" not in str(denied.get("error", ""))
            or (denied.get("authorization") or {}).get("approved") is not False
        ):
            raise AssertionError(f"print did not report the workspace boundary denial:\n{boundary.stdout}")
        if (outside / "escaped.txt").exists():
            raise AssertionError("blocked command wrote outside the workspace")
        boundary_statuses = boundary_payload.get("statuses") or []
        if not any('"status":"blocked"' in status for status in boundary_statuses):
            raise AssertionError(f"print did not expose a blocked StopDecision:\n{boundary.stdout}")

        for prompt, stop_code in (
            ("provider failure after tool", "provider_auth_failed"),
            ("provider partial length", "provider_output_limit"),
            ("provider partial max_tokens", "provider_output_limit"),
        ):
            failure = run_cli(
                workspace, base_command, env,
                ["--print", "--output-format", "json", prompt],
            )
            payload = json.loads(failure.stdout)
            if failure.returncode != 1 or not payload["errors"]:
                raise AssertionError(f"{prompt} did not return a failed print result: {failure.stdout}")
            if "fixture private provider error" in failure.stdout + failure.stderr:
                raise AssertionError("Provider error payload leaked into output")
            if stop_code == "provider_output_limit" and payload["content"] != "PARTIAL_PROVIDER_TEXT":
                raise AssertionError("The failed turn did not preserve the partial text")
            logs = list(config_dir.glob(f"projects/*/threads-v2/{payload['sessionId']}.events.v1.jsonl"))
            assert len(logs) == 1, logs
            events = [json.loads(line)["event"]["payload"] for line in logs[0].read_text().splitlines()]
            commit = next(event["data"] for event in events if event["type"] == "turn.committed")
            receipt = json.loads(commit["receipt"])
            decision = json.loads(receipt["stopDecision"])
            if commit["terminal"] != "failed" or decision["reason"]["code"] != stop_code:
                raise AssertionError(f"{prompt} did not commit a typed failed outcome: {decision}")
            if not any(event["type"] == "turn.failed" for event in events):
                raise AssertionError("The persisted failed result was not projected")
            if stop_code == "provider_auth_failed" and not receipt["toolReceiptDigests"]:
                raise AssertionError("Provider failure lost the earlier successful tool receipt")
        print("PRINT_PROVIDER_FAILURE_AND_OUTPUT_LIMIT_OK", flush=True)
        verify_budget_recovery(server, base_url, workspace, scratch, base_command, env)
        print("PRINT_MODE_SMOKE_OK")
        return 0
    except Exception as exc:
        print(str(exc), flush=True)
        return 1
    finally:
        server.shutdown()
        server.server_close()
        shutil.rmtree(scratch)


if __name__ == "__main__":
    raise SystemExit(main())
