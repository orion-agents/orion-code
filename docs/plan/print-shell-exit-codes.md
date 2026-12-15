# Report ordinary command exit codes in Print JSONL

An automation client can see that `exec_command` failed, but ordinary shell invocations lose
their exit code when Print projects the durable tool receipt. The existing projection requires
a live-process UUID. This makes an ordinary command exit hard to distinguish from a timeout
or a failure before launch. Codex exposes a command-level exit code in its JSONL event.
[Codex main](https://github.com/openai/codex/blob/97ba28085d5d3184efa290dc2f91782b139fd3a4/codex-rs/exec/src/event_processor_with_jsonl_output.rs#L180-L199)
· [Codex 0.177.4](https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/exec/src/exec_events.rs#L164-L171)

Use official Orion `main@6f0dd734031fabd3bd0ee86c76a6b2c83c0ee9b1` as the baseline.
Store the child process code at the one-shot execution boundary and add it to `tool.finished`
after the existing durable receipt validation. A normal shell exit of zero carries zero.
Timeout and pre-execution receipts have no observed ordinary child exit code. Managed process
receipts continue to use the existing lifecycle projection.

Run the actual Print JSONL CLI against a local scripted Provider. Use one tool invocation
per case and real child processes yielding 0, 7, or a timeout. Confirm each tool status and
optional code, and confirm the final Print result continues to describe the assistant turn.
Check that blocked commands and non-shell tools have no command exit code, then run the
existing interactive process and tool receipt regressions.
