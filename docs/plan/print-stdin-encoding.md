# Preserve piped Print input encoding

Orion currently reads piped prompts through Node's UTF-8 replacement decoder.
Invalid UTF-8 can reach the model as replacement characters. UTF-16 files
written with a byte-order mark can arrive as damaged text. An agent may
continue from the wrong prompt or workspace context.

Match the input boundary of the published Codex Exec CLI. Read pipe bytes,
decode UTF-8 strictly, and recognize UTF-8 and UTF-16 byte-order marks.
Reject malformed encodings and UTF-32 before Runtime creation, with an
actionable stderr diagnostic and Print JSONL failure reason. Keep existing
stdin-only and appended-context formatting and preserve multibyte text across
pipe chunks. [Codex Exec decoder](https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/exec/src/lib.rs#L2919-L2995)

Verify through the built Print CLI with the same fixture Provider and byte
inputs on both builds. Assert exact prompt text for accepted inputs,
nonzero status and zero model requests for rejected inputs, and unchanged
behavior for plain arguments and empty stdin. Cover byte splits in focused
tests and run the project fixture.
