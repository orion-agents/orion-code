# Keep Cargo listing and benchmark-only runs out of test evidence

`cargo test -- --list` can exit successfully after listing tests. Libtest
also accepts benchmark-only mode through `cargo test -- --bench`. The
executor currently treats both successful Cargo commands as test passes.
That supplies stronger evidence than the shell actually observed.

Classify libtest's listing and benchmark-only options after Cargo's
argument delimiter. Preserve normal Cargo test evidence, including
explicit combined benchmark and test runs and flag-shaped values of libtest options. Keep the existing exclusion
for compile-only Cargo calls. Shell output and exit status still describe
the actual invocation.

Use real Cargo and a disposable Rust crate through the built Print CLI.
The crate's test bodies leave distinct markers when executed. Verify
listing, compile-only, benchmark-only, a successful and a failing test,
and combined mode. Check model-visible and persisted tool results. Add
regressions for direct and filtered shell calls.

- [Cargo test options](https://doc.rust-lang.org/cargo/commands/cargo-test.html#test-options)
- [libtest action and selection options](https://doc.rust-lang.org/rustc/tests/index.html#action-options)
- [Codex stable exec result](https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/core/src/unified_exec/process_manager.rs#L952-L969)

## Clarify a successful probe for the model

A local Qwen2.5 3B follow-up showed that removing a false test pass alone
still left room for a wrong final report. A controlled relay experiment
added an explicit non-execution diagnostic and corrected all four
listing and benchmark-only answers across two phrasings. In the
candidate, pass the explanation through the normal tool receipt as
`unverified` for a successful direct Cargo probe. Validate the final
wording in the built Print CLI and preserve independent verification of
actually executed tests.

## Report Cargo filters that match zero tests

Cargo may exit successfully when a test filter matches nothing. Treat a
complete direct Cargo stdout stream containing only zero-test libtest
reports as unverified. Keep the original exit code, skip new workspace
test evidence, and preserve the same result when replaying the durable
receipt. Match complete reports so that one empty target cannot override
another target that actually executed tests. Use the bounded retained stdout when the display preview is truncated. If
retention omitted bytes or the format is unfamiliar, use ordinary verification.

Verify with real Cargo in the built Print CLI. Compare model-visible receipt,
durable receipt, and projected workspace evidence for zero-match filters,
quiet output, colored output, multiple targets, a truncated result, and
passing and failing controls.
