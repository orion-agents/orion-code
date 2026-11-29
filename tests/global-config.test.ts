import {
  loadGlobalConfig,
  parseGlobalConfigDocumentStrict,
  saveGlobalConfig,
  updateGlobalConfig,
  getProjectConfig,
  saveProjectConfig,
  getOrCreateUserId,
  recordFirstStartTime,
  incrementSessionCount,
  updateTokenStats,
  type GlobalConfig,
  type ProjectConfig,
  getInputHistory,
} from '../src/services/global-config';
import { loadUsageState } from '../src/services/usage-state';
import { load as loadYaml } from 'js-yaml';
import { existsSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { spawn } from 'child_process';

describe('global-config', () => {
  const testDir = mkdtempSync(join(tmpdir(), 'orion-global-config-'));
  const originalEnv = process.env.ORION_CODE_CONFIG_DIR;

  beforeAll(() => {
    process.env.ORION_CODE_CONFIG_DIR = testDir;
    // Clean up test directory if it exists
    if (existsSync(testDir)) {
      rmSync(testDir, { recursive: true });
    }
  });

  afterAll(() => {
    // Clean up test directory
    if (existsSync(testDir)) {
      rmSync(testDir, { recursive: true });
    }
    // Restore original env var
    if (originalEnv !== undefined) {
      process.env.ORION_CODE_CONFIG_DIR = originalEnv;
    } else {
      delete process.env.ORION_CODE_CONFIG_DIR;
    }
  });

  describe('loadGlobalConfig', () => {
    test('returns default config when file does not exist', () => {
      const config = loadGlobalConfig();

      expect(config.defaultModel).toBe('gpt-4o');
      expect(config.toolConfirmation).toBe('allow');
      expect(config.ui).toBeUndefined();
    });

    test('loads existing config file', () => {
      // Create a config file
      const customConfig: Partial<GlobalConfig> = {
        defaultModel: 'claude-sonnet-4-6',
        fallbackModel: 'gpt-4o',
        apiKey: 'test-key',
        toolConfirmation: 'deny',
        allowedTools: ['allow:exec_command'],
      };
      saveGlobalConfig({ ...loadGlobalConfig(), ...customConfig });

      const config = loadGlobalConfig();

      expect(config.defaultModel).toBe('claude-sonnet-4-6');
      expect(config.fallbackModel).toBe('gpt-4o');
      expect(config.apiKey).toBe('test-key');
      expect(config.toolConfirmation).toBe('deny');
      expect(config.allowedTools).toEqual(['allow:exec_command']);
    });

    test('returns default config when file is corrupted', () => {
      // Write invalid JSON
      const path = join(testDir, 'orion.yaml');
      writeFileSync(path, 'invalid json{');

      const config = loadGlobalConfig();

      expect(config.defaultModel).toBe('gpt-4o'); // Default value
    });
  });

  describe('saveGlobalConfig', () => {
    test('creates config file with correct content', () => {
      const config = loadGlobalConfig();
      config.defaultModel = 'glm-5';
      config.fallbackModel = 'qwen-plus';

      saveGlobalConfig(config);

      const path = join(testDir, 'orion.yaml');
      expect(existsSync(path)).toBe(true);

      const content = readFileSync(path, 'utf-8');
      const parsed = loadYaml(content) as any;

      expect(parsed.defaultModel).toBe('glm-5');
      expect(parsed.fallbackModel).toBe('qwen-plus');
    });

    test('does not persist ui.renderer in openhorse.json', () => {
      const config = loadGlobalConfig();
      saveGlobalConfig({
        ...config,
        ui: {
          renderer: 'terminal',
          confirmations: 'interactive',
        },
      });

      const path = join(testDir, 'orion.yaml');
      const parsed = loadYaml(readFileSync(path, 'utf-8')) as any;

      expect(parsed.ui).toEqual({ confirmations: 'interactive' });
      expect(parsed.ui.renderer).toBeUndefined();
      expect(loadGlobalConfig().ui).toEqual({ confirmations: 'interactive' });
    });

    test('persists valid TUI preferences and drops invalid or conflicting key bindings', () => {
      saveGlobalConfig({
        ...loadGlobalConfig(),
        ui: {
          theme: 'orion-pixel',
          motion: 'off',
          mascot: false,
          statusLine: ['goal', 'model', 'queue', 'future' as any],
          keymap: {
            queue: ['tab', 'future-key'],
            submit: ['tab', 'enter'],
            unknown: ['ctrl+x'],
          } as any,
        },
      });

      expect(loadGlobalConfig().ui).toEqual({
        theme: 'orion-pixel',
        motion: 'off',
        mascot: false,
        statusLine: ['goal', 'model', 'queue'],
        keymap: { queue: ['tab'], submit: ['enter'] },
      });
    });

    test('does not persist legacy usage counters in openhorse.json', () => {
      saveGlobalConfig({
        ...loadGlobalConfig(),
        totalSessions: 7,
        totalTokens: 1000,
        totalCost: 0.25,
      });

      const path = join(testDir, 'orion.yaml');
      const parsed = loadYaml(readFileSync(path, 'utf-8')) as any;

      expect(parsed.totalSessions).toBeUndefined();
      expect(parsed.totalTokens).toBeUndefined();
      expect(parsed.totalCost).toBeUndefined();
    });

    test('sanitizes new sandbox and project fields while preserving fail-closed values', () => {
      saveGlobalConfig({
        ...loadGlobalConfig(),
        sandbox: {
          profile: 'future-profile' as any,
          backend: 'future-backend' as any,
          allowNetwork: true,
          writableRoots: ['/workspace', 42 as any],
          image: 'orion:test',
          unknown: 'drop-me',
        } as any,
        projects: {
          '/repo': {
            allowedTools: ['read_file', 'write_file'],
            compactInstructions: '  preserve release evidence and failed attempts  ',
            sandbox: { profile: 'workspace-write' },
            unknown: 'drop-me',
          } as any,
        },
      });

      const loaded = loadGlobalConfig();
      expect(loaded.schemaVersion).toBe(1);
      expect(loaded.sandbox).toEqual({
        profile: 'future-profile',
        backend: 'future-backend',
        allowNetwork: true,
        writableRoots: ['/workspace'],
        image: 'orion:test',
      });
      expect(loaded.projects?.['/repo']).toEqual({
        allowedTools: ['read_file', 'write_file'],
        compactInstructions: 'preserve release evidence and failed attempts',
        sandbox: { profile: 'workspace-write' },
      });
    });

    test('persists valid effort defaults and drops unknown values', () => {
      saveGlobalConfig({
        ...loadGlobalConfig(),
        defaultEffort: 'high',
        projects: {
          '/effort-project': { defaultEffort: 'low' },
          '/invalid-effort-project': { defaultEffort: 'turbo' as any },
        },
      });

      expect(loadGlobalConfig().defaultEffort).toBe('high');
      expect(getProjectConfig('/effort-project').defaultEffort).toBe('low');
      expect(getProjectConfig('/invalid-effort-project').defaultEffort).toBeUndefined();

      saveGlobalConfig({ ...loadGlobalConfig(), defaultEffort: 'turbo' as any });
      expect(loadGlobalConfig().defaultEffort).toBeUndefined();
    });
  });

  test('serializes cross-process updates so disjoint fields are not lost', async () => {
    const worker = join(__dirname, 'fixtures', 'global-config-update-worker.js');
    const barrier = join(testDir, `config-update-${Date.now()}.barrier`);
    saveGlobalConfig({ ...loadGlobalConfig(), defaultModel: 'baseline' });

    const run = (key: string, value: string) =>
      new Promise<void>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          ['-r', 'ts-node/register', worker, testDir, barrier, key, value],
          { cwd: join(__dirname, '..'), stdio: ['ignore', 'ignore', 'pipe'] }
        );
        let stderr = '';
        child.stderr.on('data', chunk => (stderr += String(chunk)));
        child.once('error', reject);
        child.once('exit', code =>
          code === 0 ? resolve() : reject(new Error(`config worker exited ${code}: ${stderr}`))
        );
      });

    const first = run('defaultModel', 'concurrent-model');
    const second = run('fallbackModel', 'concurrent-fallback');
    writeFileSync(barrier, 'go');
    await Promise.all([first, second]);

    expect(loadGlobalConfig()).toMatchObject({
      defaultModel: 'concurrent-model',
      fallbackModel: 'concurrent-fallback',
    });
  });

  test('serializes cross-process input-history updates without dropping entries', async () => {
    const worker = join(__dirname, 'fixtures', 'input-history-worker.js');
    const barrier = join(testDir, `input-history-${Date.now()}.barrier`);
    const run = (content: string) =>
      new Promise<void>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          ['-r', 'ts-node/register', worker, testDir, barrier, content],
          { cwd: join(__dirname, '..'), stdio: ['ignore', 'ignore', 'pipe'] }
        );
        let stderr = '';
        child.stderr.on('data', chunk => (stderr += String(chunk)));
        child.once('error', reject);
        child.once('exit', code =>
          code === 0 ? resolve() : reject(new Error(`history worker exited ${code}: ${stderr}`))
        );
      });

    const first = run('concurrent history alpha');
    const second = run('concurrent history beta');
    writeFileSync(barrier, 'go');
    await Promise.all([first, second]);

    expect(getInputHistory().map(entry => entry.content)).toEqual(
      expect.arrayContaining(['concurrent history alpha', 'concurrent history beta'])
    );
  });

  describe('updateGlobalConfig', () => {
    test('updates specific fields', () => {
      updateGlobalConfig({ defaultModel: 'glm-5' });

      const config = loadGlobalConfig();
      expect(config.defaultModel).toBe('glm-5');
    });

    test('preserves existing fields', () => {
      updateGlobalConfig({ defaultModel: 'glm-5' });
      updateGlobalConfig({ fallbackModel: 'qwen-plus' });

      const config = loadGlobalConfig();
      expect(config.defaultModel).toBe('glm-5');
      expect(config.fallbackModel).toBe('qwen-plus');
    });
  });

  describe('project config', () => {
    const projectPath = '/tmp/test-project';

    test('getProjectConfig returns empty config for new project', () => {
      const projectConfig = getProjectConfig(projectPath);
      expect(projectConfig).toEqual({});
    });

    test('saveProjectConfig saves project config', () => {
      const projectConfig: ProjectConfig = {
        allowedTools: ['read_file', 'write_file'],
        compactInstructions: 'retain decisions and verification receipts',
        lastSessionId: 'session-123',
        hasTrustDialogAccepted: true,
      };

      saveProjectConfig(projectPath, projectConfig);

      const loaded = getProjectConfig(projectPath);
      expect(loaded.allowedTools).toEqual(['read_file', 'write_file']);
      expect(loaded.compactInstructions).toBe('retain decisions and verification receipts');
      expect(loaded.lastSessionId).toBe('session-123');
      expect(loaded.hasTrustDialogAccepted).toBe(true);
    });
  });

  describe('getOrCreateUserId', () => {
    test('generates and persists user ID', () => {
      const userId = getOrCreateUserId();

      expect(userId).toBeDefined();
      expect(userId.length).toBe(32); // 16 bytes hex = 32 chars

      // Should return same ID on second call
      const userId2 = getOrCreateUserId();
      expect(userId2).toBe(userId);
    });
  });

  describe('recordFirstStartTime', () => {
    test('records first start time', () => {
      writeFileSync(join(testDir, 'orion.yaml'), JSON.stringify({ schemaVersion: 1 }));
      recordFirstStartTime();

      const config = loadGlobalConfig();
      expect(config.firstStartTime).toBeDefined();

      // Should not update on second call
      const firstTime = config.firstStartTime;
      recordFirstStartTime();
      const config2 = loadGlobalConfig();
      expect(config2.firstStartTime).toBe(firstTime);
    });

    test('preserves valid unknown fields while adding optional startup metadata', () => {
      const path = join(testDir, 'orion.yaml');
      writeFileSync(
        path,
        '{ "schemaVersion": 1, "defaultModel": "gpt-4o", "future": { "keep": true } }\n'
      );

      recordFirstStartTime();

      expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({
        schemaVersion: 1,
        defaultModel: 'gpt-4o',
        future: { keep: true },
        firstStartTime: expect.any(String),
      });
    });

    test('fails closed and leaves invalid document bytes untouched', () => {
      const path = join(testDir, 'orion.yaml');
      const invalidBytes = '{"apiKey":"must-not-be-overwritten"';
      writeFileSync(path, invalidBytes);

      recordFirstStartTime();

      expect(readFileSync(path, 'utf8')).toBe(invalidBytes);
    });
  });

  describe('stats updates', () => {
    test('migrates legacy config counters to usage state', () => {
      const configPath = join(testDir, 'orion.yaml');
      const usagePath = join(testDir, 'usage.json');
      if (existsSync(usagePath)) {
        rmSync(usagePath);
      }

      writeFileSync(
        configPath,
        JSON.stringify(
          {
            defaultModel: 'gpt-4o',
            totalSessions: 12,
            totalTokens: 3456,
            totalCost: 0.78,
          },
          null,
          2
        )
      );

      const usage = loadUsageState();
      const config = JSON.parse(readFileSync(configPath, 'utf-8'));

      expect(usage.totalSessions).toBe(12);
      expect(usage.totalTokens).toBe(3456);
      expect(usage.totalCost).toBe(0.78);
      expect(config.totalSessions).toBeUndefined();
      expect(config.totalTokens).toBeUndefined();
      expect(config.totalCost).toBeUndefined();
    });

    test('incrementSessionCount', () => {
      const before = loadUsageState().totalSessions;
      incrementSessionCount();
      const after = loadUsageState().totalSessions;
      expect(after).toBe(before + 1);
    });

    test('updateTokenStats', () => {
      const before = loadUsageState();
      updateTokenStats(1000, 0.01);

      const after = loadUsageState();
      expect(after.totalTokens).toBe(before.totalTokens + 1000);
      expect(after.totalCost).toBe(before.totalCost + 0.01);
    });
  });
});


describe('YAML strict validation (v0.4)', () => {
  test('rejects duplicate top-level keys', () => {
    expect(() => parseGlobalConfigDocumentStrict('defaultModel: a\ndefaultModel: b\n')).toThrow();
  });
  test('rejects non-map root', () => {
    expect(() => parseGlobalConfigDocumentStrict('- a\n- b\n')).toThrow();
    expect(() => parseGlobalConfigDocumentStrict('just a scalar')).toThrow();
  });
  test('accepts a valid minimal YAML document', () => {
    const parsed = parseGlobalConfigDocumentStrict('schemaVersion: 1\ndefaultModel: a\n');
    expect(parsed.defaultModel).toBe('a');
  });
});
