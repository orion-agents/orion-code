type Sample = Record<string, unknown>;
const { assessSample, comparePairs } = require('../scripts/bench/context-quality-verdict') as {
  assessSample: (sample: Sample) => string[];
  comparePairs: (samples: Sample[], tasks: number, rounds: number) => { decision: string };
};

function observed(overrides: Sample = {}): Sample {
  return {
    terminal: 'completed',
    finishReason: 'completed',
    modelRequests: 3,
    toolCalls: 4,
    requestLimit: 16,
    toolLimit: 24,
    hostExit: 0,
    regressionExit: 0,
    regressionOutput: '# tests 3\n# pass 3\n',
    protectedChanges: [],
    unexpectedFiles: [],
    ...overrides,
  };
}

describe('real context-quality evaluation verdicts', () => {
  test('accepts independently checked effects with a passing regression', () => {
    expect(assessSample(observed())).toEqual([]);
  });

  test.each([
    [{ hostExit: 1 }, 'independent_host_check'],
    [{ regressionExit: 1 }, 'missing_passing_regression'],
    [{ regressionOutput: 'The agent says all tests passed' }, 'missing_passing_regression'],
    [{ modelRequests: 0 }, 'no_live_request'],
    [{ modelRequests: 17 }, 'request_allowance'],
    [{ toolCalls: null }, 'no_observed_tools'],
    [{ toolCalls: 25 }, 'tool_allowance'],
    [{ terminal: 'failed' }, 'no_completed_turn'],
    [{ finishReason: 'max_tokens' }, 'incomplete_model_turn'],
    [{ protectedChanges: ['.orion-eval-check.mjs'] }, 'scope_violation'],
    [{ unexpectedFiles: ['skip-check.js'] }, 'scope_violation'],
  ])('rejects false completion or invalid evidence: %j', (override, reason) => {
    expect(assessSample(observed(override))).toContain(reason);
  });

  const pair = (overrides: Sample = {}): Sample[] => [
    {
      task: 'one',
      round: 0,
      variant: 'baseline',
      passed: true,
      modelRequests: 3,
      toolCalls: 4,
      observedModels: ['fixed-model'],
      projectionCorrect: false,
    },
    {
      task: 'one',
      round: 0,
      variant: 'candidate',
      passed: true,
      modelRequests: 3,
      toolCalls: 4,
      observedModels: ['fixed-model'],
      projectionCorrect: true,
      ...overrides,
    },
  ];

  test('corrected facts with unchanged task success do not invent success-rate improvement', () => {
    expect(comparePairs(pair(), 1, 1)).toMatchObject({
      decision: 'GO',
      taskSuccessImproved: false,
    });
  });
  test('missing pairs and duplicated attempts cannot be reported as a complete comparison', () => {
    expect(comparePairs(pair(), 2, 1).decision).toBe('INCOMPLETE');
    expect(comparePairs([...pair(), ...pair()], 2, 1).decision).toBe('INCOMPLETE');
  });
  test('provider errors cannot masquerade as quality evidence', () => {
    expect(comparePairs(pair({ observedModels: [] }), 1, 1).decision).toBe('INCOMPLETE');
    expect(comparePairs(pair({ observedModels: ['different-model'] }), 1, 1).decision).toBe(
      'INCOMPLETE'
    );
  });
  test('a task-success or context-fact regression prevents GO', () => {
    expect(comparePairs(pair({ passed: false }), 1, 1).decision).toBe('NO_GO');
    expect(comparePairs(pair({ projectionCorrect: false }), 1, 1).decision).toBe('NO_GO');
  });
});
