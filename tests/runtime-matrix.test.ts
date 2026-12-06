import {
  assertSupportedReleaseNodeVersionV1,
  CLI_RUNTIME_PROBE_IDS_V2,
  createGateEvidenceReceiptV1,
  createReleaseReceiptV2,
  createRuntimeMatrixReceiptV2,
  createTarballArtifactReceiptV1,
  verifyGateEvidenceReceiptV1,
  verifyReleaseReceiptV2,
  verifyRuntimeMatrixReceiptV2,
  verifyTarballArtifactReceiptV1,
  type RuntimeMatrixReceiptV2,
  type TarballArtifactReceiptV1,
} from '../src/runtime/release-receipts';
import { parseGateEvidenceArgumentsV1 } from '../scripts/release/gate-evidence';
import { parseAssembleReleaseArgumentsV1 } from '../scripts/release/assemble-release-receipt';
import {
  assertMatrixRunnerSourceV2,
  installedJourneySucceededV2,
  invalidateRuntimeReceiptOutputV2,
  parseRuntimeMatrixArgumentsV1,
  runReleaseCommandV2,
} from '../scripts/release/runtime-matrix';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { spawnSync } from 'child_process';

const DATE = '2026-11-30T00:00:00.000Z';
const HASH = 'a'.repeat(64);
const GIT = 'b'.repeat(40);
const FLOORS = { 22: 'v22.12.0', 24: 'v24.0.0', 26: 'v26.0.0' } as const;

function artifact(options: { dirty?: boolean; version?: string } = {}) {
  return createTarballArtifactReceiptV1({
    version: 1,
    kind: 'orion.tarball-artifact',
    createdAt: DATE,
    source: { gitSha: GIT, dirty: options.dirty ?? false },
    package: { name: '@orion-agents/orion-code', version: options.version ?? '0.4.0' },
    tarball: {
      filename: `orion-code-${options.version ?? '0.4.0'}.tgz`,
      sha256: HASH,
      npmIntegrity: 'sha512-fixture',
      bytes: 100,
      unpackedBytes: 400,
      entryCount: 20,
      manifestDigest: 'c'.repeat(64),
    },
  });
}

function runtime(
  major: 22 | 24 | 26,
  packaged = artifact(),
  overrides: Partial<Parameters<typeof createRuntimeMatrixReceiptV2>[0]> = {}
) {
  return createRuntimeMatrixReceiptV2({
    version: 2,
    kind: 'orion.cli-runtime-matrix',
    createdAt: DATE,
    source: packaged.source,
    artifactReceiptDigest: packaged.receiptDigest,
    tarballSha256: packaged.tarball.sha256,
    package: packaged.package,
    environment: {
      node: FLOORS[major],
      nodeMajor: major,
      npm: '11.0.0',
      platform: 'linux',
      arch: 'x64',
    },
    probes: CLI_RUNTIME_PROBE_IDS_V2.map(id => ({
      id,
      status: 'pass',
      detail: id + ' passed',
      durationMs: 1,
      runnerDigest: '2'.repeat(64),
      targetDigest: '3'.repeat(64),
    })),
    ...overrides,
  });
}

const evidence = {
  benchmarkComparisonDigest: 'd'.repeat(64),
  benchmarkOk: true,
  taskEvalComparisonDigest: '9'.repeat(64),
  taskEvalDecision: 'GO' as const,
  architectureConfluenceDigest: 'e'.repeat(64),
  architectureDecision: 'GO' as const,
  fullTestDigest: 'f'.repeat(64),
  fullTestsPassed: true,
};

function release(
  packaged = artifact(),
  rows?: readonly RuntimeMatrixReceiptV2[],
  suppliedEvidence: typeof evidence = evidence
) {
  return createReleaseReceiptV2({
    createdAt: DATE,
    artifact: packaged,
    runtimeMatrix: rows ?? [runtime(22, packaged), runtime(24, packaged), runtime(26, packaged)],
    evidence: suppliedEvidence,
  });
}

