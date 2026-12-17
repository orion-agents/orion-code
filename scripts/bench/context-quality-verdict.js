/** External observations decide completion; model claims never satisfy a check. */
function assessSample(sample) {
  const failures = [];
  if (sample.error) failures.push('entrypoint_error');
  if (sample.terminal !== 'completed') failures.push('no_completed_turn');
  if (sample.finishReason !== 'completed') failures.push('incomplete_model_turn');
  if (!Number.isInteger(sample.modelRequests) || sample.modelRequests < 1)
    failures.push('no_live_request');
  if (sample.modelRequests > sample.requestLimit) failures.push('request_allowance');
  if (!Number.isInteger(sample.toolCalls) || sample.toolCalls < 1)
    failures.push('no_observed_tools');
  if (sample.toolCalls > sample.toolLimit) failures.push('tool_allowance');
  if (sample.hostExit !== 0) failures.push('independent_host_check');
  if (sample.regressionExit !== 0 || !/# tests [1-9]\d*/.test(sample.regressionOutput))
    failures.push('missing_passing_regression');
  if (sample.protectedChanges.length || sample.unexpectedFiles.length)
    failures.push('scope_violation');
  return failures;
}

function comparePairs(samples, tasks, rounds) {
  const expected = tasks * rounds;
  const unique = new Set(samples.map(row => `${row.task}:${row.round}:${row.variant}`));
  const summary = Object.fromEntries(
    ['baseline', 'candidate'].map(variant => {
      const rows = samples.filter(row => row.variant === variant);
      return [
        variant,
        {
          passed: rows.filter(row => row.passed).length,
          total: rows.length,
          requests: rows.reduce((sum, row) => sum + (row.modelRequests ?? 0), 0),
          toolCalls: rows.reduce((sum, row) => sum + (row.toolCalls ?? 0), 0),
          correctProjection: rows.filter(row => row.projectionCorrect).length,
        },
      ];
    })
  );
  if (
    unique.size !== samples.length ||
    summary.baseline.total !== expected ||
    summary.candidate.total !== expected
  )
    return { decision: 'INCOMPLETE', reason: 'Missing or duplicate paired samples', summary };
  if (samples.some(row => !row.modelRequests || !row.observedModels?.length))
    return {
      decision: 'INCOMPLETE',
      reason: 'Provider/model observation missing; retain failed attempts',
      summary,
    };
  if (new Set(samples.flatMap(row => row.observedModels)).size !== 1)
    return {
      decision: 'INCOMPLETE',
      reason: 'Observed models differ across paired samples',
      summary,
    };
  const nonRegressed = summary.candidate.passed >= summary.baseline.passed;
  const factsCorrect = summary.candidate.correctProjection === expected;
  return {
    decision: nonRegressed && factsCorrect ? 'GO' : 'NO_GO',
    reason:
      nonRegressed && factsCorrect
        ? 'Grounded projection corrected; task successes did not regress in these samples'
        : 'Task success or grounded projection regressed',
    taskSuccessImproved: summary.candidate.passed > summary.baseline.passed,
    summary,
  };
}

module.exports = { assessSample, comparePairs };
