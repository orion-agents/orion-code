import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  GlobalConfigDocumentValidationError,
  loadGlobalConfig,
  parseGlobalConfigDocumentStrict,
  saveGlobalConfig,
  updateGlobalConfig,
} from '../src/services/global-config';
import { loadConfig } from '../src/services/config';
import { SettingsDocumentRepository } from '../src/services/settings-document-repository';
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
    'defaultModel: first\ndefaultModel: second\n',
    '"defaultModel": first\n"defaultModel": second\n',
    'sandbox:\n  profile: read-only\n  profile: none\n',
    '{defaultModel: first, defaultModel: second}',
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
    'toolConfirmation: allow',
    'firstStartTime: 2026-11-30',
    'userId: legacy-id',
    'projects: {/repo: {lastModel: legacy}}',
    'subagents: {maxTurnsPerTask: 6}',
    'allowedTools: ["allow:*"]',
    'projects: {/repo: {allowedTools: [read_file]}}',
    'projects: {/repo: {hasTrustDialogAccepted: true}}',
    'ui: {confirmations: interactive}',
    'ui: {statusLine: [mode, permission]}',
    'apiKey: secret',
    'apiBaseUrl: https://invalid.example',
    'web: {appearance: {theme: dark}}',
    'ui: {renderer: tui}',
    'ui: {unknown: true}',
    'ui: {keymap: {unknown: [tab]}}',
    'sandbox: {allowNetwrok: true}',
    'projects: {/repo: {unknown: true}}',
    'agentLoop: {budget: {maxCalls: 1}}',
    'agentLoop: {budget: {maxLlmRequestsPerUserTurn: 1, maxCalls: 1}}',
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

  test.each([
    ['anthropic-messages', {}, 'providers.*.protocol'],
    ['openai-completions', { temperatureMode: 'unsupported' }, 'models.*.temperatureMode'],
    ['openai-completions', { cost: { input: 1, output: 2 } }, 'models.*.cost'],
  ])('rejects unsupported provider or model options at %s %j', (protocol, options, field) => {
    const content = JSON.stringify({
      providers: [
        { id: 'fixture', baseUrl: 'https://example.invalid/v1', apiKey: '$KEY', protocol },
      ],
      models: [{ id: 'fixture', provider: 'fixture', model: 'wire-model', ...options }],
    });

    expect(() => parseGlobalConfigDocumentStrict(content)).toThrow(
      `Invalid Orion configuration field: ${field}`
    );
  });

  test('loads Goal continuation policy and merges total budget overrides without dropping fields', () => {
    const source = `agentLoop:
  continuation: manual
  budgetPolicy: fixed
  goalBudget:
    maxTokens: 2000
    maxElapsedMs: 30000
  budget:
    maxLlmRequestsPerUserTurn: 5
    maxToolCallsPerUserTurn: 9
    maxReadOnlyFragmentation: 2
    maxModelVisibleToolBytes: 32768
`;
    writeFileSync(path, source);
    expect(loadConfig({ agentLoop: { goalBudget: { maxTokens: 4000 } } }).agentLoop).toEqual({
      continuation: 'manual',
      goalBudget: { maxTokens: 4000, maxElapsedMs: 30000 },
      budget: { maxModelVisibleToolBytes: 32768 },
    });
    expect(readFileSync(path, 'utf8')).toBe(source);

    updateGlobalConfig({ defaultEffort: 'low' });
    const saved = readFileSync(path, 'utf8');
    expect(saved).not.toMatch(
      /budgetPolicy|maxLlmRequestsPerUserTurn|maxToolCallsPerUserTurn|maxReadOnlyFragmentation/u
    );
    expect(parseGlobalConfigDocumentStrict(saved).agentLoop).toEqual({
      continuation: 'manual',
      goalBudget: { maxTokens: 2000, maxElapsedMs: 30000 },
      budget: { maxModelVisibleToolBytes: 32768 },
    });
  });

  test.each([
    '- a\n- b',
    'just a scalar',
    'null',
    '',
    'defaultModel: !custom secret',
    'defaultModel: !!timestamp 2026-11-30',
    'ui: &cycle {keymap: *cycle}',
  ])('rejects non-mappings, unsupported tags and cycles: %s', content => {
    expect(() => parseGlobalConfigDocumentStrict(content)).toThrow(
      GlobalConfigDocumentValidationError
    );
  });

  test('keeps a plain date scalar as a string rather than a Date object', () => {
    expect(parseGlobalConfigDocumentStrict('defaultModel: 2026-11-30')).toEqual({
      defaultModel: '2026-11-30',
    });
  });

  test('includes an actionable YAML reason without exposing source text or unknown tags', () => {
    writeFileSync(path, 'defaultModel: NEVER_SHOW_ME\ndefaultModel: another\n');
    expect(() => loadGlobalConfig()).toThrow(
      `Invalid Orion configuration field: yaml:2:1 in ${path} (duplicated mapping key)`
    );
    const repository = SettingsDocumentRepository.create();
    try {
      expect(repository.read().diagnostic?.message).toContain('duplicated mapping key');
      writeFileSync(path, 'defaultModel: !NEVER_SHOW_THIS_TAG a\n');
      const message = repository.read().diagnostic?.message ?? '';
      expect(message).toContain('invalid YAML syntax');
      expect(message).not.toContain('NEVER_SHOW_THIS_TAG');
    } finally {
      repository.close();
    }
  });

  test('never falls back or overwrites invalid startup configuration', () => {
    const bytes = 'providers:\n  - apiKey: NEVER_LOG_THIS\n   invalid: [';
    writeFileSync(path, bytes);
    for (const operation of [
      () => loadConfig(),
      () => updateGlobalConfig({ defaultModel: 'replacement' }),
      () => saveGlobalConfig({ defaultModel: 'replacement' }),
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
    expect(readFileSync(path, 'utf8')).toBe(bytes);
  });

  test('Settings writes canonical YAML and preserves CAS and provider credentials', () => {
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
      '',
    ].join('\n');
    writeFileSync(path, source);
    const repository = SettingsDocumentRepository.create();
    try {
      const revision = repository.read().revision;
      repository.persist('/repo', revision, [
        { op: 'set', key: 'defaults.globalEffort', value: 'low' },
      ]);
      const output = readFileSync(path, 'utf8');
      expect(output).toContain('defaultEffort: low');
      expect(output.trimStart()).not.toMatch(/^[{[]/u);
      expect(output).not.toContain('#');
      expect(parseGlobalConfigDocumentStrict(output).providers).toEqual(
        parseGlobalConfigDocumentStrict(source).providers
      );
      expect(loadConfig().toolConfirmation).toBe('allow');
      expect(() =>
        repository.persist('/repo', revision, [
          { op: 'set', key: 'defaults.globalEffort', value: 'high' },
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
