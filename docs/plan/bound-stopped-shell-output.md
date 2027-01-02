# Bound shell output drain after interruption

An ordinary command and a retained process both await the child `close`
event after a timeout or cancellation. The child can exit while another
local process still holds a copy of stdout or stderr. A missing process
group also prevents the existing escalation timer from being armed.
This can keep the tool pending past its deadline or block turn cleanup.

Codex bounds its output-drain wait after local process exit. Orion will
keep its current process-group termination and allow output to drain during
the existing 500 ms termination grace. At the end of that grace, close any
remaining local pipes even if the target process was already gone. Preserve
captured output and the timeout or cancellation result. Mark the output
incomplete when a reader had to be closed before EOF.

Verify the same built Print CLI workflow on official main and the candidate
with a fixed provider and a disposable child that holds the pipes open for a
known duration. Cover ordinary timeout, retained process cancellation and
ordinary success. The interrupted tool should return during the grace window
plus scheduling overhead, preserve bytes already read, and keep the
existing timeout/cancellation status. Check ordinary output and stdin flow
with the existing Print shell smoke, and run the interruption regressions
and project fixtures.

[Codex stable bounded drain](https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/core/src/unified_exec/process_manager.rs#L1708-L1738)

## Keep drain status within the model's output budget

A large one-shot timeout may use the compact tool result path. Keep the
executor's timeout and incomplete-output flags alongside the text excerpt.
The existing process-handle path already projects incomplete output for
stopped retained processes. Verify both Print JSONL and the next Provider
request for small and compacted failures, plus a compacted success control.
Regression cases cover byte limits of 512, 2048, and 4096.
