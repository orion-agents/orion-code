# Publish the lagged process PID fixture atomically

During the combined verification of eight Runtime drafts, the Print JSONL test for a delayed process tail failed with `Timed out waiting for process fixture`. The upstream test on Orion main `dca84424b37e2092affc335459f67693f16635f3` observes the existence of a PID file written directly by another process. It can read the new file before the PID has been written. JavaScript converts the empty string to PID zero, which probes the caller's process group rather than the fixture process.

Reproduce with the existing process-tail test and a fixture-only delayed write. Publish the PID with a same-directory rename after writing its full contents. Keep all existing output, exit status, and process cleanup assertions. Test the official source and the candidate with the same injected pause, then repeat the original test and its Print suite without injection. No product runtime change is required.
