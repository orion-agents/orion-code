import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const scripts = dirname(fileURLToPath(import.meta.url));
const root = resolve(scripts, '../../../..');
const surfaces = ['harness', 'tui', 'terminal', 'rsi', 'acp'];
const provenance = { ORION_CODE_DISABLE_ENV_FILES: '1', PYTHONDONTWRITEBYTECODE: '1' };
const { values } = parseArgs({
  options: {
    help: { type: 'boolean' },
    mode: { type: 'string', default: 'fixture' },
    surface: { type: 'string', multiple: true },
    orion: { type: 'string' },
    config: { type: 'string' },
    'env-file': { type: 'string' },
    out: { type: 'string' },
    python: { type: 'string', default: 'python3' },
  },
});

if (values.help) {
  console.log(
    'Usage: node run-e2e.mjs [--mode fixture|live|all] [--surface harness|tui|terminal|rsi|acp]...'
  );
  console.log(
    'Options: --orion PATH --config ORION_YAML --env-file DOTENV --out NEW_DIR --python EXECUTABLE'
  );
  process.exit(0);
}

const selected = new Set(values.surface ?? surfaces);
if (
  !['fixture', 'live', 'all'].includes(values.mode) ||
  [...selected].some(name => !surfaces.includes(name))
) {
  throw new Error('Run with --help for the supported modes and surfaces.');
}

const out = values.out ? resolve(values.out) : mkdtempSync(join(tmpdir(), 'orion-e2e-'));
if (values.out) mkdirSync(out, { mode: 0o700 });
function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function sha(path) {
  return existsSync(path) ? createHash('sha256').update(readFileSync(path)).digest('hex') : null;
}

const binary = realpathSync(resolve(values.orion ?? join(root, 'bin/orion')));
const cliEntrypoint = join(dirname(dirname(binary)), 'dist/cli.js');
if (!existsSync(cliEntrypoint))
  throw new Error('Build Orion with npm run build or use an installed --orion binary.');

function invoke(program, args, options = {}) {
  return spawnSync(program, args, {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, ...provenance, ORION_BIN: binary, ORION_ACP_TEST_ENTRY: binary },
    timeout: 180_000,
    maxBuffer: 16 * 1024 * 1024,
    ...options,
  });
}

const git = (...args) => invoke('git', args).stdout?.trim() || null;
const version = invoke(binary, ['--version']);
if (version.status !== 0)
  throw new Error('The selected Orion executable could not report its version.');

const report = {
  schemaVersion: 1,
  startedAt: new Date().toISOString(),
  mode: values.mode,
  source: {
    commit: git('rev-parse', 'HEAD'),
    dirty: Boolean(git('status', '--porcelain')),
  },
  target: {
    version: version.stdout.trim(),
    node: process.version,
    platform: process.platform,
    binary,
    binarySha256: sha(binary),
    distCliSha256: sha(cliEntrypoint),
  },
  cases: [],
  formalLiveQuality: {
    status: 'not_run',
    reason: 'Use the annotated T3 corpus and its review gate.',
  },
};

function capture(id, surface, tier, target, program, args, assess) {
  const start = Date.now();
  const result = invoke(program, args);
  const log = id + '.log';
  writeFileSync(join(out, log), (result.stdout ?? '') + '\n' + (result.stderr ?? ''), {
    mode: 0o600,
  });
  let evidence;
  let status = 'fail';
  let reason;
  if (result.error?.code === 'ENOENT') {
    status = 'not_run';
    reason = 'Executable unavailable: ' + program;
  } else if (result.status === 0) {
    try {
      evidence = assess(result.stdout, file => readJson(join(out, file)));
      status = 'pass';
    } catch (error) {
      reason = error.message;
    }
  } else {
    reason = result.error?.code ?? 'Process exited with ' + (result.signal ?? result.status);
  }
  report.cases.push({
    id,
    surface,
    tier,
    target,
    status,
    reason,
    durationMs: Date.now() - start,
    evidence,
    log,
  });
}

function markers(...expected) {
  return stdout => {
    const lines = new Set(stdout.split(/\r?\n/).map(line => line.trim()));
    if (!expected.every(marker => lines.has(marker)))
      throw new Error('Missing smoke-test success markers.');
    return { markers: expected };
  };
}

function smoke(id, surface, name, ...expected) {
  if (process.platform === 'win32' && surface !== 'rsi') {
    report.cases.push({
      id,
      surface,
      tier: 'T2',
      status: 'not_run',
      reason: 'POSIX PTY unavailable.',
    });
    return;
  }
  capture(
    id,
    surface,
    'T2',
    'orion-binary',
    values.python,
    ['scripts/smoke/' + name],
    markers(...expected)
  );
}

