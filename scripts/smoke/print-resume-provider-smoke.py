#!/usr/bin/env python3
"""Check Provider routing through real Print CLI restart and resume."""

from __future__ import annotations

import importlib
import json
import os
import subprocess
import tempfile
import threading
from http.server import ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
helpers = importlib.import_module("print-structured-delivery-smoke")
SEED = "PRINT_SAVED_PROVIDER_CONTEXT"


class Provider(helpers.FixtureProvider):
    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        route = self.path.split("/")[1]
        model = request["model"]
        key = f"Bearer fixture-{route}"
        messages = request["messages"]
        prompt = next(message["content"] for message in reversed(messages) if message["role"] == "user")
        has_seed = any(message.get("content") == SEED for message in messages if message["role"] == "user")
        matched = self.headers.get("Authorization") == key
        self.server.calls.append({"route": route, "model": model, "authMatched": matched, "seedInHistory": has_seed})
        if not matched or model != f"wire-{route}":
            self.reject(401, "Fixture Provider route does not match.")
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        self.answer("RESUME_RECALLED" if prompt == "recall" and has_seed else "FIXTURE_REPLY")


def main():
    command = helpers.resolve_orion_command(
        ROOT,
        ["node", "-r", str(ROOT / "node_modules/ts-node/register/transpile-only"), str(ROOT / "src/cli.ts")],
    )
    server = ThreadingHTTPServer(("127.0.0.1", 0), Provider)
    server.calls = []
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base_url = f"http://127.0.0.1:{server.server_address[1]}"
    report = {}
    try:
        with tempfile.TemporaryDirectory(prefix="orion-print-saved-provider-") as scratch:
            temp = Path(scratch).resolve()
            project, foreign = temp / "project", temp / "foreign"
            project.mkdir()
            foreign.mkdir()
            profile = temp / "profile"
            profile.mkdir()
            env = {
                **os.environ,
                "ORION_CODE_CONFIG_DIR": str(profile),
                "ORION_CODE_DISABLE_ENV_FILES": "1",
                "TS_NODE_PROJECT": str(ROOT / "tsconfig.json"),
                "ORION_PRINT_FIXTURE_SAVED": "fixture-saved",
                "ORION_PRINT_FIXTURE_DEFAULT": "fixture-default",
                "NO_COLOR": "1",
                "FORCE_COLOR": "0",
            }

            config = {
                "schemaVersion": 1,
                "providers": [
                    dict(id=name, baseUrl=f"{base_url}/{name}/v1",
                         apiKey=f"$ORION_PRINT_FIXTURE_{name.upper()}", protocol="openai-completions")
                    for name in ("saved", "default")
                ],
                "models": [
                    dict(id=f"model-{name}", provider=name, model=f"wire-{name}")
                    for name in ("saved", "default")
                ],
            }

            def write_config(default, *, remove_saved=False, disable_saved=False, replace_saved=False):
                doc = {**config, "defaultModel": f"model-{default}"}
                if remove_saved or disable_saved or replace_saved:
                    doc["models"] = [
                        ({**model, "enabled": False} if model["provider"] == "saved" else model)
                        for model in doc["models"]
                        if not (remove_saved or replace_saved) or model["provider"] != "saved"
                    ]
                if replace_saved:
                    doc["models"].append(dict(id="model-saved-mirror", provider="default", model="wire-prefix"))
                (profile / "orion.yaml").write_text(json.dumps(doc))

            def run(label, prompt, *, resume=None, cwd=project, missing=None):
                run_env = env.copy()
                if missing:
                    run_env.pop(f"ORION_PRINT_FIXTURE_{missing.upper()}")
                offset = len(server.calls)
                extra = ["--resume", resume] if resume else []
                result = subprocess.run(
                    [*command, "-p", "--output-format", "jsonl", *extra, prompt],
                    cwd=cwd, env=run_env, stdin=subprocess.DEVNULL, capture_output=True,
                    text=True, timeout=22,
                )
                rows = helpers.result_records(result.stdout, result.returncode, result.returncode)
                report[label] = {
                    "exit": result.returncode, "reason": rows[-1]["reasonCode"],
                    "sessionId": rows[-1].get("sessionId"),
                    "content": [row["content"] for row in rows if row["type"] == "item.completed"],
                    "requests": server.calls[offset:],
                }
                return rows[-1].get("sessionId")

            write_config("saved")
            session_id = run("seed", SEED)
            assert session_id and report["seed"]["exit"] == 0
            write_config("default")
            run("missingDefault", "recall", resume=session_id, missing="default")
            run("healthyDefault", "recall", resume=session_id)
            run("missingSaved", "recall", resume=session_id, missing="saved")
            run("otherWorkspace", "recall", resume=session_id, cwd=foreign)
            run("newMissingDefault", "new request", missing="default")
            run("newHealthyDefault", "new request")
            write_config("default", remove_saved=True)
            run("removedSaved", "recall", resume=session_id)
            write_config("default", disable_saved=True)
            run("disabledSaved", "recall", resume=session_id)
            write_config("default", replace_saved=True)
            run("prefixOnly", "recall", resume=session_id)
    finally:
        server.shutdown()
        server.server_close()
    print(json.dumps(report, indent=2), flush=True)
    expected = {"route": "saved", "model": "wire-saved", "authMatched": True, "seedInHistory": True}
    for label in ("missingDefault", "healthyDefault"):
        case = report[label]
        assert case["exit"] == 0 and case["sessionId"] == session_id, (label, case)
        assert case["content"] == ["RESUME_RECALLED"] and case["requests"] == [expected], (label, case)
    for label in ("missingSaved", "otherWorkspace", "removedSaved", "disabledSaved", "prefixOnly"):
        case = report[label]
        assert case["exit"] == 1 and case["reason"] == "resume_failed" and not case["requests"], (label, case)
    assert report["newMissingDefault"]["exit"] == 1 and not report["newMissingDefault"]["requests"]
    assert report["newHealthyDefault"]["exit"] == 0 and report["newHealthyDefault"]["requests"] == [{
        "route": "default", "model": "wire-default", "authMatched": True, "seedInHistory": False,
    }]
    print("PRINT_RESUME_SAVED_PROVIDER_OK")


if __name__ == "__main__":
    main()
