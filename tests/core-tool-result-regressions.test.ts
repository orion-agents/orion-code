import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import type { ToolContext } from '../src/framework/tool';
import { coreTool as editFile } from '../src/tools/core/edit-file';
import { coreTool as execCommand } from '../src/tools/core/exec-command';
import { coreTool as grep } from '../src/tools/core/grep';

describe('first-party tool result regressions', () => {
  let temp: string;
  let context: ToolContext;
  let originalConfigDir: string | undefined;

  beforeEach(() => {
    temp = mkdtempSync(join(tmpdir(), 'orion-tool-regression-'));
    context = { cwd: join(temp, 'workspace'), config: { name: 'orion', mode: 'build' } };
    mkdirSync(context.cwd);
    originalConfigDir = process.env.ORION_CODE_CONFIG_DIR;
    process.env.ORION_CODE_CONFIG_DIR = join(temp, 'config');
  });

  afterEach(() => {
    if (originalConfigDir === undefined) delete process.env.ORION_CODE_CONFIG_DIR;
    else process.env.ORION_CODE_CONFIG_DIR = originalConfigDir;
    rmSync(temp, { recursive: true, force: true });
  });

  test.each(['\n', '\r\n'])(
    'edits the previewed fuzzy line with %j separators (#394)',
    async newline => {
      const file = join(context.cwd, 'target.ts');
      const description = 'const description = "note:    const value = 5;";';
      const source = [description, '    const value = 5;', '    keep();', ''].join(newline);
      writeFileSync(file, source);
      const args = {
        path: 'target.ts',
        old_string: '      const value = 5;',
        new_string: '    const value = 7;\n    changed();',
        fuzzy_match: true,
      };

      const preview = await editFile.execute({ ...args, preview: true }, context);
      expect(preview.metadata?.candidates).toEqual([
        expect.objectContaining({
          line: 2,
          match: '    const value = 5;',
          contextBefore: description,
        }),
      ]);
      expect(readFileSync(file, 'utf8')).toBe(source);
      expect(await editFile.execute(args, context)).toMatchObject({ success: true });
      expect(readFileSync(file, 'utf8')).toBe(
        [description, '    const value = 7;', '    changed();', '    keep();', ''].join(newline)
      );
    }
  );

  test('keeps ambiguous fuzzy edits read-only (#394)', async () => {
    const file = join(context.cwd, 'target.ts');
    const source = 'unchanged();\n  value();\n    value();\n';
    writeFileSync(file, source);
    const args = {
      path: 'target.ts',
      old_string: '      value();',
      new_string: '  update();',
      fuzzy_match: true,
    };

    const preview = await editFile.execute({ ...args, preview: true }, context);
    expect(preview.metadata?.candidates).toEqual([
      expect.objectContaining({ line: 2, match: '  value();' }),
      expect.objectContaining({ line: 3, match: '    value();' }),
    ]);
    expect(await editFile.execute(args, context)).toMatchObject({
      success: false,
      error: expect.stringContaining('2 candidates'),
    });
    expect(readFileSync(file, 'utf8')).toBe(source);
  });

  test('retains stdout, stderr and exit status from an ordinary failed command (#395)', async () => {
    writeFileSync(join(context.cwd, 'present.txt'), 'fixture progress\n');

    const result = await execCommand.execute({ command: 'cat present.txt missing.txt' }, context);

    expect(result).toMatchObject({ success: false, error: 'Command exited with code 1' });
    expect(result.output).toMatch(/\[stderr\]\n.*missing\.txt.*\n\[stdout\]\nfixture progress/u);
    expect(await execCommand.execute({ command: 'cat present.txt' }, context)).toMatchObject({
      success: true,
      output: 'fixture progress',
    });
    const stderrOnly = await execCommand.execute({ command: 'cat missing.txt' }, context);
    expect(stderrOnly.success).toBe(false);
    expect(stderrOnly.output).toContain('missing.txt');
    expect(stderrOnly.output).not.toContain('[stdout]');
  });

  test('keeps both UTF-8 streams within a shared failure limit (#395)', async () => {
    writeFileSync(
      join(context.cwd, 'emit.cjs'),
      `process.stdout.write('进度🙂'.repeat(1000) + '\\nstdout assertion summary');
       process.stderr.write('诊断🚀'.repeat(1000) + '\\nstderr failure location');
       process.exitCode = 3;`
    );

    const result = await execCommand.execute(
      { command: 'node emit.cjs', maxOutput: 1024 },
      context
    );

    expect(result).toMatchObject({ success: false, error: 'Command exited with code 3' });
    expect(result.output).toContain('诊断🚀');
    expect(result.output).toContain('进度🙂');
    expect(result.output).toContain('stderr truncated');
    expect(result.output).toContain('stdout truncated');
    expect(result.output).toContain('stdout assertion summary');
    expect(result.output).toContain('stderr failure location');
    expect(result.output).not.toContain('\ufffd');
    expect(Buffer.byteLength(result.output, 'utf8')).toBeLessThanOrEqual(1024);
  });

  test('keeps both streams captured before a command timeout (#395)', async () => {
    const result = await execCommand.execute(
      {
        command: "printf 'fixture progress'; printf 'fixture diagnosis' >&2; sleep 5",
        timeout: 500,
      },
      context
    );

    expect(result).toMatchObject({ success: false, error: expect.stringContaining('timed out') });
    expect(result.output).toContain('[stderr]\nfixture diagnosis');
    expect(result.output).toContain('[stdout]\nfixture progress');
  });

  test('counts matches independently of context groups and merges overlap (#396)', async () => {
    const dir = join(context.cwd, 'nested');
    mkdirSync(dir);
    writeFileSync(
      join(dir, 'spaced.txt'),
      Array.from({ length: 30 }, (_, index) => `before\nFINDME ${index}\nafter\nother`).join('\n')
    );
    writeFileSync(join(dir, 'adjacent.txt'), 'before\nFINDME a\nFINDME b\nafter\n');

    const spaced = await grep.execute(
      { pattern: 'FINDME', path: 'nested/spaced.txt', context: 1 },
      context
    );
    expect(spaced.metadata?.returnedMatches).toBe(30);
    expect(spaced.output.match(/^  >\d+:/gmu)).toHaveLength(30);
    expect(spaced.summary).toBe('30 matches');
    expect(spaced.output).toContain('nested/spaced.txt:2:');

    const adjacent = await grep.execute(
      { pattern: 'FINDME', path: 'nested', glob: 'adjacent.txt', context: 1 },
      context
    );
    expect(adjacent.metadata?.returnedMatches).toBe(2);
    expect(adjacent.output).toBe(
      'nested/adjacent.txt:2:\n   1: before\n  >2: FINDME a\n  >3: FINDME b\n   4: after\n'
    );
    expect(
      await grep.execute({ pattern: 'ABSENT', path: 'nested', context: 1 }, context)
    ).toMatchObject({
      output: 'No matches found',
      metadata: { returnedMatches: 0 },
    });
  });

  test('reports independently omitted matches and context rows across files (#396)', async () => {
    writeFileSync(join(context.cwd, 'a.txt'), 'context only\n'.repeat(450) + 'MATCH\n'.repeat(50));
    writeFileSync(join(context.cwd, 'b.txt'), 'MATCH\n'.repeat(50) + 'MATCH OMITTED\n');

    const result = await grep.execute({ pattern: 'MATCH', context: 999 }, context);

    expect(result.metadata).toMatchObject({
      returnedMatches: 100,
      matchCountLowerBound: 101,
      contextTruncated: true,
    });
    expect(result.output.match(/^  >\d+:/gmu)).toHaveLength(100);
    expect(result.output).not.toContain('MATCH OMITTED');
    expect(result.output).toContain('Showing 100 of at least 101 matching lines');
    expect(result.output).toContain('Context output limited to 400 surrounding lines');
  });
});
