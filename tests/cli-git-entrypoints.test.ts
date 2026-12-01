import { execFileSync, spawnSync } from 'child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';

const repo = resolve(__dirname, '..');

test('Git commands work with broken model configuration without bootstrapping a profile', () => {
  const root = mkdtempSync(join(tmpdir(), 'orion-cli-git-'));
  try {
    const workspace = join(root, 'workspace');
    const profile = join(root, 'profile');
    mkdirSync(workspace);
    mkdirSync(profile);
    execFileSync('git', ['init', '--quiet', workspace]);
    writeFileSync(join(workspace, 'change.txt'), 'a new file\n');
    const config = join(profile, 'orion.yaml');
    const invalidConfig = 'obsoleteOption: true\n';
    writeFileSync(config, invalidConfig);

    for (const command of ['diff', 'commit']) {
      const result = spawnSync(
        process.execPath,
        [
          '-r',
          require.resolve('ts-node/register/transpile-only'),
          join(repo, 'src/cli.ts'),
          command,
          '--output-format',
          'json',
        ],
        {
          cwd: workspace,
          env: {
            ...process.env,
            TS_NODE_PROJECT: join(repo, 'tsconfig.json'),
            ORION_CODE_CONFIG_DIR: profile,
            ORION_CODE_DISABLE_ENV_FILES: '1',
          },
          encoding: 'utf8',
          timeout: 15_000,
        }
      );
      expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: '' });
      const payload = JSON.parse(result.stdout);
      const diff = command === 'diff' ? payload : payload.diff;
      expect(diff.isGitRepo).toBe(true);
      expect(JSON.stringify(diff)).toContain('change.txt');
    }

    expect(readdirSync(profile)).toEqual(['orion.yaml']);
    expect(readFileSync(config, 'utf8')).toBe(invalidConfig);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
}, 35_000);
