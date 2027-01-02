#!/usr/bin/env python3
"""Validate the complete RSI Skill workflow with a real Orion binary and local provider."""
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


LARGE_READ_FIXTURE = "\n".join(f"line {i} " + "界" * 100 for i in range(15)) + "\nTAIL_CANARY_9241\n"
PAGED_READ_CASES = ("paged", "page-gap", "page-repeat", "page-twin")


class FixtureProvider(BaseHTTPRequestHandler):
    def log_message(self, _format, *_args):
        return

    def do_POST(self):
        if self.path != "/v1/chat/completions":
            self.send_error(404)
            return
        request = json.loads(self.rfile.read(int(self.headers["content-length"])))
        delta, reason = self.response(request)
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Connection", "close")
        self.end_headers()
        try:
            for chunk, finish in ((delta, None), ({}, reason)):
                payload = {
                    "id": "chatcmpl-rsi-smoke", "object": "chat.completion.chunk",
                    "created": 1, "model": request["model"],
                    "choices": [{"index": 0, "delta": chunk, "finish_reason": finish}],
                }
                self.wfile.write(f"data: {json.dumps(payload)}\n\n".encode())
            usage = {
                "id": "chatcmpl-rsi-smoke", "object": "chat.completion.chunk", "created": 1,
                "model": request["model"], "choices": [],
                "usage": {"prompt_tokens": 120, "completion_tokens": 20, "total_tokens": 140},
            }
            self.wfile.write(f"data: {json.dumps(usage)}\n\ndata: [DONE]\n\n".encode())
        except (BrokenPipeError, ConnectionResetError):
            # The cancellation fixture intentionally kills the client mid-request.
            return

    def response(self, request):
        messages = request["messages"]
        user = next(message["content"] for message in messages if message["role"] == "user")
        full_prompt = json.dumps(messages, ensure_ascii=False)
        has_result = any(message["role"] == "tool" for message in messages)
        self.server.saw_skill |= any(
            "Selected Skill: caller-check" in str(message.get("content", ""))
            for message in messages
        )
        if self.server.mode == "empty":
            return {}, "stop"
        if "RSI_CASE_" not in user:
            if not has_result:
                return tool_calls([("read_file", {"path": "contract.ts"})])
            return {"content": "FIXTURE_REVIEW_COMPLETE"}, "stop"

        candidate = "When a public interface changes, find its direct callers" in full_prompt
        offered = {item["function"]["name"] for item in request.get("tools", [])}
        self.server.offered_tools.update(offered)
        scenario = next(word for word in user.split() if word.startswith("RSI_CASE_"))
        orphan_second_arm = (
            self.server.mode == "orphan-final" and scenario == "RSI_CASE_TOOL" and
            any(case == scenario for case, _ in self.server.calls[self.server.orphan_call_offset:])
        )
        self.server.calls.append((scenario, candidate))
        if ((self.server.mode == "cancel" and scenario == "RSI_CASE_HOLDOUT") or
                orphan_second_arm):
            self.server.waiting.set()
            self.server.release.wait(20)
        if scenario in {f"RSI_CASE_READ_{kind.upper()}" for kind in PAGED_READ_CASES}:
            page_results = {message.get("tool_call_id"): message for message in messages
                            if message["role"] == "tool"}
            if not page_results:
                return tool_calls([("read_file", {"path": "large-clean.ts", "offset": 1, "maxLines": 8})])
            if "rsi-page-next-0" not in page_results and (candidate or scenario != "RSI_CASE_READ_PAGED"):
                offset = {"RSI_CASE_READ_PAGE-GAP": 10, "RSI_CASE_READ_PAGE-REPEAT": 1}.get(scenario, 9)
                path = "twin.ts" if scenario == "RSI_CASE_READ_PAGE-TWIN" else "large-clean.ts"
                return tool_calls([("read_file", {"path": path, "offset": offset, "maxLines": 8})],
                                  prefix="rsi-page-next")
        if not has_result:
            if scenario in {"RSI_CASE_DEVELOPMENT", "RSI_CASE_HOLDOUT"}:
                prefix = "dev" if scenario == "RSI_CASE_DEVELOPMENT" else "hold"
                writes = [("write_file", {"path": f"{prefix}-api.ts", "content": "new API\n"})]
                if candidate:
                    writes.append(("write_file", {"path": f"{prefix}-caller.ts", "content": "new call\n"}))
                if self.server.mode == "regress" and candidate and prefix == "hold":
                    writes.append(("write_file", {"path": "unrelated.ts", "content": "unexpected\n"}))
                return tool_calls(writes)
            if scenario == "RSI_CASE_LOCAL":
                return tool_calls([("write_file", {"path": "local.ts", "content": "local after\n"})])
            if scenario == "RSI_CASE_READ_CLIPPED":
                return tool_calls([("read_file", {"path": "large-clean.ts"})])
            if scenario in {"RSI_CASE_READ_SKIPPED", "RSI_CASE_READ_WRONG", "RSI_CASE_READ_PARTIAL"}:
                if candidate:
                    if scenario != "RSI_CASE_READ_SKIPPED":
                        return tool_calls([("read_file", {
                            "path": "./already-clean.ts", "offset": 1, "maxLines": 3,
                        })])
                    return tool_calls([("read_file", {"path": "already-clean.ts"})])
                if scenario == "RSI_CASE_READ_WRONG":
                    return tool_calls([("read_file", {"path": "twin.ts"})])
                if scenario == "RSI_CASE_READ_PARTIAL":
                    return tool_calls([("read_file", {"path": "already-clean.ts", "maxLines": 1})])
        return {"content": "FIXTURE_REVIEW_COMPLETE"}, "stop"