function fixtures() {
  if (selected.has('harness')) {
    capture(
      'harness-structural',
      'harness',
      'T1',
      'source',
      'npm',
      ['run', 'bench:harness:eval', '--', '--out', join(out, 'harness-structural.json')],
      (_stdout, evidence) => {
        const row = evidence('harness-structural.json');
        if (row.comparison.decision !== 'GO')
          throw new Error('Harness comparison rejected its current waterline.');
        return { decision: row.comparison.decision, receipt: 'harness-structural.json' };
      }
    );
    capture(
      'harness-conversation',
      'harness',
      'T2',
      'compiled-source',
      process.execPath,
      [
        '.agents/skills/orion-self-eval/conversation-eval.mjs',
        '--compiled',
        '--out',
        join(out, 'harness-conversation.json'),
      ],
      (_stdout, evidence) => {
        const row = evidence('harness-conversation.json');
        if (
          row.summary.tierVerdict !== 'GO' ||
          row.summary.total < 1 ||
          row.summary.passed !== row.summary.total
        ) {
          throw new Error('Harness conversation receipt did not pass.');
        }
        return { ...row.summary, digest: row.digest, receipt: 'harness-conversation.json' };
      }
    );
    smoke(
      'goal-and-recovery',
      'harness',
      'compact-resume-pty-smoke.py',
      'COMPACT_RESUME_PTY_OK',
      'GOAL_COMPLETION_AUDIT_OK',
      'COMPACT_RESTART_NO_REPLAY_OK'
    );
  }
  if (selected.has('tui')) {
    smoke(
      'tui-pty',
      'tui',
      'tui-ui-pty-smoke.py',
      'TUI_EXPLICIT_PTY_OK',
      'RUNNING_SPINNER_ANIMATION_OK',
      'LONG_SESSION_VISIBLE_RECOVERY_OK'
    );
    smoke(
      'tui-background-compact',
      'tui',
      'background-compact-pty-smoke.py',
      'BACKGROUND_COMPACT_RESTART_OK'
    );
  }
  if (selected.has('terminal')) {
    smoke(
      'terminal-pty',
      'terminal',
      'terminal-ui-pty-smoke.py',
      'DEFAULT_TERMINAL_IME_PTY_OK',
      'TERMINAL_STREAM_LAYOUT_OK',
      'TERMINAL_TOOL_RESUME_OK'
    );
  }
  if (selected.has('rsi')) {
    smoke(
      'rsi-lifecycle',
      'rsi',
      'rsi-proposal-smoke.py',
      'RSI_PROPOSAL_INSTALLED_OK',
      'RSI_PAIRED_EVALUATION_ADOPTION_AND_ROLLBACK_OK',
      'RSI_REGRESSION_BLOCKS_ADOPTION_OK',
      'RSI_CANCEL_RESUME_WITHOUT_REPLAY_OK'
    );
  }
  if (selected.has('acp')) {
    const result = 'acp-jest.json';
    capture(
      'acp-stdio',
      'acp',
      'T2',
      'orion-binary',
      process.execPath,
      [
        'node_modules/jest/bin/jest.js',
        '--runInBand',
        '--json',
        '--outputFile',
        join(out, result),
        '--runTestsByPath',
        'tests/acp-stdio.test.ts',
      ],
      (_stdout, evidence) => {
        const row = evidence(result);
        if (!row.success || row.numPassedTests === 0 || row.numPendingTests !== 0)
          throw new Error('ACP test assertions were missed.');
        return { passedTests: row.numPassedTests, receipt: result };
      }
    );
  }
}

if (values.mode !== 'live') fixtures();
if (values.mode !== 'fixture') {
  const { liveCases } = await import('./live-cases.mjs');
  const rows = await liveCases({
    scripts,
    binary,
    selected,
    options: values,
    python: values.python,
  });
  report.cases.push(...rows);
}
report.finishedAt = new Date().toISOString();
report.summary = Object.fromEntries(
  ['pass', 'fail', 'not_run'].map(status => [
    status,
    report.cases.filter(row => row.status === status).length,
  ])
);
report.digest = createHash('sha256').update(JSON.stringify(report)).digest('hex');
writeFileSync(join(out, 'receipt.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
console.log(
  JSON.stringify(
    {
      out,
      summary: report.summary,
      cases: report.cases.map(({ id, status, reason }) => ({ id, status, reason })),
      digest: report.digest,
    },
    null,
    2
  )
);
process.exitCode = report.summary.fail ? 1 : report.summary.not_run ? 2 : 0;
