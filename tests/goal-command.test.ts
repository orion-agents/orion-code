import { isTargetCommand, parseTargetCommand } from '../src/commands/target-command';

describe('/goal v0.2 command parsing', () => {
  it.each([' /goal ', '/goal status'])(`parses %s as status`, input => {
    expect(parseTargetCommand(input)).toEqual({
      ok: true,
      input: { type: 'goal_control', action: 'status' },
    });
  });

  it.each(['pause', 'resume', 'clear'] as const)('parses /goal %s', action => {
    expect(parseTargetCommand(`/goal ${action}`)).toEqual({
      ok: true,
      input: { type: 'goal_control', action },
    });
  });

  it('treats the remaining text as a create objective', () => {
    expect(parseTargetCommand('/goal fix all failing tests')).toEqual({
      ok: true,
      input: {
        type: 'goal_control',
        action: 'create',
        objective: 'fix all failing tests',
      },
    });
  });

  it('bounds objective size', () => {
    const result = parseTargetCommand(`/goal ${'x'.repeat(4_001)}`);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('max 4000');
  });

  it.each([
    '/goal exit',
    '/goal confirm criterion-1',
    '/goal edit revised',
    '/goal replace revised',
    '/goal clear --yes',
  ])('rejects removed mutation %s', input => {
    const result = parseTargetCommand(input);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('Unsupported Goal command');
  });

  it('parses budget updates and explicit budget flags on creation', () => {
    const budget = { maxTokens: 5000, maxElapsedMs: 30000 };
    expect(parseTargetCommand('/goal budget --max-tokens 5000 --max-elapsed-ms 30000')).toEqual({
      ok: true,
      input: { type: 'goal_control', action: 'budget', budget },
    });
    expect(
      parseTargetCommand('/goal --max-tokens 5000 --max-elapsed-ms 30000 -- Verify progress')
    ).toEqual({
      ok: true,
      input: { type: 'goal_control', action: 'create', objective: 'Verify progress', budget },
    });
  });

  it.each([
    '/goal budget 5000',
    '/goal budget --max-tokens 0',
    '/goal budget --max-tokens 9007199254740992',
    '/goal budget --max-elapsed-ms 20 --max-elapsed-ms 30',
    '/goal --max-tokens 20 objective without a delimiter',
  ])('rejects an ambiguous or invalid budget in %s', input => {
    expect(parseTargetCommand(input).ok).toBe(false);
  });

  it('breaking-cut removes the /target alias', () => {
    expect(isTargetCommand('/target status')).toBe(false);
    expect(parseTargetCommand('/target status')).toEqual({
      ok: false,
      error: 'Usage: /goal [objective|status|pause|resume|budget|clear]',
    });
    expect(isTargetCommand('/goal status')).toBe(true);
  });
});
