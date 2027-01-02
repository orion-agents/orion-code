import { appendFileSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { randomUUID } from 'crypto';
import { spawn } from 'child_process';

import {
  ThreadEventStore,
  ThreadEventStoreError,
  threadEventStorePerformanceCountersV1,
} from '../src/runtime/thread-event-store';
import { digestRuntimeValue } from '../src/runtime/protocol/canonical';
import {
  ThreadProjectionInvariantError,
  threadProjectionDigestForVersionV1,
} from '../src/runtime/thread-projection';

describe('ThreadEventStore', () => {
  const roots: string[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  function createStore(
    options: ConstructorParameters<typeof ThreadEventStore>[2] = {}
  ): ThreadEventStore {
    const root = mkdtempSync(join(tmpdir(), 'orion-thread-events-'));
    roots.push(root);
    return new ThreadEventStore(root, randomUUID(), options);
  }

  test('assigns monotonic durable sequences and cursor-replays bounded pages', () => {
    const countersBefore = threadEventStorePerformanceCountersV1();
    const store = createStore({ maxReplayEvents: 2 });
    const turnId = randomUUID();
    const first = store.appendDurable({
      payload: { type: 'thread.started', data: { projectPath: '/workspace' } },
    });
    const second = store.appendDurable({
      turnId,
      payload: { type: 'turn.started', data: { input: 'fix tests', mode: 'build' } },
    });

    expect(first.seq).toBe(1);
    expect(second.seq).toBe(2);
    expect(store.replay(0, 1)).toMatchObject({
      fromCursor: 0,
      nextCursor: 1,
      hasMore: true,
    });
    expect(store.replay(1, 1).events[0]).toMatchObject({ seq: 2, turnId });
    expect(() => store.replay(0, 3)).toThrow(ThreadEventStoreError);
    expect(() => store.replay(3, 1)).toThrow(/ahead of durable cursor/);
    const countersAfter = threadEventStorePerformanceCountersV1();
    expect(countersAfter.logScans - countersBefore.logScans).toBe(1);
    expect(countersAfter.bytesScanned).toBeGreaterThanOrEqual(countersBefore.bytesScanned);
    expect(countersAfter.eventsScanned).toBeGreaterThanOrEqual(countersBefore.eventsScanned);
  });

  test('builds an immutable projection with exactly one item terminal event', () => {
    const store = createStore();
    const turnId = randomUUID();
    const stepId = randomUUID();
    const itemId = randomUUID();
    store.appendDurableBatch([
      { payload: { type: 'thread.started', data: {} } },
      {
        turnId,
        payload: { type: 'turn.started', data: { input: 'hello', mode: 'build' } },
      },
      {
        turnId,
        stepId,
        itemId,
        payload: { type: 'item.started', data: { kind: 'message' } },
      },
      {
        turnId,
        stepId,
        itemId,
        payload: { type: 'item.completed', data: { summary: 'done' } },
      },
      { turnId, payload: { type: 'turn.completed', data: { outcome: 'verified' } } },
    ]);

    const projection = store.loadProjection();
    expect(projection).toMatchObject({ cursor: 5, status: 'idle' });
    expect(projection.items[itemId]).toMatchObject({ status: 'completed', terminalSeq: 4 });
    expect(Object.isFrozen(projection)).toBe(true);
    expect(Object.isFrozen(projection.items[itemId])).toBe(true);

    expect(() =>
      store.appendDurable({
        turnId,
        stepId,
        itemId,
        payload: { type: 'item.failed', data: { error: 'duplicate' } },
      })
    ).toThrow(ThreadProjectionInvariantError);
    expect(store.getCursor()).toBe(5);
  });

  test('keeps streaming cursor reads and local appends independent of historical log size', () => {
    let logScans = 0;
    const store = createStore({
      onLogScan: () => {
        logScans += 1;
      },
    });
    const turnId = randomUUID();
    const stepId = randomUUID();
    const itemId = randomUUID();

    store.appendDurable({ payload: { type: 'thread.started', data: {} } });
    expect(logScans).toBe(1);

    for (let index = 0; index < 100; index += 1) {
      expect(
        store.createEphemeral({
          turnId,
          stepId,
          itemId,
          payload: { type: 'item.delta', data: { delta: `chunk-${index}`, channel: 'content' } },
        }).seq
      ).toBe(1);
    }
    expect(store.getCursor()).toBe(1);

    store.appendDurable({
      turnId,
      payload: { type: 'turn.started', data: { input: 'continue', mode: 'build' } },
    });
    expect(store.getCursor()).toBe(2);
    expect(logScans).toBe(1);
  });

  test('adopts a newly persisted verified head when another Store commits', () => {
    let logScans = 0;
    const store = createStore({
      onLogScan: () => {
        logScans += 1;
      },
    });
    store.appendDurable({ payload: { type: 'thread.started', data: {} } });
    expect(logScans).toBe(1);

    const other = new ThreadEventStore(store.rootDir, store.threadId);
    other.appendDurable({
      turnId: randomUUID(),
      payload: { type: 'turn.started', data: { input: 'external', mode: 'build' } },
    });

    expect(store.getCursor()).toBe(2);
    expect(logScans).toBe(1);
  });

  test('reuses a persisted verified head across fresh Store instances', () => {
    const store = createStore();
    const turnId = randomUUID();
    const first = store.appendDurable({
      payload: { type: 'thread.started', data: { projectPath: '/workspace' } },
    });
    store.appendDurable({
      turnId,
      payload: { type: 'turn.started', data: { input: 'persisted head', mode: 'build' } },
    });

    let logScans = 0;
    const resumed = new ThreadEventStore(store.rootDir, store.threadId, {
      onLogScan: () => {
        logScans += 1;
      },
    });

    expect(resumed.loadProjection()).toMatchObject({ cursor: 2, status: 'active' });
    expect(resumed.captureReadModelHead()).toMatchObject({
      projection: { cursor: 2 },
      lastRecordHash: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(logScans).toBe(0);

    const committed = resumed.appendDurable({
      turnId,
      payload: { type: 'turn.completed', data: { outcome: 'done' } },
    });
    expect(committed.seq).toBe(3);
    expect(first.seq).toBe(1);
    expect(logScans).toBe(0);
  });

  test('keeps the persisted head file on repeated stable projection reads', () => {
    const store = createStore();
    store.appendDurable({ payload: { type: 'thread.started', data: {} } });
    const before = statSync(store.headPath, { bigint: true });

    expect(store.loadProjection().cursor).toBe(1);
    expect(store.loadProjection().cursor).toBe(1);

    const after = statSync(store.headPath, { bigint: true });
    expect(after.ino).toBe(before.ino);
    expect(after.ctimeNs).toBe(before.ctimeNs);

    store.appendDurable({
      turnId: randomUUID(),
      payload: { type: 'turn.started', data: { input: 'append after read', mode: 'build' } },
    });
    const resumed = new ThreadEventStore(store.rootDir, store.threadId);
    expect(resumed.loadProjection().cursor).toBe(2);
  });

  test('repairs changed or missing checkpoint files while the store stays warm', () => {
    const store = createStore();
    store.appendDurable({ payload: { type: 'thread.started', data: {} } });
    const head = readFileSync(store.headPath, 'utf8');
    const projection = readFileSync(store.projectionPath, 'utf8');

    writeFileSync(store.headPath, '{}');
    expect(store.loadProjection().cursor).toBe(1);
    expect(readFileSync(store.headPath, 'utf8')).toBe(head);

    rmSync(store.headPath);
    writeFileSync(store.projectionPath, '{}');
    expect(store.loadProjection().cursor).toBe(1);
    expect(readFileSync(store.headPath, 'utf8')).toBe(head);
    expect(readFileSync(store.projectionPath, 'utf8')).toBe(projection);
  });

  test('keeps historical event identity checks when a fresh Store uses the persisted head', () => {
    const store = createStore();
    const first = store.appendDurable({
      payload: { type: 'thread.started', data: { projectPath: '/workspace' } },
    });

    let logScans = 0;
    const resumed = new ThreadEventStore(store.rootDir, store.threadId, {
      idFactory: () => first.eventId,
      onLogScan: () => {
        logScans += 1;
      },
    });

    expect(() =>
      resumed.appendDurable({
        turnId: randomUUID(),
        payload: { type: 'turn.started', data: { input: 'duplicate', mode: 'build' } },
      })
    ).toThrow(/duplicate UUID/);
    expect(logScans).toBe(0);
  });

  test('captures projection and exact log identity from one verified head', () => {
    let logScans = 0;
    const store = createStore({
      onLogScan: () => {
        logScans += 1;
      },
    });
    const committed = store.appendDurable({
      payload: { type: 'thread.started', data: { projectPath: '/workspace' } },
    });

    const first = store.captureReadModelHead();
    const second = store.captureReadModelHead();

    expect(first).toMatchObject({
      projection: { cursor: committed.seq },
      lastEventTimestamp: committed.timestamp,
      lastRecordHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      log: {
        bytes: expect.any(Number),
        device: expect.stringMatching(/^\d+$/),
        inode: expect.stringMatching(/^\d+$/),
        mtimeNs: expect.stringMatching(/^\d+$/),
        ctimeNs: expect.stringMatching(/^\d+$/),
      },
    });
    expect(second).toEqual(first);
    expect(logScans).toBe(1);
  });

  test('recovers a flushed event when projection publication crashes', () => {
    let crash = true;
    const store = createStore({
      onBoundary: boundary => {
        if (crash && boundary === 'before_projection_write') {
          crash = false;
          throw new Error('simulated projection crash');
        }
      },
    });

    expect(() => store.appendDurable({ payload: { type: 'thread.started', data: {} } })).toThrow(
      'simulated projection crash'
    );

    const resumed = new ThreadEventStore(store.rootDir, store.threadId);
    expect(resumed.loadProjection()).toMatchObject({ cursor: 1, status: 'idle' });
    expect(resumed.replay().events).toHaveLength(1);
  });

  test('discards only an unflushed partial tail before the next append', () => {
    const store = createStore();
    store.appendDurable({ payload: { type: 'thread.started', data: {} } });
    appendFileSync(store.logPath, '{"partial":');

    const turnId = randomUUID();
    store.appendDurable({
      turnId,
      payload: { type: 'turn.started', data: { input: 'resume', mode: 'build' } },
    });

    expect(store.getCursor()).toBe(2);
    expect(readFileSync(store.logPath, 'utf8')).not.toContain('"partial"');
  });

  test('rejects interior corruption and a modified hash chain', () => {
    let logScans = 0;
    const store = createStore({
      onLogScan: () => {
        logScans += 1;
      },
    });
    store.appendDurable({ payload: { type: 'thread.started', data: {} } });
    const record = JSON.parse(readFileSync(store.logPath, 'utf8').trim()) as {
      event: { timestamp: number };
    };
    record.event.timestamp += 1;
    writeFileSync(store.logPath, `${JSON.stringify(record)}\n`);

    expect(() => store.getCursor()).toThrow(/hash mismatch/);
    // onLogScan reports completed scans; the corrupt verification attempt
    // fails before a second completed scan can be published.
    expect(logScans).toBe(1);
  });

  test('falls back to the authoritative log and repairs a corrupt persisted head', () => {
    const store = createStore();
    store.appendDurable({ payload: { type: 'thread.started', data: {} } });
    writeFileSync(store.headPath, '{"version":1,"digest":"forged"}\n');

    let recoveryScans = 0;
    const recovered = new ThreadEventStore(store.rootDir, store.threadId, {
      onLogScan: () => {
        recoveryScans += 1;
      },
    });
    expect(recovered.loadProjection()).toMatchObject({ cursor: 1, status: 'idle' });
    expect(recoveryScans).toBe(1);

    let verificationScans = 0;
    const verified = new ThreadEventStore(store.rootDir, store.threadId, {
      onLogScan: () => {
        verificationScans += 1;
      },
    });
    expect(verified.loadProjection()).toMatchObject({ cursor: 1, status: 'idle' });
    expect(verificationScans).toBe(0);
  });

  test('seals an imported prefix once and reuses it after append in fresh processes', () => {
    const store = createStore();
    store.appendDurable({ payload: { type: 'thread.started', data: {} } });
    const replay = store.replay(0, 1);
    const projection = store.loadProjection();
    const eventDigest = digestRuntimeValue(replay.events);

    expect(store.verifyDurablePrefix(1, eventDigest, projection.digest)).toBe(true);

    let firstResumeScans = 0;
    const resumed = new ThreadEventStore(store.rootDir, store.threadId, {
      onLogScan: () => {
        firstResumeScans += 1;
      },
    });
    expect(resumed.verifyDurablePrefix(1, eventDigest, projection.digest)).toBe(true);
    expect(firstResumeScans).toBe(0);

    const turnId = randomUUID();
    resumed.appendDurable({
      turnId,
      payload: { type: 'turn.started', data: { input: 'after cutover', mode: 'build' } },
    });
    expect(firstResumeScans).toBe(0);

    let secondResumeScans = 0;
    const reopened = new ThreadEventStore(store.rootDir, store.threadId, {
      onLogScan: () => {
        secondResumeScans += 1;
      },
    });
    expect(reopened.verifyDurablePrefix(1, eventDigest, projection.digest)).toBe(true);
    expect(reopened.loadProjection()).toMatchObject({ cursor: 2, status: 'active' });
    expect(secondResumeScans).toBe(0);
  });

  test('accepts only exact known legacy projection digests for imported prefixes', () => {
    const store = createStore();
    store.appendDurable({ payload: { type: 'thread.started', data: {} } });
    const replay = store.replay(0, 1);
    const projection = store.loadProjection();
    const eventDigest = digestRuntimeValue(replay.events);
    const legacyProjectionDigest = threadProjectionDigestForVersionV1(projection, 1);

    expect(legacyProjectionDigest).not.toBe(projection.digest);
    expect(store.verifyDurablePrefix(1, eventDigest, legacyProjectionDigest)).toBe(true);
    expect(store.capturePersistedCheckpointHead()?.verifiedPrefixes).toContainEqual({
      cursor: 1,
      eventDigest,
      projectionDigest: legacyProjectionDigest,
      projectionDigestVersion: 1,
    });

    let resumedScans = 0;
    const resumed = new ThreadEventStore(store.rootDir, store.threadId, {
      onLogScan: () => {
        resumedScans += 1;
      },
    });
    expect(resumed.verifyDurablePrefix(1, eventDigest, legacyProjectionDigest)).toBe(true);
    expect(resumedScans).toBe(0);
    expect(resumed.verifyDurablePrefix(1, eventDigest, 'f'.repeat(64))).toBe(false);
  });

  test('rebuilds a legacy projection before append and preserves diagnostic history', () => {
    const store = createStore();
    const receiptId = randomUUID();
    const turnId = randomUUID();
    const stepId = randomUUID();
    const receiptContent = {
      version: 1 as const,
      requestId: receiptId,
      threadId: store.threadId,
      turnId,
      stepId,
    };
    const receipt = { ...receiptContent, digest: digestRuntimeValue(receiptContent) };
    store.appendDurable({
      turnId,
      stepId,
      payload: {
        type: 'capability.receipt',
        data: {
          receiptId,
          digest: receipt.digest,
          receipt: JSON.stringify(receipt),
        },
      },
    });

    const projection = store.loadProjection();
    const {
      digest: _digest,
      diagnosticEvents: _diagnosticEvents,
      compactEvents: _compactEvents,
      ...legacyProjectionContent
    } = projection;
    void _digest;
    void _diagnosticEvents;
    void _compactEvents;
    const legacyProjection = {
      ...legacyProjectionContent,
      digest: digestRuntimeValue(legacyProjectionContent),
    };
    writeFileSync(store.projectionPath, `${JSON.stringify(legacyProjection)}\n`);

    const storedHead = JSON.parse(readFileSync(store.headPath, 'utf8')) as Record<string, unknown>;
    const { digest: _headDigest, ...storedHeadContent } = storedHead;
    void _headDigest;
    const legacyHeadContent = {
      ...storedHeadContent,
      projectionDigest: legacyProjection.digest,
    };
    writeFileSync(
      store.headPath,
      `${JSON.stringify({
        ...legacyHeadContent,
        digest: digestRuntimeValue(legacyHeadContent),
      })}\n`
    );

    let schemaUpgradeScans = 0;
    const resumed = new ThreadEventStore(store.rootDir, store.threadId, {
      onLogScan: () => {
        schemaUpgradeScans += 1;
      },
    });
    resumed.appendDurable({ payload: { type: 'thread.started', data: {} } });

    const upgraded = resumed.loadProjection();
    expect(schemaUpgradeScans).toBe(1);
    expect(upgraded).toMatchObject({ cursor: 2, status: 'idle', compactEvents: [] });
    expect(upgraded.diagnosticEvents?.latestCapability?.payload.type).toBe('capability.receipt');
  });

  test('marks orphaned items indeterminate and interrupts the active turn', () => {
    const store = createStore();
    const turnId = randomUUID();
    const stepId = randomUUID();
    const itemId = randomUUID();
    store.appendDurableBatch([
      { payload: { type: 'thread.started', data: {} } },
      {
        turnId,
        payload: { type: 'turn.started', data: { input: 'edit', mode: 'auto' } },
      },
      {
        turnId,
        stepId,
        itemId,
        payload: { type: 'item.started', data: { kind: 'file_change' } },
      },
    ]);

    const recovered = store.recoverIncomplete();
    expect(recovered.items[itemId]).toMatchObject({
      status: 'indeterminate',
      error: 'runtime_restarted_before_terminal_commit',
    });
    expect(recovered.turns[turnId]).toMatchObject({ status: 'interrupted' });
    expect(recovered.cursor).toBe(5);
  });

  test('rebuilds rather than trusting a projection ahead of the durable log', () => {
    const store = createStore();
    store.appendDurable({ payload: { type: 'thread.started', data: {} } });
    const projection = store.loadProjection();
    writeFileSync(
      store.projectionPath,
      JSON.stringify({ ...projection, cursor: 99, digest: 'not-the-log-digest' })
    );

    expect(store.loadProjection()).toMatchObject({ cursor: 1, digest: projection.digest });
  });

  test('serializes durable sequence allocation across processes', async () => {
    const store = createStore({ lockWaitMs: 30_000 });
    store.appendDurable({ payload: { type: 'thread.started', data: {} } });
    const worker = join(__dirname, 'fixtures/thread-event-writer.js');

    await Promise.all(
      Array.from({ length: 4 }, (_, index) =>
        runWorker(worker, [store.rootDir, store.threadId, `writer-${index}`, '10'])
      )
    );

    const replay = store.replay(0, 100);
    expect(replay.events).toHaveLength(41);
    expect(replay.events.map(event => event.seq)).toEqual(
      Array.from({ length: 41 }, (_, index) => index + 1)
    );
    expect(new Set(replay.events.map(event => event.eventId)).size).toBe(41);
    expect(store.loadProjection()).toMatchObject({ cursor: 41, status: 'idle' });
  });
});

function runWorker(script: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], {
      cwd: join(__dirname, '..'),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => {
      stderr += chunk;
    });
    child.once('error', reject);
    child.once('exit', code => {
      if (code === 0) resolve();
      else reject(new Error(`thread event writer exited ${code}: ${stderr}`));
    });
  });
}