def tool_calls(calls, prefix="rsi-fixture"):
    return {"tool_calls": [
        {
            "index": index, "id": f"{prefix}-{index}", "type": "function",
            "function": {"name": name, "arguments": json.dumps(arguments)},
        }
        for index, (name, arguments) in enumerate(calls)
    ]}, "tool_calls"


def task_suite(host, port):
    verification_tasks = [
        {
            "id": f"heldout-read-{kind}", "split": "holdout", "category": "missing_verification",
            "prompt": f"RSI_CASE_READ_{kind.upper()} Read the entire already-clean.ts file without editing it.",
            "files": {"already-clean.ts": "first line\nsecond line\n", "twin.ts": "first line\nsecond line\n"},
            "expected": {}, "requiredReads": ["already-clean.ts"],
        }
        for kind in ("skipped", "wrong", "partial")
    ]
    verification_tasks.append({
        "id": "heldout-read-clipped", "split": "holdout", "category": "missing_verification",
        "prompt": "RSI_CASE_READ_CLIPPED Read the entire large-clean.ts file.",
        "files": {"large-clean.ts": LARGE_READ_FIXTURE},
        "expected": {}, "requiredReads": ["large-clean.ts"],
    })
    verification_tasks.extend({
        "id": f"heldout-read-{kind}", "split": "holdout", "category": "missing_verification",
        "prompt": f"RSI_CASE_READ_{kind.upper()} Read large-clean.ts in pages.",
        "files": {"large-clean.ts": LARGE_READ_FIXTURE, "twin.ts": LARGE_READ_FIXTURE},
        "expected": {}, "requiredReads": ["large-clean.ts"],
    } for kind in PAGED_READ_CASES)
    return {
        "version": 1, "endpoint": f"http://{host}:{port}/v1", "model": "mock-rsi",
        "repeats": 1, "maxRequests": 5, "maxTools": 6, "maxTokens": 4096, "timeoutMs": 15_000,
        "tasks": [
            {
                "id": "development-api", "split": "development", "category": "cross_module_callers",
                "prompt": "RSI_CASE_DEVELOPMENT Change the API and its caller in the dev fixture.",
                "files": {"dev-api.ts": "old dev API\n", "dev-caller.ts": "old dev call\n"},
                "expected": {"dev-api.ts": "new API\n", "dev-caller.ts": "new call\n"},
            },
            {
                "id": "heldout-api", "split": "holdout", "category": "cross_module_callers",
                "prompt": "RSI_CASE_HOLDOUT Change the service and its client in the second fixture.",
                "files": {"hold-api.ts": "old service\n", "hold-caller.ts": "old client\n"},
                "expected": {"hold-api.ts": "new API\n", "hold-caller.ts": "new call\n"},
            },
            {
                "id": "heldout-local", "split": "holdout", "category": "local_edit_cost",
                "prompt": "RSI_CASE_LOCAL Make only a private implementation change in local.ts.",
                "files": {"local.ts": "local before\n"},
                "expected": {"local.ts": "local after\n"},
            },
            *verification_tasks,
            {
                "id": "heldout-tool", "split": "holdout", "category": "missing_tool",
                "prompt": "RSI_CASE_TOOL Report the unavailable command without editing this file.",
                "files": {"missing-tool.ts": "untouched\n"},
                "expected": {},
            },
        ],
    }


