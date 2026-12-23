# Resume imported Orion sessions from their active compaction

Official Orion main ea930fb51ced9445b8d4360b75eeff986a92987c (v0.5.8) loads raw legacy messages for a first model turn after cutover and when recovering an interrupted first turn. The existing legacy reader already validates the active checkpoint and appends the transcript tail. Product runtime should use that reader for both imported-history entry points, with a single locked view of the source and no transcript rewrite.

Codex main a345e49f2a8887c510dc9dc86f7e2b80e11c0506 adds foreign-session checkpoint replay in c0b7c8fdf612027e34882661609362ea20bf42a6. Stable rust-v0.180.0 at cc8ab2ea5654c15673ca3095fee461c88429a0c3 already reconstructs native rollouts after a checkpoint. Orion's scope is its existing session format. [Codex import change](https://github.com/openai/codex/commit/c0b7c8fdf612027e34882661609362ea20bf42a6)

- Keep native Thread checkpoints and TurnCommits authoritative. Reuse legacy checkpoint validation and tool grouping when there is no authoritative Thread history.
- Seed two legacy checkpoints and a subsequent exchange. Through real ACP, resume, verify the next model request contains the most recent summary and subsequent messages once, reopen the session, and verify the new TurnCommit sustains that context. Check older messages remain in the transcript.
- Run the Product, session-storage and Thread recovery regression suites. Build and run the established Harness, ACP and TUI acceptance fixtures.
