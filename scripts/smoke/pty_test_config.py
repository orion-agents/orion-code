"""Shared isolated Orion configuration for PTY smoke tests."""

from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess


def write_mock_orion_config(
    config_dir: str | Path,
    *,
    base_url: str,
    model: str,
    tool_confirmation: str = "allow",
) -> None:
    """Write a current-format config backed by the smoke test's mock server."""
    root = Path(config_dir)
    root.mkdir(parents=True, exist_ok=True)
    payload = {
        "schemaVersion": 1,
        "providers": [
            {
                "id": "pty-mock-provider",
                "baseUrl": base_url,
                "apiKey": "$ORION_CODE_API_KEY",
                "protocol": "openai-completions",
            }
        ],
        "models": [
            {
                "id": model,
                "provider": "pty-mock-provider",
                "model": model,
            }
        ],
        "defaultModel": model,
        "toolConfirmation": tool_confirmation,
    }
    (root / "orion.yaml").write_text(json.dumps(payload), encoding="utf-8")  # YAML superset


def set_mock_tool_confirmation(config_dir: str | Path, policy: str) -> None:
    """Edit the live YAML fixture without discarding CLI-written profile fields."""
    if policy not in {"ask", "allow", "deny"}:
        raise ValueError("Unsupported fixture permission policy")
    # Use the runner's existing JS dependency, not an optional Python YAML package.
    # CLI startup may have canonicalized the initial JSON-compatible YAML already.
    subprocess.run(
        [
            os.environ.get("ORION_PTY_NODE", "node"),
            "-e",
            "const fs=require('fs');const yaml=require('js-yaml');"
            "const path=process.argv[1];"
            "const config=yaml.load(fs.readFileSync(path,'utf8'),{schema:yaml.CORE_SCHEMA});"
            "config.toolConfirmation=process.argv[2];"
            "fs.writeFileSync(path,yaml.dump(config,{noRefs:true}),{mode:0o600});",
            str(Path(config_dir) / "orion.yaml"),
            policy,
        ],
        cwd=Path(__file__).resolve().parents[2],
        check=True,
        capture_output=True,
        text=True,
        timeout=10,
    )
