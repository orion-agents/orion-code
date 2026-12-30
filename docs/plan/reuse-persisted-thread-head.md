# Reuse the persisted verified thread head on warm reads

## Problem

Tool and turn processing frequently read the thread projection. Even when
the event log, projection and persisted head are current, a warm read
loads the projection file again, serializes the same head and performs an
atomic rewrite with file and directory sync. The file contains every event
ID, so this repeat work grows as a session ages.

Codex main and stable rust-v0.180.0 provide a durability reference. Empty
recorder batches return immediately and the writer flushes pending changes.
Orion can retain its own existing durability boundary and skip duplicate
checkpoint publications.

## Design and acceptance

Remember the on-disk identity after a verified head is successfully
published by this store. Reuse it only for that same in-memory head while
the log, projection and head file identities still match. A failed write,
an append, a replaced file or a missing file follows normal verification
and repair. Keep all existing cold-start, fsync and log integrity behavior.

Verify zero checkpoint rewrites on repeated stable projection reads, repair
of damaged and deleted files, and new writes on durable appends. Compare
same-machine storage cost for a large synthetic session and instrument
built ACP through file I/O and reconnect with a fixed-response provider.
