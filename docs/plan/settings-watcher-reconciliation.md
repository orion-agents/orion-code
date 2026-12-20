# Settings watcher reconciliation

Orion main `7f8e52b836d50aa0b9ef6d5292e1cb8621351417` dropped 7 of 48 first in-place saves and 12 of 24 first atomic saves on macOS with Node 22.22.3. The files were readable from their new revisions. The native directory watch delivered no event. All 16 saves delayed by 100 ms reached the watcher.

Codex routes native events through its subscription loop and keeps that loop running after individual watch errors. Verified at official main `ad154261c00d36014c6224c2ccedfca0832681e0` and stable `0.178.0` at `1009efd55b938f3e7c7e04d2ca19e4e54b2d389d`. [Stable watcher source](https://github.com/openai/codex/blob/1009efd55b938f3e7c7e04d2ca19e4e54b2d389d/codex-rs/file-watcher/src/lib.rs#L678-L704)

- Keep the debounced native path for quick delivery. Check the settings file's metadata once per second while subscribed to detect a settled change when a native event is lost. Stop the check with the final unsubscribe or runtime shutdown and let the timer release the process naturally.
- Use the existing revision and strict read path for both routes. A content revision emits one notification. An invalid edit retains the last-good settings. Writes made by the repository already record their revision.
- Verify fallback delivery with native events deliberately suppressed, then repeat the real in-place and atomic saves on the same baseline and candidate. Exercise legal changes, invalid content, deletion, and an unsignalled external save in the running product runtime. Verify that the next model request uses the new default, after the background change has been observed.

On the same machine the candidate delivered all 92 test sequences. The slowest first save was observed in 1,003 ms. With native callbacks suppressed, the baseline Runtime still had its old model after 2.4 seconds. The candidate applied the new model in 844 ms while idle and sent the next request to that model through a local fixture Provider.
