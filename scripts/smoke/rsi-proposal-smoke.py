#!/usr/bin/env python3
"""Validate RSI proposal from one real completed Orion turn on a local fixture."""
from __future__ import annotations

import json
import os
import subprocess
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from pty_runner_identity import resolve_orion_command
from pty_test_config import write_mock_orion_config


class FixtureProvider(BaseHTTPRequestHandler):
    def log_message(self, _format, *_args):
        return

    def do_POST(self):
        if self.path != "/v1/chat/completions":
            self.send_error(404)
            return
        request = json.loads(self.rfile.read(int(self.headers["content-length"])))
        messages = request["messages"]
        has_result = any(message["role"] == "tool" for message in messages)
        self.server.saw_skill |= any(
            "Selected Skill: caller-check" in str(message.get("content", ""))
            for message in messages
        )
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Connection", "close")
        self.end_headers()
        if has_result:
            delta = {"content": "FIXTURE_REVIEW_COMPLETE"}
        else:
            delta = {"tool_calls": [{
                "index": 0, "id": "rsi-fixture-read", "type": "function",
                "function": {"name": "read_file", "arguments": '{"path":"contract.ts"}'},
            }]}
        for chunk, finish in ((delta, None), ({}, "stop" if has_result else "tool_calls")):
            payload = {
                "id": "chatcmpl-rsi-smoke", "object": "chat.completion.chunk",
                "created": 1, "model": "mock-rsi",
                "choices": [{"index": 0, "delta": chunk, "finish_reason": finish}],
            }
            self.wfile.write(f"data: {json.dumps(payload)}\n\n".encode())
        self.wfile.write(b"data: [DONE]\n\n")


def main():
    repo = Path(__file__).resolve().parents[2]
    command = resolve_orion_command(repo, ["node", str(repo / "dist/cli.js")])
    server = ThreadingHTTPServer(("127.0.0.1", 0), FixtureProvider)
    server.saw_skill = False
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        with tempfile.TemporaryDirectory(prefix="orion-rsi-smoke-") as directory:
            root = Path(directory).resolve()
            project, config, out = root / "project", root / "config", root / "run"
            project.mkdir()
            skill = project / ".agents/skills/caller-check/SKILL.md"
            skill.parent.mkdir(parents=True)
            before = "---\nname: caller-check\ndescription: Check project changes.\ncapabilities: [read_file]\n---\n\nCheck the edited module.\n"
            skill.write_text(before, encoding="utf-8")
            (project / "contract.ts").write_text("export const localFixture = 'PRIVATE_FIXTURE_PROOF';\n")

            env = {key: value for key, value in os.environ.items()
                   if key in {"PATH", "DEVELOPER_DIR", "SystemRoot", "WINDIR", "TMPDIR", "TEMP", "TMP"}}
            env.update({
                "ORION_CODE_CONFIG_DIR": str(config),
                "ORION_CODE_DISABLE_ENV_FILES": "1",
                "HOME": str(root),
                "USERPROFILE": str(root),
                "NO_COLOR": "1",
            })

            def run(argv):
                return subprocess.run(
                    argv, cwd=project, env=env, stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE, text=True, check=True, timeout=25,
                ).stdout.strip()

            run(["git", "init", "-q"])
            run(["git", "add", "--", ".agents/skills/caller-check/SKILL.md", "contract.ts"])
            run(["git", "-c", "user.name=Orion fixture", "-c", "user.email=fixture@example.invalid",
                 "-c", "commit.gpgsign=false", "commit", "-qm", "Fixture baseline"])
            base = run(["git", "rev-parse", "HEAD"])
            host, port = server.server_address
            write_mock_orion_config(config, base_url=f"http://{host}:{port}/v1", model="mock-rsi")
            env["ORION_CODE_API_KEY"] = "mock-rsi"
            result = json.loads(run([*command, "--print", "--output-format", "json", "--",
                                     "Use $caller-check to read contract.ts. Do not edit files."]))
            assert result["content"] == "FIXTURE_REVIEW_COMPLETE", result["content"]
            assert server.saw_skill, "Real model request did not include the selected Skill"
            events = [
                json.loads(line)["event"]
                for log in config.glob("projects/*/threads-v2/*.events.v1.jsonl")
                for line in log.read_text().splitlines()
            ]
            finished = next(event for event in events if event["payload"]["type"] == "turn.completed")
            selection = root / "selection.json"
            selection.write_text(json.dumps({
                "version": 1, "repository": str(project), "baseCommit": base,
                "turns": [{
                    "sessionId": result["sessionId"], "turnId": finished["turnId"],
                    "category": "cross_module_callers", "result": "corrected", "skill": "caller-check",
                }],
            }))
            args = [*command, "rsi", "propose", "--input", str(selection), "--out", str(out)]
            assert run(args) == run(args), "Repeated proposal changed its identity"
            receipt_text = run([*command, "rsi", "status", "--run", str(out), "--json"])
            receipt = json.loads(receipt_text)
            assert receipt["phase"] == "awaiting_evaluation", receipt["phase"]
            assert receipt["evaluation"] == "not_run"
            assert receipt["proposal"]["decision"] == "edit_skill"
            evidence = receipt["evidence"][0]
            assert evidence["loadedSkillDigests"], "Durable Skill evidence was empty"
            assert [item["name"] for item in evidence["toolReceipts"] if item["success"]] == ["read_file"]
            assert "PRIVATE_FIXTURE_PROOF" not in receipt_text, "Raw tool output leaked into the receipt"
            assert "Use $caller-check" not in receipt_text, "Raw prompt leaked into the receipt"
            run(["git", "apply", "--check", str(out / "proposal.patch")])
            assert skill.read_text() == before and run(["git", "status", "--porcelain"]) == ""
            print("RSI_PROPOSAL_INSTALLED_OK")
    finally:
        server.shutdown()
        server.server_close()


if __name__ == "__main__":
    main()