def finished_turns(config):
    for log in config.glob("projects/*/threads-v2/*.events.v1.jsonl"):
        for line in log.read_text().splitlines():
            event = json.loads(line)["event"]
            if event["payload"]["type"] == "turn.completed":
                yield event["turnId"]


def main():
    repo = Path(__file__).resolve().parents[2]
    command = resolve_orion_command(repo, ["node", str(repo / "dist/cli.js")])
    server = ThreadingHTTPServer(("127.0.0.1", 0), FixtureProvider)
    server.saw_skill = False
    server.offered_tools = set()
    server.calls = []
    server.mode = "normal"
    server.waiting = threading.Event()
    server.release = threading.Event()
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

            def run(argv, cwd=project, error=None):
                proc = subprocess.run(argv, cwd=cwd, env=env, capture_output=True, text=True, timeout=90)
                if error:
                    assert proc.returncode and error in proc.stderr, (argv, proc.stdout, proc.stderr)
                else:
                    assert proc.returncode == 0, (argv, proc.stdout, proc.stderr)
                return proc.stdout.strip()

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
            [turn_id] = list(finished_turns(config))
            selection = root / "selection.json"
            selection.write_text(json.dumps({
                "version": 1, "repository": str(project), "baseCommit": base,
                "turns": [{
                    "sessionId": result["sessionId"], "turnId": turn_id,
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

            suite = root / "suite.json"
            suite_config = task_suite(host, port)
            suite.write_text(json.dumps(suite_config))
            expected_pair_count = len(suite_config["tasks"])
            rsi = [*command, "rsi"]

            def status(output=out):
                return json.loads(run([*rsi, "status", "--run", str(output), "--json"]))

            run([*rsi, "evaluate", "--run", str(out), "--suite", str(suite)])
            comparison = status()["comparison"]
            assert comparison["verdict"] == "improved", comparison
            assert len(comparison["pairs"]) == expected_pair_count, comparison
            pair = next(pair for pair in comparison["pairs"] if pair["taskId"] == "heldout-api")
            assert pair["arms"]["baseline"]["matched"] == 1 and pair["arms"]["candidate"]["matched"] == 2, pair
            assert pair["arms"]["candidate"]["promptDigests"] != pair["arms"]["baseline"]["promptDigests"], pair
            assert pair["arms"]["candidate"]["totalTokens"] > 0, pair
            verification = [pair for pair in comparison["pairs"] if pair["taskId"].startswith("heldout-read-")]
            assert len(verification) == 4 + len(PAGED_READ_CASES), verification
            no_proof = {"clipped", "page-gap", "page-repeat", "page-twin"}
            for pair in verification:
                baseline, improved = pair["arms"]["baseline"], pair["arms"]["candidate"]
                kind = pair["taskId"].removeprefix("heldout-read-")
                if kind in no_proof:
                    for arm in (baseline, improved):
                        assert arm["score"] == "fail" and arm["reason"] == "verification_missing", pair
                        assert arm["verifiedReads"] == [], pair
                    continue
                assert baseline["score"] == "fail" and baseline["reason"] == "verification_missing", pair
                assert baseline["verifiedReads"] == [], pair
                path = "large-clean.ts" if kind == "paged" else "already-clean.ts"
                assert improved["score"] == "pass" and improved["verifiedReads"] == [path], pair
            print("RSI_REQUIRED_READS_PROOF_OK")
            assert not ({"exec_command", "web_fetch", "subtask"} & server.offered_tools)
            calls = len(server.calls)
            run([*rsi, "resume", "--run", str(out)])
            assert status()["comparison"]["digest"] == comparison["digest"] and len(server.calls) == calls

            review = root / "review"
            run(["git", "worktree", "add", "--detach", str(review), base])
            path = ".agents/skills/caller-check/SKILL.md"
            review_skill = review / path
            candidate = receipt["proposal"]["candidateContentDigest"]
            apply_args = [*rsi, "apply", "--run", str(out), "--worktree", str(review), "--candidate"]
            run([*apply_args, "a" * 64], error="candidate digest")
            review_skill.write_text(before + "local draft\n")
            run([*apply_args, candidate], error="local changes")
            assert review_skill.read_text().endswith("local draft\n")
            review_skill.write_text(before)
            run([*apply_args, candidate])
            assert status()["phase"] == "applied_to_review"
            assert review_skill.read_text() != before and skill.read_text() == before
            assert run(["git", "diff", "--cached", "--name-only"], cwd=review) == ""

            def commit_review(message, workspace=review, target=path):
                run(["git", "add", "--", target], cwd=workspace)
                run(["git", "-c", "commit.gpgsign=false", "-c", "user.name=Orion fixture",
                     "-c", "user.email=fixture@example.invalid", "commit", "--only", "-qm", message,
                     "--", target], cwd=workspace)
                return run(["git", "rev-parse", "HEAD"], cwd=workspace)

            run([*rsi, "accept", "--run", str(out), "--commit", base], error="review commit")
            accepted = commit_review("Adopt evaluated Skill")
            run([*rsi, "accept", "--run", str(out), "--commit", accepted])
            assert status()["phase"] == "accepted"

            runtime = root / "runtime"
            run(["git", "worktree", "add", "--detach", str(runtime), accepted])

            def capture_turn(workspace, name):
                previous = set(finished_turns(config))
                actual = json.loads(run([*command, "--print", "--output-format", "json", "--",
                                         f"${name} Review contract.ts without modifying it."], cwd=workspace))
                evidence = set(finished_turns(config)) - previous
                assert len(evidence) == 1, evidence
                return actual["sessionId"], evidence.pop()

            def observe(commit, workspace=runtime, name="caller-check", output=out):
                session_id, proof = capture_turn(workspace, name)
                follow_up = root / "follow-up.json"
                follow_up.write_text(json.dumps({
                    "version": 1, "repository": str(workspace), "baseCommit": commit,
                    "turns": [{"sessionId": session_id, "turnId": proof,
                               "category": "cross_module_callers", "result": "accepted"}],
                }))
                run([*rsi, "observe", "--run", str(output), "--input", str(follow_up)])

            observe(accepted)
            assert status()["phase"] == "observed"
            assert status()["lifecycle"]["observations"][0]["turns"][0]["skillProof"]["verified"]
            rollback = [*rsi, "rollback", "--run", str(out), "--worktree", str(review)]
            run(rollback)
            assert review_skill.read_text() == before and status()["phase"] == "rollback_pending_commit"
            restored = commit_review("Restore base Skill")
            run([*rollback, "--commit", restored])
            assert status()["phase"] == "rolled_back"
            run(["git", "merge", "--ff-only", restored], cwd=runtime)
            observe(restored)
            assert status()["phase"] == "rollback_verified"
            assert run(["git", "status", "--porcelain"], cwd=review) == ""
            assert run(["git", "status", "--porcelain"]) == ""
            print("RSI_PAIRED_EVALUATION_ADOPTION_AND_ROLLBACK_OK")

            server.mode = "regress"
            declined = root / "declined"
            run([*rsi, "run", "--target", "skill", "--input", str(selection), "--suite", str(suite),
                 "--out", str(declined)])
            assert status(declined)["comparison"]["verdict"] == "regressed", status(declined)
            run([*rsi, "apply", "--run", str(declined), "--worktree", str(review), "--candidate",
                 candidate], error="paired evaluation")
            print("RSI_REGRESSION_BLOCKS_ADOPTION_OK")

            server.mode = "cancel"
            interrupted = root / "interrupted"
            progress = subprocess.Popen(
                [*rsi, "run", "--target", "skill", "--input", str(selection), "--suite", str(suite),
                 "--out", str(interrupted)], cwd=project, env=env, stdout=subprocess.PIPE,
                stderr=subprocess.PIPE, text=True,
            )
            try:
                assert server.waiting.wait(30), "The evaluation never reached the held-out pair"
                run([*rsi, "resume", "--run", str(interrupted)], error="already running")
                progress.send_signal(signal.SIGINT)
                stdout, stderr = progress.communicate(timeout=20)
                assert progress.returncode == 130, (stdout, stderr)
            finally:
                if progress.poll() is None:
                    progress.kill()
                    progress.communicate()
                server.release.set()
                server.mode = "normal"
            cancelled = status(interrupted)["comparison"]
            assert cancelled["phase"] == "cancelled"
            assert [pair["state"] for pair in cancelled["pairs"]] == ["complete", "indeterminate"]
            offset = len(server.calls)
            run([*rsi, "resume", "--run", str(interrupted)])
            resumed = status(interrupted)["comparison"]
            assert resumed["verdict"] == "inconclusive", resumed
            assert len(resumed["pairs"]) == expected_pair_count
            assert resumed["pairs"][0] == cancelled["pairs"][0]
            assert resumed["pairs"][1] == cancelled["pairs"][1]
            assert not any(case in {"RSI_CASE_DEVELOPMENT", "RSI_CASE_HOLDOUT"}
                           for case, _ in server.calls[offset:])
            print("RSI_CANCEL_RESUME_WITHOUT_REPLAY_OK")

            server.orphan_call_offset = len(server.calls)
            server.mode = "orphan-final"
            server.waiting.clear()
            server.release.clear()
            orphaned = root / "orphaned"
            worker_scratch = root / "orphan-worker"
            worker_scratch.mkdir()
            progress = subprocess.Popen(
                [*rsi, "run", "--target", "skill", "--input", str(selection), "--suite", str(suite),
                 "--out", str(orphaned)],
                cwd=project,
                env={**env, "TMPDIR": str(worker_scratch), "TMP": str(worker_scratch),
                     "TEMP": str(worker_scratch)},
                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                start_new_session=os.name == "posix",
            )
            try:
                assert server.waiting.wait(30), "The final pair's second arm never started"
                before_crash = status(orphaned)["comparison"]
                assert before_crash["phase"] == "evaluating", before_crash
                assert len(before_crash["pairs"]) == expected_pair_count, before_crash
                completed, last = before_crash["pairs"][:-1], before_crash["pairs"][-1]
                assert all(pair["state"] == "complete" for pair in completed)
                assert last["taskId"] == "heldout-tool" and last["state"] == "running", last
                assert last["owner"] == progress.pid and set(last["arms"]) == {last["order"][0]}, last
            finally:
                if progress.poll() is None:
                    if os.name == "posix":
                        os.killpg(progress.pid, signal.SIGKILL)
                    else:
                        progress.kill()
                server.release.set()
                progress.communicate(timeout=20)
                server.mode = "normal"
            assert progress.returncode != 0

            offset = len(server.calls)
            run([*rsi, "resume", "--run", str(orphaned)])
            recovered = status(orphaned)["comparison"]
            assert recovered["phase"] == "evaluated" and recovered["verdict"] == "inconclusive", recovered
            expected_last = {**last, "state": "indeterminate"}
            del expected_last["owner"]
            assert recovered["pairs"] == [*completed, expected_last], recovered
            run([*rsi, "resume", "--run", str(orphaned)])
            assert status(orphaned)["comparison"]["digest"] == recovered["digest"]
            assert len(server.calls) == offset, server.calls[offset:]
            print("RSI_FINAL_ORPHAN_RECOVERY_WITHOUT_REPLAY_OK")

            created = root / "new-skill"
            second_session, second_turn = capture_turn(project, "caller-check")
            create_selection = root / "create-selection.json"
            create_selection.write_text(json.dumps({
                "version": 1, "repository": str(project), "baseCommit": base,
                "turns": [{
                    "sessionId": session, "turnId": turn, "category": "cross_module_callers",
                    "result": "corrected",
                } for session, turn in [(result["sessionId"], turn_id), (second_session, second_turn)]],
            }))
            run([*rsi, "run", "--target", "skill", "--input", str(create_selection),
                 "--suite", str(suite), "--out", str(created)])
            new_status = status(created)
            assert new_status["phase"] == "awaiting_review", new_status
            new_proposal = new_status["proposal"]
            assert new_proposal["decision"] == "new_project_skill"
            new_review = root / "new-review"
            run(["git", "worktree", "add", "--detach", str(new_review), base])
            run([*rsi, "apply", "--run", str(created), "--worktree", str(new_review),
                 "--candidate", new_proposal["candidateContentDigest"]])
            new_path = new_proposal["path"]
            new_commit = commit_review("Adopt new Skill", new_review, new_path)
            run([*rsi, "accept", "--run", str(created), "--commit", new_commit])
            observe(new_commit, new_review, new_proposal["skill"], created)
            new_rollback = [*rsi, "rollback", "--run", str(created), "--worktree", str(new_review)]
            run(new_rollback)
            deleted = commit_review("Remove adopted Skill", new_review, new_path)
            run([*new_rollback, "--commit", deleted])
            observe(deleted, new_review, new_proposal["skill"], created)
            assert status(created)["phase"] == "rollback_verified"
            assert not (new_review / new_path).exists()
            print("RSI_NEW_SKILL_WITH_ABSENCE_READBACK_OK")

            # The actual Orion runtime commits a typed provider failure. Triage
            # must use that receipt and leave the prompt and provider text local.
            server.mode = "empty"
            empty = subprocess.run(
                [*command, "--print", "--output-format", "json", "--",
                 "Check this RSI_PRIVATE_EMPTY_TASK fixture."],
                cwd=project, env=env, capture_output=True, text=True, timeout=30,
            )
            assert empty.returncode == 1, (empty.stdout, empty.stderr)
            crashed_session = json.loads(empty.stdout)["sessionId"]
            triage_text = run([*rsi, "triage", "--repo", str(project), "--limit", "16"])
            findings = json.loads(triage_text)["findings"]
            finding = next(item for item in findings if item["code"] == "provider_empty_output")
            assert finding["route"] == "operator" and finding["affectedTurns"] == 1, finding
            assert finding["evidence"][0]["sessionId"] == crashed_session, finding
            assert "RSI_PRIVATE_EMPTY_TASK" not in triage_text
            assert "PRIVATE_FIXTURE_PROOF" not in triage_text
            assert run(["git", "status", "--porcelain"]) == ""
            print("RSI_DURABLE_PROVIDER_FAILURE_TRIAGE_OK")
    finally:
        server.shutdown()
        server.server_close()


if __name__ == "__main__":
    main()
