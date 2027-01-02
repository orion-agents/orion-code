# Stabilize command picker ranking coverage

The Node 26 job on draft #493 failed on a single 50 ms wall-clock assertion
for 200 descriptors. The work already computes a rank for every eligible
descriptor, then recomputes the rank to decide whether it matched.
The published 50 ms value describes a p95 target. [Failed CI job](https://github.com/orion-agents/orion-code/actions/runs/53195911235/job/164731736392)

Reuse the rank for filtering. Normalize each searchable field once per rank
calculation. Preserve match tiers, order, paging, and audience filtering.
Assert that the 200-descriptor case returns the expected item and reads each
description once for scoring plus the visible description read. Record
repeated built-code p95 measurements separately.

Codex stable partitions matches while visiting commands once and keeps
presentation order in each tier. Orion uses its existing rank tiers.
[Codex stable command popup](https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/tui/src/bottom_pane/command_popup.rs#L195-L229)

Build both versions from pinned commits. Use the same 200 descriptors, query,
paging and Node version to compare results and timings. Run focused view-model
tests, the project fixture, and full regression before review.
