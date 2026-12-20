#!/usr/bin/env python3
"""Create a real-tool history and manually compact it in the product TUI."""
import importlib.util
import json
import os
from pathlib import Path
import runpy
import sys
import time

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
spec = importlib.util.spec_from_file_location("context_seed_helpers", HERE / "goal-lifecycle-pty-smoke.py")
helper = importlib.util.module_from_spec(spec)
spec.loader.exec_module(helper)
screens = runpy.run_path(str(HERE / "tui-ui-pty-smoke.py"))


def events(profile):
    result = []
    for file in profile.rglob("*.events.v1.jsonl"):
        for line in file.read_text().splitlines():
            if line.strip():
                result.append(json.loads(line)["event"])
    return result


def main():
    task = json.loads(Path(sys.argv[1]).read_text())
    profile = Path(task["profile"])
    continuing = task.get("phase") == "continue"
    previous = {e["turnId"] for e in events(profile) if e["payload"]["type"] == "turn.committed"}
    process, master = helper.spawn_orion(HERE.parents[1], Path(task["workspace"]), profile, "tui")
    screens["set_window_size"](master, 28, 112)
    output = helper.PtyOutput(master, "tui")
    try:
        output.wait("ORION CODE | 猎户座", timeout=25)
        if continuing:
            mark = output.mark()
            helper.send(output, "/resume " + task["sessionId"])
            output.wait("Resumed session " + task["sessionId"][:8], start=mark, timeout=15)
        helper.send(output, task["prompt"])
        if continuing:
            deadline = time.monotonic() + task["timeoutSeconds"]
            commits = []
            while time.monotonic() < deadline:
                output.drain(0.05)
                commits = [e for e in events(profile) if e["payload"]["type"] == "turn.committed" and e["turnId"] not in previous]
                if commits:
                    break
            if not commits:
                os.write(master, b"\x1b")
                raise AssertionError("Evaluation host timeout awaiting continuation terminal")
            Path(task["receipt"]).write_text(json.dumps({
                "sessionId": task["sessionId"], "turnId": commits[-1]["turnId"],
                "terminal": commits[-1]["payload"]["data"].get("terminal"),
            }, indent=2) + "\n")
            helper.exit_interactively(process, output)
            print("CONTEXT_FACTS_LIVE_PTY_OK")
            return
        output.wait("CONTEXT_SEED_READY", timeout=45)
        # Resize a completed transcript before issuing the real compact command.
        screens["set_window_size"](master, 28, 76)
        output.drain(0.15)
        screens["set_window_size"](master, 28, 112)
        output.drain(0.15)
        helper.send(output, "/compact")
        deadline = time.monotonic() + 40
        compacted = []
        while time.monotonic() < deadline:
            output.drain(0.05)
            compacted = [e for e in events(profile) if e["payload"]["type"] == "compact.completed"]
            if compacted:
                break
        if not compacted:
            raise AssertionError("Manual /compact did not commit a durable compact event")
        session_id = helper.thread_id_from_log(profile)
        Path(task["receipt"]).write_text(json.dumps({
            "sessionId": session_id,
            "compactCount": len(compacted),
            "compactEvent": compacted[-1],
        }, indent=2) + "\n")
        helper.exit_interactively(process, output)
        print("CONTEXT_FACTS_SEED_PTY_OK")
    finally:
        output.drain(0)
        Path(task["screen"]).write_text("\n".join(output.screen.lines()) + "\n")
        if process.poll() is None:
            helper.stop_process(process, master)
        else:
            os.close(master)


if __name__ == "__main__":
    main()
