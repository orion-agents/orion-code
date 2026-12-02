import { LoopProgress } from '../src/framework/loop-progress';
import { classifyDirectVerificationCommand } from '../src/framework/verification-command';

describe('request-scoped loop evidence', () => {
  it('classifies check commands and ignores check discovery or failure-masking commands', () => {
    expect(classifyDirectVerificationCommand('python3 -m pytest tests/')).toBe('test');
    expect(classifyDirectVerificationCommand('npm run build')).toBe('build');
    expect(classifyDirectVerificationCommand('npx eslint src/')).toBe('lint');
    expect(classifyDirectVerificationCommand('npx tsc --noEmit')).toBe('typecheck');
    expect(classifyDirectVerificationCommand('git diff --cached --check')).toBe('diff');
    expect(classifyDirectVerificationCommand("test -f 'output file.txt'")).toBe('generic');
    const insufficient = [
      'echo "npm test"',
      'npm test || true',
      'npm test &',
      'test -f output.txt || true',
      'npm test -- --passWithNoTests',
      'pytest --collect-only',
      'npx jest --listTests',
      'npx tsc -v',
      'vitest list',
    ];
    expect(insufficient.map(classifyDirectVerificationCommand)).toEqual(
      insufficient.map(() => undefined)
    );
  });

  it('ignores generic successful shell churn and commands that mask verification failure', () => {
    const progress = new LoopProgress('/repo');
    for (let request = 1; request <= 16; request++) {
      progress.observe(
        {
          name: 'exec_command',
          args: { command: `echo "npm test" && date # ${request}` },
          output: 'filler',
        },
        request
      );
      progress.observe(
        {
          name: 'exec_command',
          args: { command: `npm test --t ${request} || true` },
          output: 'filler',
        },
        request
      );
      if (request === 8) expect(progress.checkpoint(request)).toBe('recover');
    }
    expect(progress.checkpoint(16)).toBe('stop');
  });

  it('credits a successful direct verification once, even when its output is quiet', () => {
    const progress = new LoopProgress('/repo');
    expect(progress.checkpoint(8)).toBe('recover');
    progress.observe(
      {
        name: 'exec_command',
        args: { command: 'npm test -- src/foo.test.ts', cwd: '.' },
        output: '',
      },
      12
    );
    progress.observe(
      {
        name: 'exec_command',
        args: { command: 'npm test -- src/foo.test.ts', cwd: '/repo' },
        output: 'new timestamp',
      },
      19
    );
    expect(progress.checkpoint(19)).toBe('working');
    expect(progress.checkpoint(20)).toBe('recover');
    expect(progress.checkpoint(28)).toBe('stop');
  });

  it('does not extend a stalled loop for hypothetical edits and exact no-ops', () => {
    const progress = new LoopProgress('/repo');
    for (let request = 1; request <= 16; request++) {
      progress.observe(
        {
          name: 'edit_file',
          args: {
            path: 'fixture.ts',
            old_string: 'same',
            new_string: `guess ${request}`,
            preview: true,
          },
          fileEdit: true,
          output: 'preview of a proposed edit',
        },
        request
      );
      progress.observe(
        {
          name: 'edit_file',
          args: { path: `file-${request}.ts`, old_string: 'same', new_string: 'same' },
          fileEdit: true,
          output: 'no change',
        },
        request
      );
      if (request === 8) expect(progress.checkpoint(request)).toBe('recover');
    }
    expect(progress.checkpoint(16)).toBe('stop');
  });

  it('counts new repository facts from direct shell reads and deduplicates the output', () => {
    const progress = new LoopProgress('/repo');
    for (let request = 1; request <= 18; request++) {
      progress.observe(
        {
          name: 'exec_command',
          args: { command: `rg identifier${request} src` },
          output: `src/module-${Math.min(request, 9)}.ts:1:exported API`,
        },
        request
      );
      if (request <= 16) expect(progress.checkpoint(request)).toBe('working');
      if (request === 17) expect(progress.checkpoint(request)).toBe('recover');
    }
    expect(progress.checkpoint(25)).toBe('stop');
  });

  it('keeps reading distinct sed line ranges and stops when the output repeats', () => {
    const progress = new LoopProgress('/repo');
    for (let request = 1; request <= 20; request++) {
      progress.observe(
        {
          name: 'exec_command',
          args: { command: `sed -n '1,2p' "fixture ${request}.txt"` },
          output: `distinct fixture ${request}`,
        },
        request
      );
      expect(progress.checkpoint(request)).toBe('working');
    }
    for (let request = 21; request <= 36; request++) {
      progress.observe(
        {
          name: 'exec_command',
          args: { command: `sed -n '1,2p' "fixture ${request}.txt"` },
          output: 'distinct fixture 20',
        },
        request
      );
      if (request === 28) expect(progress.checkpoint(request)).toBe('recover');
    }
    expect(progress.checkpoint(36)).toBe('stop');
  });

  it('does not credit sed programs or invocations outside bounded line printing', () => {
    const progress = new LoopProgress('/repo');
    const commands = [
      "sed -n '1p'",
      "sed -n '1p' sample.txt > other.txt",
      "sed -i '1p' sample.txt",
    ];
    for (const [index, command] of commands.entries()) {
      progress.observe({ name: 'exec_command', args: { command }, output: command }, index + 1);
    }
    expect(progress.checkpoint(8)).toBe('recover');
    expect(progress.checkpoint(16)).toBe('stop');
  });

  it('ignores read formatting changes and counts new file evidence or intentional edits', () => {
    const progress = new LoopProgress('/repo');
    progress.observe(
      {
        name: 'read_file',
        args: { path: 'fixture.ts' },
        output: 'same content\n\n[... truncated, 16 more lines; showing lines 1-2 of 18]',
      },
      1
    );
    progress.observe(
      {
        name: 'read_file',
        args: { path: './fixture.ts' },
        output: 'same content\n\n[... truncated, 15 more lines; showing lines 2-3 of 18]',
      },
      8
    );
    expect(progress.checkpoint(9)).toBe('recover');
    progress.observe(
      { name: 'read_file', args: { path: 'fixture.ts' }, output: 'new content' },
      10
    );
    expect(progress.checkpoint(17)).toBe('working');
    progress.observe(
      {
        name: 'edit_file',
        args: { path: 'fixture.ts', old_string: 'a', new_string: 'b' },
        output: '',
        fileEdit: true,
      },
      18
    );
    expect(progress.checkpoint(25)).toBe('working');
    expect(progress.checkpoint(26)).toBe('recover');
  });
});
