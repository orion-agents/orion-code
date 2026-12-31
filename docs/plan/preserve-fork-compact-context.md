# Preserve compacted context when forking a session

A completed parent turn can contain a compacted summary as the only copy
of older conversation context. The fork strips synthetic compaction
messages and currently discards that context with the parent's execution
state. This affects the workflow in #424 after the parent completes a turn
using compacted history.

Carry the latest verified summary and its acknowledgement as historical
context. Recognize only the established summary pair and label it as
background from the source session. Keep the fork boundary at the latest
verified completed turn. Continue excluding parent tool protocol, active
Goal records, approvals and interrupted turns. Preserve a single summary
when a fork is itself forked.

Compare the built baseline and candidate in a real TUI. Use a fixed
provider to create multiple completed turns, compact them, complete a new
parent turn and fork the session. Verify the child receives the compacted
fact after fork and restart. Check that the source is unaffected and the
fork itself causes no provider request. Run the existing fork and recovery
regressions. Codex's explicit captured model-context boundary provides a
reference for retaining meaningful compacted context across a fork.
