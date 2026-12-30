# Index durable capability receipts by identity

## Motivation

Before each model step, the capability journal traverses every stored event
to distinguish a new receipt from a retry or a conflict. This work grows with
session length and repeats on every model request. Codex main and stable
rust-v0.180.0 provide the incremental recorder reference. The Orion journal
also needs the original facts to prove that an exact retry matches.

## Design

Build a process-local lookup lazily from the already verified event scan.
Keep every snapshot and capability receipt associated with the step or
receipt identity, including multiple matches that signal a conflict. Extend
the lookup from newly durable appends. A changed log fingerprint replaces
the verified scan and its lookup. Read the matching events in sequence and
keep existing strict validation for the adjacent pair. Retain the current
durable log and projection formats.

## Verification

Reproduce the historical replay in official main, then compare an identical
long session and model-step workload using the built journal. Verify exact
retry, conflicting identities, a partial pair, a cold reader and an append
from another store. Exercise built ACP file tools and session reconnect with
a fixed provider and compare committed receipt counts. Run the project
regressions and confirm this change can land independently of PR #504.
