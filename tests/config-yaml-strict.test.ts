import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  GlobalConfigDocumentValidationError,
  getOrCreateUserId,
  loadGlobalConfig,
  parseGlobalConfigDocumentStrict,
  recordFirstStartTime,
  saveGlobalConfig,
  updateGlobalConfig,
} from '../src/services/global-config';
import { loadConfig } from '../src/services/config';
import { SettingsDocumentRepository } from '../src/services/settings-document-repository';
import { resolveProjectToolAllowlist } from '../src/services/tool-allowlist';
import { resolveSandboxSettings } from '../src/tools/sandbox';

describe('v0.4 canonical YAML configuration', () => {
  let root: string;
  let path: string;
  let previousRoot: string | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'orion-yaml-strict-'));
    path = join(root, 'orion.yaml');
    previousRoot = process.env.ORION_CODE_CONFIG_DIR;
    process.env.ORION_CODE_CONFIG_DIR = root;
  });

  afterEach(() => {
    if (previousRoot === undefined) delete process.env.ORION_CODE_CONFIG_DIR;
    else process.env.ORION_CODE_CONFIG_DIR = previousRoot;
    rmSync(root, { recursive: true, force: true });
  });

  test.each([
    'toolConfirmation: deny\ntoolConfirmation: allow\n',
    '"toolConfirmation": deny\n"toolConfirmation": allow\n',
    'sandbox:\n  profile: read-only\n  profile: none\n',
    '{toolConfirmation: deny, toolConfirmation: allow}',
    'ui: {theme: classic, theme: auto}',
  ])('rejects duplicate mappings in parser, startup and Settings: %s', content => {
    writeFileSync(path, content);
    expect(() => parseGlobalConfigDocumentStrict(content)).toThrow(
      GlobalConfigDocumentValidationError
    );
    expect(() => loadGlobalConfig()).toThrow(GlobalConfigDocumentValidationError);
    const repository = SettingsDocumentRepository.create();
    try {
      expect(repository.read().state).toBe('invalid');
    } finally {
      repository.close();
    }
    expect(readFileSync(path, 'utf8')).toBe(content);
  });

  test.each([
    'toolConfirmaton: deny',
    'apiKey: secret',
    'apiBaseUrl: https://invalid.example',
    'web: {appearance: {theme: dark}}',
    'ui: {renderer: tui}',
    'ui: {unknown: true}',
    'ui: {keymap: {unknown: [tab]}}',
    'sandbox: {allowNetwrok: true}',
    'projects: {/repo: {unknown: true}}',
    'agentLoop: {budget: {maxCalls: 1}}',
    'agentLoop: {continuation: forever}',
    'agentLoop: {goalBudget: {maxTokens: 0}}',
    'agentLoop: {goalBudget: {maxTokens: 9007199254740992}}',
    'agentLoop: {goalBudget: {maxElapsedMs: 9007199254740992}}',
    'agentLoop: {goalBudget: {maxElapsedMs: -1}}',
    'agentLoop: {goalBudget: {maxCost: 1}}',
    'totalTokens: 123',
    'subagents: {timeoutMs: -1}',
    'ui: {mascot: definitely}',
    'defaultModel: 42',
  ])('rejects unknown, retired and invalid fields: %s', content => {
    expect(() => parseGlobalConfigDocumentStrict(content)).toThrow(
      GlobalConfigDocumentValidationError
    );
  });

  test('loads Goal continuation policy and merges total budget overrides without dropping fields', () => {
    writeFileSync(
      path,
      'agentLoop:\n  continuation: manual\n  goalBudget:\n    maxTokens: 2000\n    maxElapsedMs: 30000\n  budget:\n    maxLlmRequestsPerUserTurn: 5\n'
    );
    expect(loadConfig({ agentLoop: { goalBudget: { maxTokens: 4000 } } }).agentLoop).toEqual({
      continuation: 'manual',
      goalBudget: { maxTokens: 4000, maxElapsedMs: 30000 },
      budget: { maxLlmRequestsPerUserTurn: 5 },
    });
  });

  test.each([
    '- a\n- b',
    'just a scalar',
    'null',
    '',
    'defaultModel: !custom secret',
    'firstStartTime: !!timestamp 2026-11-30',
    'ui: &cycle {keymap: *cycle}',
  ])('rejects non-mappings, unsupported tags and cycles: %s', content => {
    expect(() => parseGlobalConfigDocumentStrict(content)).toThrow(
      GlobalConfigDocumentValidationError
    );
  });

  test('keeps a plain date scalar as a string rather than a Date object', () => {
    expect(parseGlobalConfigDocumentStrict('firstStartTime: 2026-11-30')).toEqual({
      firstStartTime: '2026-11-30',
    });
  });

  test('never falls back or overwrites invalid startup configuration', () => {
    const bytes = 'providers:\n  - apiKey: NEVER_LOG_THIS\n   invalid: [';
    writeFileSync(path, bytes);
    for (const operation of [
      () => loadConfig(),
      () => updateGlobalConfig({ toolConfirmation: 'allow' }),
      () => saveGlobalConfig({ defaultModel: 'replacement' }),
      () => getOrCreateUserId(),
      () => resolveProjectToolAllowlist('/repo'),
      () => resolveSandboxSettings('/repo'),
    ]) {
      expect(operation).toThrow(GlobalConfigDocumentValidationError);
      try {
        operation();
      } catch (error) {
        expect(String(error)).toContain('yaml:');
        expect(String(error)).not.toContain('NEVER_LOG_THIS');
      }
      expect(readFileSync(path, 'utf8')).toBe(bytes);
    }
    recordFirstStartTime();
    expect(readFileSync(path, 'utf8')).toBe(bytes);
  });

  test('Settings writes canonical YAML and preserves CAS, credentials and permissions', () => {
    const source = [
      '# A successful write intentionally replaces comments with canonical YAML.',
      'schemaVersion: 1',
      'providers:',
      '  - id: fixture',
      '    baseUrl: http://127.0.0.1:9999/v1',
      '    apiKey: $ORION_YAML_TEST_KEY',
      '    protocol: openai-completions',
      'models:',
      '  - id: fixture',
      '    provider: fixture',
      '    model: fixture-wire',
      'defaultModel: fixture',
      'toolConfirmation: deny',
      '',
    ].join('\n');
    writeFileSync(path, source);
    const repository = SettingsDocumentRepository.create();
    try {
      const revision = repository.read().revision;
      repository.persist('/repo', revision, [
        { op: 'set', key: 'permissions.toolConfirmation', value: 'ask' },
      ]);
      const output = readFileSync(path, 'utf8');
      expect(output).toContain('toolConfirmation: ask');
      expect(output.trimStart()).not.toMatch(/^[{[]/u);
      expect(output).not.toContain('#');
      expect(parseGlobalConfigDocumentStrict(output).providers).toEqual(
        parseGlobalConfigDocumentStrict(source).providers
      );
      expect(loadConfig().toolConfirmation).toBe('ask');
      expect(() =>
        repository.persist('/repo', revision, [
          { op: 'set', key: 'permissions.toolConfirmation', value: 'allow' },
        ])
      ).toThrow('changed before this update');
      expect(readFileSync(path, 'utf8')).toBe(output);
    } finally {
      repository.close();
    }
  });

  test('retired Web appearance updates are rejected without creating configuration', () => {
    const repository = SettingsDocumentRepository.create();
    try {
      expect(() =>
        repository.persist('/repo', repository.read().revision, [
          { op: 'set', key: 'appearance.theme', value: 'dark' },
        ])
      ).toThrow('settings operation is invalid');
      expect(repository.read().hasDocument).toBe(false);
    } finally {
      repository.close();
    }
  });

  test('uses the registry default when a valid new profile omits defaultModel', () => {
    writeFileSync(
      path,
      [
        'providers:',
        '  - id: fixture',
        '    baseUrl: http://127.0.0.1:9999/v1',
        '    apiKey: fixture-key',
        '    protocol: openai-completions',
        'models:',
        '  - id: custom',
        '    provider: fixture',
        '    model: custom-wire',
        '',
      ].join('\n')
    );
    expect(loadGlobalConfig().defaultModel).toBe('custom');
    expect(loadConfig().modelRegistry?.defaultProfile?.id).toBe('custom');
  });
});
