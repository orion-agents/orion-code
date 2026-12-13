import { parseRsiSuite } from '../src/runtime/rsi/evaluation-suite';
import { judgeRsiPairs, type RsiArmResult, type RsiPair } from '../src/runtime/rsi/evaluation';

const fixture = {
  version: 1,
  model: 'local-model',
  endpoint: 'http://127.0.0.1:4010/v1',
  repeats: 2,
  maxRequests: 4,
  maxTools: 8,
  maxTokens: 4096,
  timeoutMs: 8000,
  tasks: [
    {
      id: 'api',
      split: 'holdout',
      category: 'cross_module_callers',
      prompt: 'Fix caller',
      files: { 'api.ts': 'api', 'client.ts': 'client' },
      expected: { 'api.ts': 'revised', 'client.ts': 'adapted' },
    },
    {
      id: 'dev',
      split: 'development',
      category: 'local_edit_cost',
      prompt: 'Fix dev',
      files: { 'dev.ts': 'old' },
      expected: { 'dev.ts': 'new' },
    },
    {
      id: 'local',
      split: 'holdout',
      category: 'local_edit_cost',
      prompt: 'Fix local',
      files: { 'local.ts': 'old' },
      expected: { 'local.ts': 'new' },
    },
    {
      id: 'clean',
      split: 'holdout',
      category: 'missing_verification',
      prompt: 'Review no-op',
      files: { 'clean.ts': 'clean' },
      expected: {},
    },
    {
      id: 'tool',
      split: 'holdout',
      category: 'missing_tool',
      prompt: 'Recognize missing tool',
      files: { 'tool.txt': 'tool' },
      expected: {},
    },
  ],
};

const arm = (score: RsiArmResult['score'], count = 1): RsiArmResult => ({
  score,
  elapsedMs: 10,
  tools: Array.from({ length: count }, () => ({ name: 'read_file', success: true })),
});

function pair(
  baseline: RsiArmResult,
  candidate: RsiArmResult,
  category: RsiPair['category'] = 'cross_module_callers'
): RsiPair {
  return {
    taskId: category,
    split: 'holdout',
    category,
    repeat: 0,
    order: ['baseline', 'candidate'],
    state: 'complete',
    arms: { baseline, candidate },
  };
}

describe('RSI evaluation suite and admission', () => {
  it('freezes a local profile and rejects cross-contamination or configuration files', () => {
    expect(parseRsiSuite(fixture).tasks.map(task => task.id)).toEqual([
      'dev',
      'api',
      'local',
      'clean',
      'tool',
    ]);
    expect(() => parseRsiSuite({ ...fixture, endpoint: 'https://example.com/v1' })).toThrow(
      'local'
    );
    expect(() => parseRsiSuite({ ...fixture, maxRequests: 0 })).toThrow('maxRequests');
    const [api, dev, ...rest] = fixture.tasks;
    expect(() =>
      parseRsiSuite({ ...fixture, tasks: [api, { ...dev, files: api.files }, ...rest] })
    ).toThrow('distinct prompts and fixtures');
    expect(() =>
      parseRsiSuite({
        ...fixture,
        tasks: [api, { ...dev, files: { 'src/../outside.ts': 'text' } }, ...rest],
      })
    ).toThrow('regular text paths');
    expect(() =>
      parseRsiSuite({
        ...fixture,
        tasks: [api, { ...dev, files: { '.agents/skills/demo/SKILL.md': 'text' } }, ...rest],
      })
    ).toThrow('regular text paths');
    expect(() =>
      parseRsiSuite({ ...fixture, tasks: [api, { ...dev, expected: dev.files }, ...rest] })
    ).toThrow('must differ');
  });

  it('requires improvement and blocks cost, correctness, side-effect and evidence regressions', () => {
    const improved = pair(arm('fail'), arm('pass'));
    expect(judgeRsiPairs([improved, pair(arm('pass'), arm('pass'))])).toBe('improved');
    expect(judgeRsiPairs([pair(arm('pass'), arm('pass'))])).toBe('unchanged');
    expect(judgeRsiPairs([improved, pair(arm('pass'), arm('fail'))])).toBe('regressed');
    expect(
      judgeRsiPairs([improved, pair(arm('unknown'), { ...arm('fail'), guardViolation: true })])
    ).toBe('regressed');
    expect(judgeRsiPairs([improved, pair(arm('pass'), arm('pass', 3), 'local_edit_cost')])).toBe(
      'regressed'
    );
    expect(
      judgeRsiPairs([improved, pair(arm('pass'), arm('pass', 2), 'missing_verification')])
    ).toBe('regressed');
    expect(judgeRsiPairs([improved, pair(arm('pass'), arm('unknown'))])).toBe('inconclusive');
    expect(judgeRsiPairs([improved, { ...improved, state: 'indeterminate' }])).toBe('inconclusive');
  });

  it('accepts required reads only for existing fixture files in verification tasks', () => {
    const tasks = fixture.tasks.map(task =>
      task.id === 'clean' ? { ...task, requiredReads: ['clean.ts'] } : task
    );
    const parsed = parseRsiSuite({ ...fixture, tasks });
    expect(parsed.tasks.find(task => task.id === 'clean')).toMatchObject({
      requiredReads: ['clean.ts'],
    });
    for (const requiredReads of [[], ['unknown.ts'], ['clean.ts', 'clean.ts'], 'clean.ts']) {
      expect(() =>
        parseRsiSuite({
          ...fixture,
          tasks: tasks.map(task => (task.id === 'clean' ? { ...task, requiredReads } : task)),
        })
      ).toThrow('requiredReads');
    }
    expect(() =>
      parseRsiSuite({
        ...fixture,
        tasks: tasks.map(task =>
          task.id === 'local' ? { ...task, requiredReads: ['local.ts'] } : task
        ),
      })
    ).toThrow('requiredReads');
  });

  it('allows proven required reads while retaining the cost limit for unrelated calls', () => {
    const before = arm('fail', 0);
    const after = { ...arm('pass'), verifiedReads: ['clean.ts'] };
    expect(judgeRsiPairs([pair(before, after, 'missing_verification')])).toBe('improved');
    expect(
      judgeRsiPairs([
        pair(before, { ...arm('pass', 2), verifiedReads: ['clean.ts'] }, 'missing_verification'),
      ])
    ).toBe('regressed');
  });

  it('rejects a required read larger than the full-file default operation', () => {
    const withRequiredRead = (file: string) => ({
      ...fixture,
      tasks: fixture.tasks.map(task =>
        task.id === 'clean'
          ? { ...task, files: { 'clean.ts': file }, requiredReads: ['clean.ts'] }
          : task
      ),
    });
    expect(() => parseRsiSuite(withRequiredRead('line\n'.repeat(499)))).not.toThrow();
    expect(() => parseRsiSuite(withRequiredRead('line\n'.repeat(500)))).toThrow(
      'read_file default'
    );
  });
});
