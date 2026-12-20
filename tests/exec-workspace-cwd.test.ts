import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { ToolContext } from '../src/framework/tool';
import { coreTool as execCommand } from '../src/tools/core/exec-command';

describe('exec workspace cwd normalization', () => {
  let temporary: string;
  let context: ToolContext;
  let previousConfig: string | undefined;
  beforeEach(() => {
    temporary = realpathSync(mkdtempSync(join(tmpdir(), 'orion-cwd-')));
    const cwd = join(temporary, 'workspace');
    mkdirSync(cwd);
    mkdirSync(join(cwd, 'nested'));
    mkdirSync(join(temporary, 'outside'));
    context = { cwd, config: { name: 'orion', mode: 'build' } };
    previousConfig = process.env.ORION_CODE_CONFIG_DIR;
    process.env.ORION_CODE_CONFIG_DIR = join(temporary, 'config');
  });
  afterEach(() => {
    if (previousConfig === undefined) delete process.env.ORION_CODE_CONFIG_DIR;
    else process.env.ORION_CODE_CONFIG_DIR = previousConfig;
    rmSync(temporary, { recursive: true, force: true });
  });

  test.each(['root', 'absolute-child', 'relative-child'])(
    'runs in a contained %s cwd',
    async kind => {
      const cwd =
        kind === 'root'
          ? context.cwd
          : kind === 'absolute-child'
            ? join(context.cwd, 'nested')
            : 'nested';
      const result = await execCommand.execute({ command: 'pwd -P', cwd }, context);
      expect(result.success).toBe(true);
      expect(result.output.trim()).toBe(
        kind === 'root' ? context.cwd : join(context.cwd, 'nested')
      );
    }
  );

  test.each(['absolute', 'relative', 'symlink'])(
    'does not start commands through an outside %s cwd',
    async kind => {
      const outside = join(temporary, 'outside');
      symlinkSync(outside, join(context.cwd, 'escape'));
      const cwd = kind === 'absolute' ? outside : kind === 'relative' ? '../outside' : 'escape';
      const result = await execCommand.execute(
        { command: 'printf SHOULD_NOT_EXECUTE', cwd },
        context
      );
      expect(result.success).toBe(false);
      expect(result.output).toBe('');
    }
  );
});
