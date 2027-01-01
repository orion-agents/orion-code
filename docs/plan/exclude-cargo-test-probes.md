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