describe('CLI-only release receipts V2', () => {
  test('acknowledges only the latest owned composer row, not historical or kernel echo text', () => {
    const probe = join(__dirname, '../scripts/smoke/compact-resume-pty-smoke.py');
    const script = [
      'import importlib.util, pathlib, sys',
      'path = pathlib.Path(sys.argv[1]); sys.path.insert(0, str(path.parent))',
      'spec = importlib.util.spec_from_file_location("compact_probe_test", path)',
      'module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)',
      'value = "/goal Read fixture and run npm test to verify the marker. npm test must pass."',
      'from pty_terminal_screen import TerminalModel',
      'screen = TerminalModel(10, 52)',
      'screen.feed(("› " + value[:35]).encode())',
      'assert not module.owned_draft_visible(screen, value)',
      'screen.feed(("\\x1b[?1049h\\x1b[2;1H › " + value[:35] + "\\x1b[8;1H› /goal Read fi").encode())',
      'assert not module.owned_draft_visible(screen, value)',
      'screen.feed(("\\x1b[8;1H\\x1b[K› " + value[:47] + "\\x1b[9;1H  " + value[47:]).encode())',
      'assert module.owned_draft_visible(screen, value)',
      'screen.feed(b"\\x1b[?25l")',
      'assert not module.owned_draft_visible(screen, value)',
    ].join('\n');
    const result = spawnSync(process.env.ORION_RELEASE_PYTHON || 'python3', ['-c', script, probe], {
      encoding: 'utf8',
      timeout: 5000,
    });
    expect(result.error).toBeUndefined();
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
  });
  test('requires every exact compact/completion marker and installed identity, never the old Goal marker', () => {
    const markers = [
      'COMPACT_RECEIPT_PERSISTED_OK',
      'COMPACT_RESTART_NO_REPLAY_OK',
      'GOAL_COMPLETION_AUDIT_OK',
      'COMPACT_RESUME_PTY_OK',
    ];
    const complete = ['ORION_PTY_RUNNER_KIND=installed', ...markers].join('\n');
    expect(installedJourneySucceededV2({ status: 0, stdout: complete }, markers)).toBe(true);
    for (const omitted of markers)
      expect(
        installedJourneySucceededV2(
          {
            status: 0,
            stdout: complete.replace(omitted, ''),
          },
          markers
        )
      ).toBe(false);
    expect(installedJourneySucceededV2({ status: 1, stdout: complete }, markers)).toBe(false);
    expect(
      installedJourneySucceededV2(
        {
          status: 0,
          stdout: complete.replace('=installed', '=source'),
        },
        markers
      )
    ).toBe(false);
    expect(
      installedJourneySucceededV2(
        {
          status: 0,
          stdout: 'ORION_PTY_RUNNER_KIND=installed\nGOAL_LIFECYCLE_PTY_OK',
        },
        markers
      )
    ).toBe(false);
    expect(
      installedJourneySucceededV2(
        {
          status: 0,
          stdout: complete.replace('COMPACT_RESUME_PTY_OK', 'NOT_COMPACT_RESUME_PTY_OK'),
        },
        markers
      )
    ).toBe(false);
  });

  test('invalidates previous GO output before failed preflight can leave stale evidence', () => {
    const root = mkdtempSync(join(tmpdir(), 'orion-pending-receipt-'));
    const output = join(root, 'runtime.json');
    try {
      writeFileSync(output, JSON.stringify(runtime(22)));
      expect(verifyRuntimeMatrixReceiptV2(JSON.parse(readFileSync(output, 'utf8'))).decision).toBe(
        'GO'
      );
      invalidateRuntimeReceiptOutputV2(output);
      const pending = JSON.parse(readFileSync(output, 'utf8'));
      expect(pending.decision).toBe('NO_GO');
      expect(() => verifyRuntimeMatrixReceiptV2(pending)).toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('bounds hung command execution and disables ambient environment-file loading', () => {
    const outcome = runReleaseCommandV2(
      process.execPath,
      ['-e', 'setInterval(() => {}, 1000)'],
      process.cwd(),
      {},
      80
    );
    expect(outcome.status).not.toBe(0);
    expect(outcome.stderr).toMatch(/ETIMEDOUT/);
    expect(outcome.durationMs).toBeLessThan(2000);
    const environment = runReleaseCommandV2(process.execPath, [
      '-e',
      'console.log(process.env.ORION_CODE_DISABLE_ENV_FILES); console.log(process.env.ORION_CODE_CONFIG_DIR)',
    ]);
    expect(environment.status).toBe(0);
    expect(environment.stdout).toContain('1\n');
    expect(environment.stdout).not.toContain(join(process.env.HOME ?? '', '.orion-code'));
  });
  test('verifies the actual probe checkout rather than copying a claimed clean source', () => {
    expect(() => assertMatrixRunnerSourceV2(artifact(), artifact().source)).not.toThrow();
    expect(() => assertMatrixRunnerSourceV2(artifact(), { gitSha: GIT, dirty: true })).toThrow();
    expect(() =>
      assertMatrixRunnerSourceV2(artifact(), { gitSha: 'c'.repeat(40), dirty: false })
    ).toThrow();
  });
  test('requires all installed journeys, with no browser substitute', () => {
    expect(CLI_RUNTIME_PROBE_IDS_V2).toEqual([
      'clean_install',
      'package_identity',
      'version',
      'help',
      'public_exports',
      'builtin_skill_assets',
      'native_sqlite',
      'tui_journey',
      'terminal_journey',
      'print_journey',
      'goal_journey',
      'subagent_journey',
      'skill_journey',
      'mcp_journey',
      'compact_resume_journey',
    ]);
    expect(verifyRuntimeMatrixReceiptV2(runtime(22))).toEqual(runtime(22));
  });

  test.each(['v22.12.0', 'v22.22.3', 'v24.0.0', 'v26.0.0'])(
    'supports declared Node runtime %s',
    node => {
      expect(() =>
        assertSupportedReleaseNodeVersionV1(node, Number(node.split('.')[0].slice(1)))
      ).not.toThrow();
    }
  );
  test.each([
    ['v22.11.0', 22],
    ['v24.0.0-rc.1', 24],
    ['v20.20.0', 20],
    ['v26.0.0', 24],
    ['not-a-node', 26],
  ])('rejects unsupported or inconsistent Node %s/%s', (node, major) => {
    expect(() => assertSupportedReleaseNodeVersionV1(String(node), Number(major))).toThrow();
  });

  test('qualifies one artifact on exactly three floors and recomputes its receipt', () => {
    const receipt = release();
    expect(receipt.version).toBe(2);
    expect(receipt.kind).toBe('orion.cli-release');
    expect(receipt.decision).toBe('GO');
    expect(verifyReleaseReceiptV2(receipt)).toEqual(receipt);
    expect(Object.isFrozen(receipt.runtimeMatrix[0].probes)).toBe(true);
  });

  test('is NO_GO for missing, duplicate or newer-than-floor matrix rows', () => {
    for (const rows of [
      [],
      [runtime(22), runtime(24)],
      [runtime(22), runtime(24), runtime(24)],
      [
        runtime(22, artifact(), {
          environment: { ...runtime(22).environment, node: 'v22.22.3' },
        }),
        runtime(24),
        runtime(26),
      ],
    ])
      expect(release(artifact(), rows).decision).toBe('NO_GO');
  });

  test.each(CLI_RUNTIME_PROBE_IDS_V2)('is NO_GO when installed %s fails', id => {
    const row = runtime(24);
    const failed = runtime(24, artifact(), {
      probes: row.probes.map(probe => (probe.id === id ? { ...probe, status: 'fail' } : probe)),
    });
    expect(failed.decision).toBe('NO_GO');
    expect(release(artifact(), [runtime(22), failed, runtime(26)]).decision).toBe('NO_GO');
  });

  test('rejects omitted, reordered, extra Web or skipped probes', () => {
    const row = runtime(22);
    const cases = [
      row.probes.slice(1),
      [...row.probes].reverse(),
      [...row.probes, { ...row.probes[0], id: 'web_journey' }],
      row.probes.map(probe => ({ ...probe, status: 'skip' })),
    ];
    for (const probes of cases)
      expect(() =>
        runtime(22, artifact(), {
          probes: probes as typeof row.probes,
        })
      ).toThrow();
  });

  test.each(['runnerDigest', 'targetDigest'] as const)(
    'is NO_GO for a different %s on one matrix leg',
    field => {
      const row = runtime(24);
      const changed = runtime(24, artifact(), {
        probes: row.probes.map(probe =>
          probe.id === 'goal_journey' ? { ...probe, [field]: '4'.repeat(64) } : probe
        ),
      });
      const receipt = release(artifact(), [runtime(22), changed, runtime(26)]);
      expect(receipt.decision).toBe('NO_GO');
      expect(receipt.checks.find(check => check.id === 'runtime_probe_identity')?.status).toBe(
        'fail'
      );
    }
  );

  test.each(['tarballSha256', 'artifactReceiptDigest'] as const)(
    'is NO_GO for unbound %s',
    field => {
      const row = runtime(24, artifact(), { [field]: '5'.repeat(64) });
      expect(release(artifact(), [runtime(22), row, runtime(26)]).decision).toBe('NO_GO');
    }
  );

  test('is NO_GO for foreign source, package identity or package version', () => {
    const packaged = artifact();
    for (const overrides of [
      { source: { gitSha: 'c'.repeat(40), dirty: false } },
      { source: { gitSha: GIT, dirty: true } },
      { package: { ...packaged.package, name: 'another-package' } },
      { package: { ...packaged.package, version: '0.4.1' } },
    ])
      expect(
        release(packaged, [runtime(22), runtime(24, packaged, overrides), runtime(26)]).decision
      ).toBe('NO_GO');
  });

  test.each([
    ['0.4.9', 'GO'],
    ['0.5.0', 'GO'],
    ['0.10.1', 'GO'],
    ['0.5.0-rc.1', 'NO_GO'],
    ['0.05.0', 'NO_GO'],
  ])('decides the exact version %s as %s', (version, decision) => {
    const receipt = release(artifact({ version }));
    expect(receipt.decision).toBe(decision);
    expect(verifyReleaseReceiptV2(receipt)).toEqual(receipt);
  });

  test('is NO_GO for dirty candidate, wrong version or failed required evidence', () => {
    expect(release(artifact({ dirty: true })).decision).toBe('NO_GO');
    expect(release(artifact({ version: '0.3.67' })).decision).toBe('NO_GO');
    for (const bad of [
      { ...evidence, benchmarkOk: false },
      { ...evidence, fullTestsPassed: false },
      { ...evidence, taskEvalDecision: 'NO_GO' },
      { ...evidence, architectureDecision: 'NO_GO' },
    ])
      expect(release(artifact(), undefined, bad as typeof evidence).decision).toBe('NO_GO');
  });

  test('rejects invalid evidence, booleans and digests instead of truthy coercion', () => {
    for (const bad of [
      { ...evidence, fullTestsPassed: 'true' },
      { ...evidence, taskEvalDecision: 'NOT_RUN' },
      { ...evidence, fullTestDigest: undefined },
      { ...evidence, benchmarkOk: 1 },
      { ...evidence, architectureConfluenceDigest: 'invalid' },
    ])
      expect(() => release(artifact(), undefined, bad as unknown as typeof evidence)).toThrow();
    const raw = { ...artifact(), source: { gitSha: GIT, dirty: undefined } };
    expect(() =>
      createTarballArtifactReceiptV1(raw as unknown as TarballArtifactReceiptV1)
    ).toThrow();
  });

  test('rejects old browser/version envelopes, including disguised aggregate evidence', () => {
    expect(() =>
      verifyRuntimeMatrixReceiptV2({ ...runtime(22), version: 1, kind: 'orion.runtime-matrix' })
    ).toThrow();
    expect(() =>
      verifyReleaseReceiptV2({ ...release(), version: 1, kind: 'orion.release' })
    ).toThrow();
    expect(() =>
      release(artifact(), undefined, { ...evidence, webE2EReceiptDigest: HASH } as typeof evidence)
    ).toThrow();
    expect(() =>
      createReleaseReceiptV2({
        createdAt: DATE,
        artifact: artifact(),
        runtimeMatrix: [runtime(22), runtime(24), runtime(26)],
        evidence,
        webE2E: { decision: 'GO' },
      } as unknown as Parameters<typeof createReleaseReceiptV2>[0])
    ).toThrow();
  });

  test('rejects tampered artifacts, matrix statuses, decisions and final receipt hashes', () => {
    expect(() =>
      verifyTarballArtifactReceiptV1({
        ...artifact(),
        tarball: { ...artifact().tarball, sha256: '6'.repeat(64) },
      })
    ).toThrow();
    expect(() => verifyRuntimeMatrixReceiptV2({ ...runtime(22), decision: 'NO_GO' })).toThrow();
    expect(() =>
      verifyRuntimeMatrixReceiptV2({ ...runtime(22), probes: runtime(22).probes.slice(1) })
    ).toThrow();
    expect(() => verifyReleaseReceiptV2({ ...release(), receiptDigest: '0'.repeat(64) })).toThrow();
    expect(() => verifyReleaseReceiptV2({ ...release(), decision: 'NO_GO' })).toThrow();
    expect(() => verifyReleaseReceiptV2({ ...release(), checks: [] })).toThrow();
    expect(() =>
      verifyRuntimeMatrixReceiptV2({ ...runtime(22), webE2E: { decision: 'GO' } })
    ).toThrow();
  });

  test('rejects unsafe artifact names and refuses a foreign package even with matching matrix rows', () => {
    expect(() =>
      createTarballArtifactReceiptV1({
        ...artifact(),
        tarball: { ...artifact().tarball, filename: '../outside.tgz' },
      })
    ).toThrow(/basename/);
    const { receiptDigest: _receiptDigest, ...unsigned } = artifact();
    const packaged = createTarballArtifactReceiptV1({
      ...unsigned,
      package: { name: 'foreign-package', version: '0.4.0' },
    });
    expect(release(packaged).decision).toBe('NO_GO');
  });

  test.each([-1, Infinity, NaN])('rejects invalid probe duration %s', durationMs => {
    const row = runtime(22);
    expect(() =>
      runtime(22, artifact(), {
        probes: row.probes.map(probe => ({ ...probe, durationMs })),
      })
    ).toThrow();
  });

  test('digest-binds generic full-test gate status and command output', () => {
    const receipt = createGateEvidenceReceiptV1({
      version: 1,
      kind: 'orion.gate-evidence',
      createdAt: DATE,
      gateId: 'full-tests',
      source: { gitSha: GIT, packageVersion: '0.4.0' },
      commandDigest: HASH,
      outputDigest: HASH,
      durationMs: 2,
      status: 'pass',
    });
    expect(verifyGateEvidenceReceiptV1(receipt)).toEqual(receipt);
    expect(() => verifyGateEvidenceReceiptV1({ ...receipt, status: 'fail' })).toThrow();
    expect(() => createGateEvidenceReceiptV1({ ...receipt, status: 'skip' } as never)).toThrow();
  });

  test('parses fail-closed CLI commands without requiring browser evidence', () => {
    expect(() => parseRuntimeMatrixArgumentsV1([])).toThrow();
    expect(() => parseGateEvidenceArgumentsV1(['--id', 'full-tests'])).toThrow();
    expect(
      parseGateEvidenceArgumentsV1(['--id', 'full-tests', '--out', 'a.json', '--', 'npm', 'test'])
        .command
    ).toBe('npm');
    const args = [
      '--artifact',
      'a',
      '--runtime',
      'b',
      '--benchmark-baseline',
      'c',
      '--benchmark-candidate',
      'd',
      '--benchmark-comparison',
      'e',
      '--evaluation',
      'f',
      '--confluence',
      'g',
      '--full-tests',
      'h',
      '--out',
      'i',
    ];
    expect(parseAssembleReleaseArgumentsV1(args).runtimes).toHaveLength(1);
    expect(() => parseAssembleReleaseArgumentsV1([...args, '--web-e2e', 'old.json'])).toThrow(
      /Retired Web/
    );
    expect(() =>
      parseAssembleReleaseArgumentsV1(args.filter(value => value !== '--full-tests'))
    ).toThrow();
  });
});
