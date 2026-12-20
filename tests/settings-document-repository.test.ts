import { createHmac } from 'crypto';
import { load as loadYaml } from 'js-yaml';
import { spawn } from 'child_process';
import { EventEmitter } from 'events';
import fs, {
  chmodSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  type FSWatcher,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  SETTINGS_REVISION_KEY_FILE,
  SettingsDocumentRepository,
  SettingsDocumentRepositoryError,
  type SettingsRepositoryInvalidationV1,
} from '../src/services/settings-document-repository';

function mode(path: string): number {
  return statSync(path).mode & 0o777;
}

function waitForEvent(
  events: SettingsRepositoryInvalidationV1[],
  predicate: (event: SettingsRepositoryInvalidationV1) => boolean
): Promise<SettingsRepositoryInvalidationV1> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + 3_000;
    const poll = (): void => {
      const event = events.find(predicate);
      if (event) return resolve(event);
      if (Date.now() >= deadline) return reject(new Error('Timed out waiting for settings event'));
      setTimeout(poll, 10);
    };
    poll();
  });
}

function expectRepositoryCode(operation: () => unknown, code: string): void {
  try {
    operation();
    throw new Error('Expected repository operation to fail');
  } catch (error) {
    expect(error).toBeInstanceOf(SettingsDocumentRepositoryError);
    expect(error).toMatchObject({ code });
  }
}

function runChildWriter(
  documentPath: string,
  revisionKeyPath: string,
  revision: string,
  effort: 'low' | 'high'
): Promise<number | null> {
  const script = `
    require('ts-node/register/transpile-only');
    const { SettingsDocumentRepository } = require('./src/services/settings-document-repository');
    const repository = SettingsDocumentRepository.create({
      documentPath: process.env.ORION_TEST_DOCUMENT,
      revisionKeyPath: process.env.ORION_TEST_REVISION_KEY,
    });
    try {
      repository.persist('/workspace', process.env.ORION_TEST_REVISION, [
        { op: 'set', key: 'defaults.globalEffort', value: process.env.ORION_TEST_EFFORT },
      ]);
    } catch (error) {
      process.exitCode = error && error.code === 'settings_revision_conflict' ? 2 : 3;
    } finally {
      repository.close();
    }
  `;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', script], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        ORION_TEST_DOCUMENT: documentPath,
        ORION_TEST_REVISION_KEY: revisionKeyPath,
        ORION_TEST_REVISION: revision,
        ORION_TEST_EFFORT: effort,
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => {
      stderr += chunk;
    });
    child.once('error', reject);
    child.once('close', code => {
      if (code === 3) return reject(new Error(`Child settings writer failed: ${stderr}`));
      resolve(code);
    });
  });
}

