import {
  classifyDirectVerificationCommand,
  classifyVerificationSelector,
  describeCargoTestProbe,
  describeEmptyCargoTest,
  verificationToolStatus,
} from '../src/framework/verification-command';
import { describeCompoundVerification } from '../src/runtime/verification-feedback';

describe('Shell verification feedback', () => {
  const testCommand = "python3 -m pytest 'tests/test fixture.py' -q";

  test.each(['tail -5', 'tail -n 5', 'head -n5'])(
    'suggests the original direct check for the display-only filter %s',
    filter => {
      expect(
        describeCompoundVerification(`${testCommand} 2>&1|${filter}`, {
          cwd: 'packages/a',
          maxOutput: 2048,
        })
      ).toMatchObject({
        kind: 'test',
        status: 'unverified',
        reason: 'shell_pipeline',
        retry: {
          tool: 'exec_command',
          args: { command: testCommand, cwd: 'packages/a', maxOutput: 2048 },
        },
      });
    }
  );

  test.each(["'", '"'])('preserves a literal pipe inside %s-quoted arguments', quote => {
    const command = `python3 -m pytest ${quote}tests/test_pipe|case.py${quote} -q`;
    expect(classifyDirectVerificationCommand(command)).toBe('test');
    expect(
      describeCompoundVerification(`${command} 2>&1 | tail -5`, {
        cwd: 'packages/a',
        timeout: 90_000,
        maxOutput: 100_000,
      })
    ).toMatchObject({
      kind: 'test',
      status: 'unverified',
      reason: 'shell_pipeline',
      retry: {
        tool: 'exec_command',
        args: { command, cwd: 'packages/a', timeout: 90_000, maxOutput: 4096 },
      },
    });
  });

  test.each([
    'pytest | tail -5 && echo extra',
    'set -o pipefail; pytest | tail -5',
    'cat input.txt | pytest',
    'pytest | tail -5 > report.txt',
    'pytest | tail -5 fixtures.txt',
    'pytest | tail -5 $(printf suffix)',
    'pytest | echo',
    'pytest -o cache_dir=cache\\ | tail -5',
    'pytest -o cache_dir=cache\\ 2>&1 | tail -5',
    'pytest "${PYTEST_FLAGS}" | tail -5',
    'pytest "$(printf selector)" | tail -5',
  ])('reports an uncertain test result without rewriting %s', command => {
    const feedback = describeCompoundVerification(command, {});
    expect(feedback).toMatchObject({
      kind: 'test',
      status: 'unverified',
      reason: 'shell_pipeline',
    });
    expect(feedback?.retry).toBeUndefined();
  });

  test.each([
    "printf 'pytest | tail -5'",
    'echo pytest \\| tail -5',
    'pytest --help | tail -5',
    'pytest --collect-only | tail -5',
    'node report.js | tail -5',
  ])('does not invent a check for %s', command => {
    expect(describeCompoundVerification(command, {})).toBeUndefined();
  });

  test('ignores shell syntax and options inside a comment', () => {
    const command = 'pytest -q # --help | tail -5';
    expect(classifyDirectVerificationCommand(command)).toBe('test');
    expect(describeCompoundVerification(command, {})).toBeUndefined();
  });

  test.each(['--cache-show -q', '--markers', '--fixtures', '--fixtures-per-test', '-qV', '-qh'])(
    'does not treat pytest %s as a test run',
    option => {
      const command = `python3 -m pytest ${option}`;
      expect(classifyDirectVerificationCommand(command)).toBeUndefined();
      expect(describeCompoundVerification(`${command} | tail -5`, {})).toBeUndefined();
    }
  );

  test.each([
    'cargo test --offline -- --list',
    'cargo test -- --list --test',
    'cargo test -- --bench',
    'cargo test -- --bench --skip --test',
    'cargo test --no-run',
  ])('does not count %s as test execution', command => {
    expect(classifyDirectVerificationCommand(command)).toBeUndefined();
    expect(classifyVerificationSelector(command)).toBeUndefined();
    expect(describeCompoundVerification(`${command} | tail -5`, {})).toBeUndefined();
  });

  test.each([
    'cargo test --offline passing',
    'cargo test -- --bench --test',
    'cargo test -- --skip --list',
    'cargo test -- --logfile --bench',
  ])('keeps %s as a test execution', command => {
    expect(classifyDirectVerificationCommand(command)).toBe('test');
    expect(classifyVerificationSelector(command)).toBe('test');
  });

  test.each(['cargo test --offline -- --list', 'cargo test -- --bench'])(
    'explains the non-testing mode for %s without recommending a retry',
    command => {
      const feedback = describeCargoTestProbe(command);
      expect(verificationToolStatus(feedback)).toEqual({
        kind: 'test',
        status: 'unverified',
        reason: 'test_execution_disabled',
      });
      expect(feedback?.message).toContain('runs zero unit tests');
      expect(feedback?.retry).toBeUndefined();
    }
  );

  test.each([
    'cargo test -- --list | tail -5',
    'cargo test -- --list && cargo test',
    'cargo test -- --skip --list',
    'cargo test -- --bench --test',
    'cargo test --no-run',
    'cargo test --no-run -- --list',
    'cargo test --help -- --list',
  ])('keeps the Cargo mode diagnostic out of %s', command => {
    expect(describeCargoTestProbe(command)).toBeUndefined();
  });

  test('requires complete zero-test libtest reports for every target', () => {
    const empty =
      'running 0 tests\n\ntest result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 2 filtered out; finished in 0.00s';
    expect(describeEmptyCargoTest(`${empty}\r\n\r\n${empty}`)).toMatchObject({
      kind: 'test',
      status: 'unverified',
      reason: 'no_tests_executed',
    });
    expect(describeEmptyCargoTest(`${empty}\n\nrunning 1 test`)).toBeUndefined();
    expect(describeEmptyCargoTest(`${empty}\n[... stdout truncated]\n${empty}`)).toBeUndefined();
  });

  test('keeps a masked exit out of verification and gives no re-run for a secret-bearing cwd', () => {
    expect(describeCompoundVerification('pytest || true', {})).toMatchObject({
      status: 'unverified',
      kind: 'test',
      reason: 'compound_shell',
    });
    expect(
      describeCompoundVerification('pytest | tail -5', { cwd: 'API_KEY=sk-fixture-secret' })?.retry
    ).toBeUndefined();
  });
});
