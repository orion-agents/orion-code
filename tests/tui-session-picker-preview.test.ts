import { randomUUID } from 'crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  getProjectSessionMessagesPath,
  getProjectSessionMetaPath,
  getProjectSessionsDir,
  getProjectThreadsV2Dir,
} from '../src/product/paths';
import { materializeLegacyThreadV1 } from '../src/runtime/legacy-thread-materializer';
import {
  ThreadEventStore,
  threadEventStorePerformanceCountersV1,
} from '../src/runtime/thread-event-store';
import { threadSessionIndexPerformanceCountersV1 } from '../src/runtime/thread-session-index';
import { loadThreadSessionSnapshotPageV1 } from '../src/runtime/thread-session-view';
import { withFileLockSync } from '../src/services/file-lock';
import type { SessionMeta } from '../src/services/session-storage';
import { loadSessionPickerPreview } from '../src/tui-ui/session-picker-preview';

describe('TUI session picker preview', () => {
  let root: string;
  let session: SessionMeta;
  const previousConfig = process.env.ORION_CODE_CONFIG_DIR;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'orion-tui-session-preview-'));
    process.env.ORION_CODE_CONFIG_DIR = join(root, 'config');
    mkdirSync(join(root, 'project'));
    session = {
      id: randomUUID(),
      projectPath: realpathSync(join(root, 'project')),
      model: 'fixture-model',
      startTime: 1,
      tokenCount: 0,
      cost: 0,
    };
    mkdirSync(getProjectSessionsDir(session.projectPath), { recursive: true });
    writeFileSync(
      getProjectSessionMetaPath(session.projectPath, session.id),
      JSON.stringify(session)
    );
  });

  afterEach(() => {
    if (previousConfig === undefined) delete process.env.ORION_CODE_CONFIG_DIR;
    else process.env.ORION_CODE_CONFIG_DIR = previousConfig;
    rmSync(root, { recursive: true, force: true });
  });

  const message = (role: string, content: string, timestamp = 2) =>
    JSON.stringify({ role, content, timestamp });

  function writeLegacy(...lines: string[]) {
    writeFileSync(
      getProjectSessionMessagesPath(session.projectPath, session.id),
      lines.join('\n') + '\n'
    );
  }

  test('reads only the legacy tail and sanitizes and limits recent conversation snippets', async () => {
    writeLegacy(
      message('user', 'OUTSIDE THE TAIL'),
      message('tool', '界'.repeat(40_000)),
      message('user', '中文\x1b[31m问题\x1b[0m\napi_key=fixture-value'),
      message('tool', 'HIDDEN TOOL'),
      '{"role":"assistant","content":"HIDDEN TOOL REQUEST","tool_calls":[{}]}',
      '{"role":"assistant","content":"HIDDEN REASONING","kind":"reasoning"}',
      message('assistant', '收到🚀'.repeat(240)),
      '{truncated'
    );
    const preview = await loadSessionPickerPreview(session);
    expect(preview).toEqual([
      { role: 'user', text: '中文问题 api_key=[REDACTED_SECRET]' },
      { role: 'assistant', text: expect.stringMatching(/^收到🚀.+…$/u) },
    ]);
    expect(Buffer.byteLength(preview[1].text)).toBeLessThanOrEqual(480);
    expect(preview[1].text).not.toContain('\uFFFD');
    expect(existsSync(getProjectThreadsV2Dir(session.projectPath))).toBe(false);
  });

  test('reads the authoritative Thread index without the writer lock or a log replay', async () => {
    writeLegacy(message('user', 'indexed question'), message('assistant', 'indexed answer'));
    const { projectPath, id } = session;
    const { plan } = materializeLegacyThreadV1({ projectPath, sessionId: id });
    expect(loadThreadSessionSnapshotPageV1(projectPath, id)).toBeDefined();
    const store = new ThreadEventStore(getProjectThreadsV2Dir(projectPath), plan.receipt.threadId);
    writeLegacy(message('assistant', 'STALE LEGACY ANSWER'));
    const before = threadSessionIndexPerformanceCountersV1();
    const logBefore = threadEventStorePerformanceCountersV1();
    const manifest = join(store.rootDir, store.threadId + '.session-index.v1.json');
    const manifestBefore = readFileSync(manifest);

    const preview = await withFileLockSync(store.logPath, () => loadSessionPickerPreview(session));

    expect(preview).toEqual([
      { role: 'user', text: 'indexed question' },
      { role: 'assistant', text: 'indexed answer' },
    ]);
    const after = threadSessionIndexPerformanceCountersV1();
    expect(after.indexBuilds).toBe(before.indexBuilds);
    expect(after.pageReads - before.pageReads).toBe(1);
    expect(threadEventStorePerformanceCountersV1().logScans).toBe(logBefore.logScans);
    expect(readFileSync(manifest)).toEqual(manifestBefore);
  });

  test('leaves a bound Thread without an index unavailable and never reads its older legacy text', async () => {
    writeLegacy(message('user', 'sealed question'));
    const { projectPath, id } = session;
    const { plan } = materializeLegacyThreadV1({ projectPath, sessionId: id });
    const manifest = join(
      getProjectThreadsV2Dir(projectPath),
      plan.receipt.threadId + '.session-index.v1.json'
    );
    rmSync(manifest, { force: true });
    const counters = threadSessionIndexPerformanceCountersV1();
    const logs = threadEventStorePerformanceCountersV1();
    expect(await loadSessionPickerPreview(session)).toEqual([]);
    expect(existsSync(manifest)).toBe(false);
    expect(threadSessionIndexPerformanceCountersV1()).toEqual(counters);
    expect(threadEventStorePerformanceCountersV1()).toEqual(logs);
  });

  test('does not return a legacy tail when a cutover published while that tail was being loaded', async () => {
    writeLegacy(message('user', 'former legacy question'));
    const pending = loadSessionPickerPreview(session);
    materializeLegacyThreadV1({ projectPath: session.projectPath, sessionId: session.id });
    expect(await pending).toEqual([]);
  });
});
