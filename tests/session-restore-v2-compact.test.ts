/**
 * v0.4.0 M1 / #282 — a model-switch compact committed to the legacy
 * checkpoint sidecar must win over an older v2 TurnCommit on restore.
 *
 * The full issue reproduction drives a product runtime with a fixture LLM.
 * This test pins the storage-level contract it depends on: given a Thread
 * view and an active compact checkpoint created after that view's update,
 * loadSessionRestoreBundle returns the compacted model history.
 */
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { createContextUsageSnapshot } from '../src/services/model-context';
import {
  appendSessionMessage,
  commitSessionCompactCheckpoint,
  createSession,
  loadSessionRestoreBundle,
  prepareSessionCompactSourceReceipt,
} from '../src/services/session-storage';

function usage(used: number) {
  return createContextUsageSnapshot({
    modelId: 'fixture',
    usedTokens: used,
    source: 'estimated',
    outputReserveTokens: 4000,
  });
}

describe('v0.4.0 M1 — v2 restore honours a newer compact checkpoint', () => {
  let root: string;
  let previous: string | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'orion-v2-compact-restore-'));
    previous = process.env.ORION_CODE_CONFIG_DIR;
    process.env.ORION_CODE_CONFIG_DIR = root;
  });

  afterEach(() => {
    if (previous === undefined) delete process.env.ORION_CODE_CONFIG_DIR;
    else process.env.ORION_CODE_CONFIG_DIR = previous;
    rmSync(root, { recursive: true, force: true });
  });

  test('uses the compacted history when the checkpoint is newer than the Thread view', () => {
    const session = createSession(root, 'source');
    appendSessionMessage(session.id, { role: 'user', content: 'before compaction', timestamp: 1 });
    const receipt = prepareSessionCompactSourceReceipt(session.id);
    const checkpoint = commitSessionCompactCheckpoint({
      sessionId: session.id,
      mode: 'manual',
      modelId: 'target',
      sourceMessageCount: receipt.sourceMessageCount,
      transcriptStartMessageIndex: 0,
      modelHistory: [{ role: 'user', content: 'compacted context' }],
      summary: { text: 'summary', generatedAt: Date.now() + 10_000, source: 'heuristic' },
      beforeUsage: usage(63618),
      afterUsage: usage(28670),
      prepareSource: receipt,
    });

    const bundle = loadSessionRestoreBundle(session.id);
    expect(bundle.checkpoint?.checkpointId).toBe(checkpoint.checkpointId);
    expect(bundle.history.messages.map(message => message.content)).toContain('compacted context');
    expect(bundle.history.source).toBe('legacy');
  });
});