describe('SettingsDocumentRepository', () => {
  let root: string;
  let documentPath: string;
  let revisionKeyPath: string;
  const repositories: SettingsDocumentRepository[] = [];

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'orion-settings-repository-'));
    documentPath = join(root, 'orion.yaml');
    revisionKeyPath = join(root, SETTINGS_REVISION_KEY_FILE);
  });

  afterEach(() => {
    for (const repository of repositories.splice(0)) repository.close();
    chmodSync(root, 0o700);
    rmSync(root, { recursive: true, force: true });
  });

  function create(): SettingsDocumentRepository {
    const repository = SettingsDocumentRepository.create({
      documentPath,
      revisionKeyPath,
      watchDebounceMs: 5,
    });
    repositories.push(repository);
    return repository;
  }

  test('uses a stable 0600 machine key and HMACs the exact document bytes', () => {
    const exactBytes = Buffer.from('{"schemaVersion":1, "defaultModel":"gpt-4o"}\n', 'utf8');
    writeFileSync(documentPath, exactBytes, { mode: 0o644 });
    const first = create();
    const snapshot = first.read();
    const key = readFileSync(revisionKeyPath);
    const expected = `hmac-sha256:${createHmac('sha256', key).update(exactBytes).digest('hex')}`;

    expect(snapshot.revision).toBe(expected);
    expect(snapshot.revision).toMatch(/^hmac-sha256:[a-f0-9]{64}$/);
    expect(mode(revisionKeyPath)).toBe(0o600);
    expect(key).toHaveLength(32);

    first.close();
    repositories.splice(repositories.indexOf(first), 1);
    expect(create().read().revision).toBe(expected);
  });

  test('uses a stable missing sentinel and creates orion.yaml atomically with 0600 mode', () => {
    const repository = create();
    const missing = repository.read();
    expect(missing).toMatchObject({ state: 'ready', hasDocument: false });

    const persisted = repository.persist('/workspace', missing.revision, [
      { op: 'set', key: 'defaults.model', value: 'classic' },
      { op: 'set', key: 'defaults.globalEffort', value: 'high' },
    ]);

    expect(persisted.revision).not.toBe(missing.revision);
    expect(mode(documentPath)).toBe(0o600);
    expect(loadYaml(readFileSync(documentPath, 'utf8')) as any).toEqual({
      schemaVersion: 1,
      defaultModel: 'classic',
      defaultEffort: 'high',
    });

    const keyHex = readFileSync(revisionKeyPath).toString('hex');
    expect(readFileSync(documentPath, 'utf8')).not.toContain(keyHex);
  });

  test('preserves known fields, credentials, arrays, and the exact caller workspace key', () => {
    const nestedCwd = '/repo/packages/web';
    const original = {
      schemaVersion: 1,
      providers: [
        {
          id: 'fixture',
          baseUrl: 'http://127.0.0.1:9999/v1',
          apiKey: 'top-secret',
          protocol: 'openai-completions',
          displayName: 'Fixture provider',
        },
      ],
      models: [{ id: 'fixture-model', provider: 'fixture', model: 'fixture-wire-model' }],
      defaultModel: 'fixture-model',
      skills: { paths: ['/skills/a', '/skills/b'] },
      projects: {
        [nestedCwd]: { lastSessionId: 'kept', compactInstructions: 'preserve evidence' },
      },
    };
    writeFileSync(documentPath, JSON.stringify(original));
    const repository = create();
    const before = repository.read();

    repository.persist(nestedCwd, before.revision, [
      { op: 'set', key: 'defaults.effort', value: 'high' },
      { op: 'set', key: 'defaults.globalEffort', value: 'high' },
    ]);

    const after = loadYaml(readFileSync(documentPath, 'utf8')) as any;
    expect(after.providers).toEqual(original.providers);
    expect(after.models).toEqual(original.models);
    expect(after.skills).toEqual(original.skills);
    expect(after.projects[nestedCwd]).toEqual({
      compactInstructions: 'preserve evidence',
      defaultEffort: 'high',
    });
    expect(Object.keys(after.projects)).toEqual([nestedCwd]);
  });

  test('unset removes only controlled leaves and preserves sibling data', () => {
    writeFileSync(
      documentPath,
      JSON.stringify({
        schemaVersion: 1,
        defaultModel: 'gpt-4o',
        defaultEffort: 'high',
        ui: { theme: 'classic', motion: 'off' },
        projects: { '/workspace': { defaultEffort: 'medium', compactInstructions: 'retain' } },
      })
    );
    const repository = create();
    const before = repository.read();
    repository.persist('/workspace', before.revision, [
      { op: 'unset', key: 'defaults.effort' },
      { op: 'unset', key: 'defaults.globalEffort' },
    ]);
    const after = loadYaml(readFileSync(documentPath, 'utf8')) as any;
    expect(after.ui).toEqual({ theme: 'classic', motion: 'off' });
    expect(after.projects['/workspace']).toEqual({ compactInstructions: 'retain' });
    expect(after).not.toHaveProperty('defaultEffort');
  });

  test('supports the internal global effort operation without exposing an arbitrary path', () => {
    const repository = create();
    const missing = repository.read();
    const set = repository.persist('/workspace', missing.revision, [
      { op: 'set', key: 'defaults.globalEffort', value: 'medium' },
    ]);
    expect((loadYaml(readFileSync(documentPath, 'utf8')) as any).defaultEffort).toBe('medium');

    repository.persist('/workspace', set.revision, [{ op: 'unset', key: 'defaults.globalEffort' }]);
    expect(loadYaml(readFileSync(documentPath, 'utf8')) as any).not.toHaveProperty('defaultEffort');
  });

  test('keeps last-good and fails closed when external JSON or schema is invalid', () => {
    const original = '{"schemaVersion":1,"defaultModel":"gpt-4o"}';
    writeFileSync(documentPath, original);
    const repository = create();
    const good = repository.read();

    const bad = '{"schemaVersion":1,"apiKey":"never-log-this"';
    writeFileSync(documentPath, bad);
    const invalid = repository.read();
    expect(invalid.state).toBe('invalid');
    expect(invalid.document.defaultModel).toBe('gpt-4o');
    expect(invalid.lastGoodRevision).toBe(good.revision);
    expect(JSON.stringify(invalid)).not.toContain('never-log-this');
    expect(() =>
      repository.persist('/workspace', invalid.revision, [
        { op: 'set', key: 'defaults.globalEffort', value: 'high' },
      ])
    ).toThrow(SettingsDocumentRepositoryError);
    expect(readFileSync(documentPath, 'utf8')).toBe(bad);

    writeFileSync(documentPath, JSON.stringify({ schemaVersion: 99, defaultModel: 'gpt-4o' }));
    expect(repository.read().state).toBe('invalid');
  });

  test('allows only one writer to commit the same durable revision', () => {
    writeFileSync(documentPath, JSON.stringify({ schemaVersion: 1, defaultModel: 'gpt-4o' }));
    const first = create();
    const second = create();
    const revision = first.read().revision;

    first.persist('/workspace', revision, [
      { op: 'set', key: 'defaults.globalEffort', value: 'low' },
    ]);
    expectRepositoryCode(
      () =>
        second.persist('/workspace', revision, [
          { op: 'set', key: 'defaults.globalEffort', value: 'high' },
        ]),
      'settings_revision_conflict'
    );
    expect((loadYaml(readFileSync(documentPath, 'utf8')) as any).defaultEffort).toBe('low');
  });

  test('re-reads CAS inside the existing cross-process file lock', async () => {
    writeFileSync(documentPath, JSON.stringify({ schemaVersion: 1, defaultModel: 'gpt-4o' }));
    const repository = create();
    const revision = repository.read().revision;

    const outcomes = await Promise.all([
      runChildWriter(documentPath, revisionKeyPath, revision, 'low'),
      runChildWriter(documentPath, revisionKeyPath, revision, 'high'),
    ]);

    expect(outcomes.sort()).toEqual([0, 2]);
    expect(['low', 'high']).toContain(
      (loadYaml(readFileSync(documentPath, 'utf8')) as any).defaultEffort
    );
  });

  test('watcher reports legal edits, invalid bytes, and deletion without replacing last-good', async () => {
    writeFileSync(documentPath, JSON.stringify({ schemaVersion: 1, defaultModel: 'gpt-4o' }));
    const repository = create();
    repository.read();
    const events: SettingsRepositoryInvalidationV1[] = [];
    const unwatch = repository.watch(event => events.push(event));

    writeFileSync(documentPath, '{"schemaVersion":1,"defaultModel":"gpt-4o"}\n');
    await waitForEvent(events, event => event.state === 'ready');
    writeFileSync(documentPath, '{bad-json');
    await waitForEvent(events, event => event.state === 'invalid');
    expect(repository.read().document.defaultModel).toBe('gpt-4o');

    const countBeforeDelete = events.length;
    unlinkSync(documentPath);
    await waitForEvent(
      events,
      event => events.indexOf(event) >= countBeforeDelete && event.state === 'ready'
    );
    expect(repository.read()).toMatchObject({ state: 'ready', hasDocument: false });
    unwatch();
  });

  test('reconciles lost native notifications and stops when the last subscriber leaves', () => {
    jest.useFakeTimers();
    const watcher = Object.assign(new EventEmitter(), { close: jest.fn() }) as unknown as FSWatcher;
    const watch = jest.spyOn(fs, 'watch').mockReturnValue(watcher);
    const original = '{"schemaVersion":1,"defaultModel":"gpt-4o"}';
    writeFileSync(documentPath, original);
    const repository = create();
    try {
      repository.read();
      const onEdit = jest.fn();
      const unsubscribe = repository.watch(onEdit);
      const replacement = `${documentPath}.new`;
      writeFileSync(replacement, original.replace('gpt-4o', 'gpt-4.1'));
      renameSync(replacement, documentPath);
      jest.advanceTimersByTime(1_000);
      expect(onEdit).toHaveBeenCalledTimes(1);
      expect(onEdit).toHaveBeenLastCalledWith(expect.objectContaining({ state: 'ready' }));

      // Native watcher failure must not strand existing subscribers.
      watcher.emit('error', new Error('controlled watcher failure'));
      expect(watcher.close).toHaveBeenCalledTimes(1);
      writeFileSync(documentPath, '{bad-json');
      jest.advanceTimersByTime(1_000);
      expect(onEdit).toHaveBeenCalledTimes(2);
      expect(onEdit).toHaveBeenLastCalledWith(expect.objectContaining({ state: 'invalid' }));
      expect(repository.read().document.defaultModel).toBe('gpt-4.1');
      jest.advanceTimersByTime(1_000);
      expect(onEdit).toHaveBeenCalledTimes(2);

      unlinkSync(documentPath);
      jest.advanceTimersByTime(1_000);
      expect(onEdit).toHaveBeenCalledTimes(3);
      expect(onEdit).toHaveBeenLastCalledWith(expect.objectContaining({ state: 'ready' }));
      expect(repository.read().hasDocument).toBe(false);

      unsubscribe();
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      repository.close();
      watch.mockRestore();
      jest.useRealTimers();
    }
  });

  test('rejects duplicate, unknown, and malformed operations before writing', () => {
    const repository = create();
    const revision = repository.read().revision;
    expectRepositoryCode(
      () =>
        repository.persist('/workspace', revision, [
          { op: 'set', key: 'defaults.globalEffort', value: 'low' },
          { op: 'unset', key: 'defaults.globalEffort' },
        ]),
      'settings_invalid_operation'
    );
    expectRepositoryCode(
      () =>
        repository.persist('/workspace', revision, [
          { op: 'set', key: 'arbitrary.secret', value: 'x' } as never,
        ]),
      'settings_invalid_operation'
    );
    expectRepositoryCode(
      () =>
        repository.persist('/workspace', revision, [
          { op: 'set', key: 'defaults.model', value: '   ' },
        ]),
      'settings_invalid_operation'
    );
  });
});
