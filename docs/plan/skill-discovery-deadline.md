# Bound slow filesystem Skill discovery

Orion official main `ea930fb51ced9445b8d4360b75eeff986a92987c` (v0.5.8) waits in prompt assembly for every Skill root. An unresponsive filesystem lookup prevents any request from reaching the model and cancellation does not reach this wait.

Codex main `e31a5d863f20a2ea185c74647152fb5009271570` adds discovery I/O deadlines in `49f90c0444d93352a54c69bc9c0537495ca58a3c`. Stable `rust-v0.180.0@cc8ab2ea5654c15673ca3095fee461c88429a0c3` already limits walk size and records incomplete discovery. Orion will retain its existing bounded scan and deterministic descriptor ordering and add a time budget for each root. [Codex discovery change](https://github.com/openai/codex/commit/49f90c0444d93352a54c69bc9c0537495ca58a3c)

- Return an incomplete observation when a root misses the five-second discovery deadline and continue with healthy roots. Exclude the timed-out root from watcher registration for that observation and retry discovery during the next catalog scan.
- Pass turn cancellation into discovery. A cancelled scan must not replace records or watchers. Do not assume native filesystem calls can be forcibly interrupted. An operation that returns after the deadline must not publish stale results.
- Run a real Print CLI and ACP against a loopback Provider with a delayed filesystem call for one temporary directory. Compare first request, healthy skill context, cancellation and a follow-up with the pinned baseline. Cover observation completeness, late I/O and recovery with focused tests.
