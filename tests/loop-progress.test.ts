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

  it('excludes shell churn and failure masking from evidence observations', () => {
    const progress = new LoopProgress('/repo');
    for (let request = 1; request <= 16; request++) {
      progress.observe({
        name: 'exec_command',
        args: { command: `echo "npm test" && date # ${request}` },
        output: 'filler',
      });
      progress.observe({
        name: 'exec_command',
        args: { command: `npm test --t ${request} || true` },
        output: 'filler',
      });
    }
    expect(progress.observations).toBe(0);
  });

  it('credits a successful direct verification once, even when its output is quiet', () => {
    const progress = new LoopProgress('/repo');
    progress.observe({
      name: 'exec_command',
      args: { command: 'npm test -- src/foo.test.ts', cwd: '.' },
      output: '',
    });
    progress.observe({
      name: 'exec_command',
      args: { command: 'npm test -- src/foo.test.ts', cwd: '/repo' },
      output: 'new timestamp',
    });
    expect(progress.observations).toBe(1);
  });

  it('excludes hypothetical edits and exact no-ops from evidence observations', () => {
    const progress = new LoopProgress('/repo');
    for (let request = 1; request <= 16; request++) {
      progress.observe({
        name: 'edit_file',
        args: {
          path: 'fixture.ts',
          old_string: 'same',
          new_string: `guess ${request}`,
          preview: true,
        },
        fileEdit: true,
        output: 'preview of a proposed edit',
      });
      progress.observe({
        name: 'edit_file',
        args: { path: `file-${request}.ts`, old_string: 'same', new_string: 'same' },
        fileEdit: true,
        output: 'no change',
      });
    }
    expect(progress.observations).toBe(0);
  });

  it('counts new repository facts from direct shell reads and deduplicates the output', () => {
    const progress = new LoopProgress('/repo');
    for (let request = 1; request <= 18; request++) {
      progress.observe({
        name: 'exec_command',
        args: { command: `rg identifier${request} src` },
        output: `src/module-${Math.min(request, 9)}.ts:1:exported API`,
      });
    }
    expect(progress.observations).toBe(9);
  });

  it('counts distinct sed reads without double-counting repeated content', () => {
    const progress = new LoopProgress('/repo');
    for (let request = 1; request <= 20; request++) {
      progress.observe({
        name: 'exec_command',
        args: { command: `sed -n '1,2p' "fixture ${request}.txt"` },
        output: `distinct fixture ${request}`,
      });
    }
    for (let request = 21; request <= 36; request++) {
      progress.observe({
        name: 'exec_command',
        args: { command: `sed -n '1,2p' "fixture ${request}.txt"` },
        output: 'distinct fixture 20',
      });
    }
    expect(progress.observations).toBe(20);
  });

  it('does not credit sed programs or invocations outside bounded line printing', () => {
    const progress = new LoopProgress('/repo');
    const commands = [
      "sed -n '1p'",
      "sed -n '1p' sample.txt > other.txt",
      "sed -i '1p' sample.txt",
    ];
    for (const command of commands) {
      progress.observe({ name: 'exec_command', args: { command }, output: command });
    }
    expect(progress.observations).toBe(0);
  });

  it('ignores read formatting changes and counts new file evidence or intentional edits', () => {
    const progress = new LoopProgress('/repo');
    progress.observe({
      name: 'read_file',
      args: { path: 'fixture.ts' },
      output: 'same content\n\n[... truncated, 16 more lines; showing lines 1-2 of 18]',
    });
    progress.observe({
      name: 'read_file',
      args: { path: './fixture.ts' },
      output: 'same content\n\n[... truncated, 15 more lines; showing lines 2-3 of 18]',
    });
    expect(progress.observations).toBe(1);
    progress.observe({ name: 'read_file', args: { path: 'fixture.ts' }, output: 'new content' });
    expect(progress.observations).toBe(2);
    progress.observe({
      name: 'edit_file',
      args: { path: 'fixture.ts', old_string: 'a', new_string: 'b' },
      output: '',
      fileEdit: true,
    });
    expect(progress.observations).toBe(3);
  });
});
