# Release provider request capacity during retry backoff

The workspace provider gate limits concurrent HTTP attempts. A failed attempt currently owns
its slot until its retry delay finishes. When all slots are occupied, a healthy session can
wait behind a request that is sleeping even though the HTTP attempt has already ended.

The Orion baseline is official `main@6f0dd734031fabd3bd0ee86c76a6b2c83c0ee9b1`. Codex
awaits an HTTP attempt, waits on Retry-After or backoff, then starts a new attempt.
[Codex main](https://github.com/openai/codex/blob/b0d9131e0e76883ce5fb22912fda87b00be0c73f/codex-rs/codex-client/src/retry.rs#L86-L120)
· [Codex 0.177.4](https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/codex-client/src/retry.rs#L85-L119)

Apply the existing provider-specific cooldown before releasing the completed attempt's lease.
Release the lease before the retry delay and acquire a new lease for the next attempt. Keep
the existing retry budget, fallback logic and concurrency limit.

Reproduce through two production Session runtimes sharing one workspace kernel and a loopback
HTTP Provider. Fill the other slots, return HTTP 503 with Retry-After to one Session, and verify
the second Session can finish while the first is still waiting. Use a deterministic 429 test to
verify an independent provider can start during the wait and that the rate-limited provider
only resumes after its cooldown.

## Retire cancellation listeners after backoff

Timer expiry resolves the delay while its cancel listener stays attached to the request's
signal. A long turn can use one signal for many provider calls. Recovered attempts leave one
listener each until that signal aborts or is collected.

Use one settlement path to remove the listener after either timer expiry or cancellation.
Run repeated 503-then-success responses over loopback HTTP through the workspace Runtime's
provider client with one signal. Measure registered listeners after every recovery and after
cancelling a pending delay. Verify that the cancelled request never retries.
[Codex current retry loop](https://github.com/openai/codex/blob/a1ff1703b360af16d2c905a7536ba9ba41500425/codex-rs/codex-client/src/retry.rs#L95-L116)

## Scope SDK cancellation to the provider attempt

The loopback probe attributes one remaining turn-signal listener per HTTP call to the OpenAI
SDK. Give the SDK a separate cancellation signal for each Orion attempt. Keep the connection
to the turn signal until the attempt finishes consuming its response, then remove that
connection on success or failure. Apply this at the SDK boundary for streaming, non-streaming
and background summary requests.

Repeat the twelve 503 recoveries and check the turn signal after each. Cancel separate calls
while waiting for response headers, after a streamed chunk, and during backoff. Check that the
HTTP connection closes without a retry when cancelled. Compare against the most recent
[Codex HTTP retry loop](https://github.com/openai/codex/blob/f80815276939fe3b81945deff0cda4fac7108ef5/codex-rs/codex-client/src/retry.rs#L86-L120)
and [stable 0.177.4](https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/codex-client/src/retry.rs#L86-L119).
