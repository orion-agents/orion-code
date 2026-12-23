# Bound provider stalls that send empty SSE events

## Evidence and scope

Orion baseline is official main `ea930fb51ced9445b8d4360b75eeff986a92987c` (v0.5.8). Its Chat Completions reader refreshes the existing inactivity budget for every SSE event. A gateway can keep the turn open indefinitely with decoded pings, empty choices or role-only deltas. Refresh the budget on generation progress while retaining normal chunk delivery and diagnostics.

Codex official main `52baeae2e1fde193e0f879f33ba5c5e39d385686` and stable `rust-v0.180.0@cc8ab2ea5654c15673ca3095fee461c88429a0c3` use a typed streaming timeout and explicitly end on `response.completed`. Codex's Responses SSE timeout is per event. Chat Completions metadata and finish markers require their own treatment. [Codex stable SSE reader](https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/codex-api/src/sse/responses.rs#L633-L741)

## Implementation and acceptance

- Refresh the existing provider inactivity budget on text, reasoning, tool fragments or completion signals. Preserve metadata, usage, named errors and explicit end marker handling.
- With the same loopback provider, emit JSON heartbeat frames before output and after a partial reply. Check that the old CLI stalls, the candidate closes the stale connection and requests another response once, and a replayed prefix is shown exactly once.
- Verify long healthy streams with reasoning and fragmented tool calls, explicit cancellation, and existing streaming failure classification. Run project Harness, ACP and TUI acceptance and full tests.
