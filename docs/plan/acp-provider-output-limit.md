# ACP reports provider output limits

The Orion query loop preserves partial assistant text when a provider ends generation with
`finish_reason: "length"`. The committed turn records `provider_output_limit`. The ACP adapter
currently returns a JSON-RPC internal error, which makes VS Code present the turn as failed.
ACP v1 defines `max_tokens` for a turn that reaches its token limit.
[ACP prompt turn](https://agentclientprotocol.com/protocol/v1/prompt-turn#stop-reasons)

Orion official main is `6f0dd734031fabd3bd0ee86c76a6b2c83c0ee9b1`. Codex preserves partial
output and the provider reason for incomplete responses at its Responses API boundary. The Orion
change applies that distinction at the ACP boundary, using the committed stop reason.
[Codex main](https://github.com/openai/codex/blob/ef213bf75f24a5aa9e48b555370fec0e85fe3afc/codex-rs/codex-api/src/sse/responses.rs#L488-L559)
· [Codex 0.177.4](https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/codex-api/src/sse/responses.rs#L480-L550)

Project a committed output limit as `max_tokens` with Orion's existing reason-code metadata.
Use the normal cancellation precedence and leave the runtime's committed outcome intact.

Run the packaged-compatible ACP stdio test with a loopback Provider that streams partial text
and a length stop. Check the partial text arrives exactly once, the response returns
`max_tokens`, and the next prompt in the same session succeeds and sees the partial text.
Run the existing cancellation, provider failure, tool, and history tests. Run the project ACP
fixture to verify the normal editor-facing entry point.
