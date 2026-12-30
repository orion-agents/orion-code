# Limit receipt collection to the active turn

## Problem

`ThreadTurnCommitJournalV1` traverses every durable event on every commit, even
though the commit only binds receipts for the active turn. With a warm session
this repeats page allocation, event filtering and log-lock operations as the
history grows.

Codex main `cfbdbdcc4a6308425c91e70d30fca332f1bdd530` and stable
`rust-v0.180.0@cc8ab2ea5654c15673ca3095fee461c88429a0c3` use a recorder that
persists incremental batches and flushes pending items. Orion already projects
each turn's durable starting sequence and can restrict the receipt lookup to
that turn while retaining its verified journal and atomic append.

## Change and acceptance

- Start receipt pagination immediately after the active turn's durable start.
  Retain the turn ID check, receipt order, log verification and terminal commit.
- Compare baseline and candidate when an older turn has populated several
  journal pages. Verify all three receipt lists across several current pages
  and retry the commit. Run the same ACP fixture using the built binaries.
- Count visited events independently of timing. Measure commit latency on the
  same verified log to determine whether the optimization merits a PR. First
  cold log verification and other journal consumers are outside this change.
