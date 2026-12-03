import { spawnSync } from 'child_process';
import { join } from 'path';

function findPython(): string | undefined {
  for (const candidate of [process.env.ORION_RELEASE_PYTHON, 'python3', '/usr/bin/python3']) {
    if (!candidate) continue;
    const result = spawnSync(candidate, ['--version'], { timeout: 3000, encoding: 'utf8' });
    if (result.status === 0) return candidate;
  }
  return undefined;
}

describe('print pipeline with a canonical YAML profile', () => {
  const python = findPython();
  const maybeIt = python ? it : it.skip;

  maybeIt(
    'prints text/JSON/stdin and enforces workspace boundaries with default tool access',
    () => {
      const root = join(__dirname, '..');
      const result = spawnSync(python!, [join(root, 'scripts/smoke/print-mode-smoke.py')], {
        cwd: root,
        env: {
          ...process.env,
          // CI builds the same checkout before Jest. Reuse it across fresh CLI processes.
          ORION_BIN:
            process.env.ORION_PRINT_SMOKE_USE_BUILD === '1' ? join(root, 'bin', 'orion') : '',
          ORION_REQUIRE_BOUND_RUNNER: '0',
          ORION_CODE_DISABLE_ENV_FILES: '1',
        },
        timeout: 100_000,
        encoding: 'utf8',
        maxBuffer: 2 * 1024 * 1024,
      });
      expect({ status: result.status, stdout: result.stdout, stderr: result.stderr }).toEqual(
        expect.objectContaining({ status: 0 })
      );
      expect(result.stdout).toContain('PRINT_MODE_SMOKE_OK');
    },
    105_000
  );
});
