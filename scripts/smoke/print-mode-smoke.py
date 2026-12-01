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

        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "close")
        self.end_headers()

        tool_probe = last_user in {"workspace write probe", "workspace boundary probe"}
        if tool_probe and not has_tool_result:
            if last_user == "workspace write probe":
                tool_name = "write_file"
                tool_args = {"path": "allowed.txt", "content": "print fixture\n"}
            else:
                tool_name = "exec_command"
                tool_args = {"cwd": "../outside", "command": "printf escaped > escaped.txt"}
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

        if tool_probe and has_tool_result:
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
            "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 10, "completion_tokens": 5},
        }
        self.wfile.write(f"data: {json.dumps(done)}\n\n".encode("utf-8"))
        self.wfile.write(b"data: [DONE]\n\n")
        self.wfile.flush()


def start_mock_server() -> tuple[ThreadingHTTPServer, str]:
    server = ThreadingHTTPServer(("127.0.0.1", 0), MockOpenAIHandler)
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
