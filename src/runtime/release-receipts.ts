import { digestRuntimeValue } from './protocol/canonical';

export const RELEASE_RECEIPT_VERSION_V1 = 1 as const;
export const SUPPORTED_RELEASE_NODE_MAJORS_V1 = Object.freeze([22, 24, 26] as const);
export type SupportedReleaseNodeMajorV1 = (typeof SUPPORTED_RELEASE_NODE_MAJORS_V1)[number];
export const SUPPORTED_RELEASE_NODE_FLOORS_V1: Readonly<
  Record<SupportedReleaseNodeMajorV1, readonly [number, number, number]>
> = Object.freeze({
  22: Object.freeze([22, 12, 0] as const),
  24: Object.freeze([24, 0, 0] as const),
  26: Object.freeze([26, 0, 0] as const),
});
/** CLI-only V2 intentionally rejects retired browser/runtime receipt envelopes. */
export const CLI_RELEASE_RECEIPT_VERSION_V2 = 2 as const;
const STABLE_RELEASE_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;
export const CLI_RUNTIME_PROBE_IDS_V2 = Object.freeze([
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
] as const);

export type ReleaseGateDecisionV1 = 'GO' | 'NO_GO';

export interface TarballArtifactReceiptV1 {
  readonly version: typeof RELEASE_RECEIPT_VERSION_V1;
  readonly kind: 'orion.tarball-artifact';
  readonly createdAt: string;
  readonly source: {
    readonly gitSha: string;
    readonly dirty: boolean;
  };
  readonly package: {
    readonly name: string;
    readonly version: string;
  };
  readonly tarball: {
    readonly filename: string;
    readonly sha256: string;
    readonly npmIntegrity: string;
    readonly bytes: number;
    readonly unpackedBytes: number;
    readonly entryCount: number;
    readonly manifestDigest: string;
  };
  readonly receiptDigest: string;
}

export type RuntimeMatrixProbeIdV2 = (typeof CLI_RUNTIME_PROBE_IDS_V2)[number];

export interface RuntimeMatrixProbeV2 {
  readonly id: RuntimeMatrixProbeIdV2;
  readonly status: 'pass' | 'fail';
  readonly detail: string;
  readonly durationMs: number;
  readonly runnerDigest: string;
  readonly targetDigest: string;
}

export interface RuntimeMatrixReceiptV2 {
  readonly version: typeof CLI_RELEASE_RECEIPT_VERSION_V2;
  readonly kind: 'orion.cli-runtime-matrix';
  readonly source: TarballArtifactReceiptV1['source'];
  readonly createdAt: string;
  readonly artifactReceiptDigest: string;
  readonly tarballSha256: string;
  readonly package: TarballArtifactReceiptV1['package'];
  readonly environment: {
    readonly node: string;
    readonly nodeMajor: number;
    readonly npm: string;
    readonly platform: NodeJS.Platform;
    readonly arch: string;
  };
  readonly probes: readonly RuntimeMatrixProbeV2[];
  readonly decision: ReleaseGateDecisionV1;
  readonly receiptDigest: string;
}

export interface HarnessReleaseEvidenceV1 {
  readonly benchmarkComparisonDigest: string;
  readonly benchmarkOk: boolean;
  readonly taskEvalComparisonDigest: string;
  readonly taskEvalDecision: ReleaseGateDecisionV1;
  readonly architectureConfluenceDigest: string;
  readonly architectureDecision: ReleaseGateDecisionV1;
  readonly fullTestDigest: string;
  readonly fullTestsPassed: boolean;
}

export interface GateEvidenceReceiptV1 {
  readonly version: typeof RELEASE_RECEIPT_VERSION_V1;
  readonly kind: 'orion.gate-evidence';
  readonly createdAt: string;
  readonly gateId: string;
  readonly source: {
    readonly gitSha: string;
    readonly packageVersion: string;
  };
  readonly commandDigest: string;
  readonly outputDigest: string;
  readonly durationMs: number;
  readonly status: 'pass' | 'fail';
  readonly receiptDigest: string;
}

export interface ReleaseReceiptV2 {
  readonly version: typeof CLI_RELEASE_RECEIPT_VERSION_V2;
  readonly kind: 'orion.cli-release';
  readonly createdAt: string;
  readonly artifact: TarballArtifactReceiptV1;
  readonly runtimeMatrix: readonly RuntimeMatrixReceiptV2[];
  readonly evidence: HarnessReleaseEvidenceV1;
  readonly checks: readonly {
    readonly id: string;
    readonly status: 'pass' | 'fail';
    readonly detail: string;
  }[];
  readonly decision: ReleaseGateDecisionV1;
  readonly receiptDigest: string;
}

type UnsignedArtifactReceiptV1 = Omit<TarballArtifactReceiptV1, 'receiptDigest'>;
type UnsignedRuntimeMatrixReceiptV2 = Omit<RuntimeMatrixReceiptV2, 'receiptDigest' | 'decision'>;

export function createTarballArtifactReceiptV1(
  input: UnsignedArtifactReceiptV1
): TarballArtifactReceiptV1 {
  if (
    input.version !== 1 ||
    input.kind !== 'orion.tarball-artifact' ||
    typeof input.source.dirty !== 'boolean'
  )
    throw new Error('Invalid artifact identity.');
  assertIsoTimestamp(input.createdAt, 'artifact createdAt');
  assertHexDigest(input.source.gitSha, 'source gitSha', 40, 64);
  assertNonEmpty(input.package.name, 'package name');
  assertNonEmpty(input.package.version, 'package version');
  assertNonEmpty(input.tarball.filename, 'tarball filename');
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*[.]tgz$/u.test(input.tarball.filename)) {
    throw new Error('Tarball filename must be a safe .tgz basename.');
  }
  assertHexDigest(input.tarball.sha256, 'tarball sha256', 64, 64);
  assertNonEmpty(input.tarball.npmIntegrity, 'tarball npm integrity');
  assertPositiveInteger(input.tarball.bytes, 'tarball bytes');
  assertPositiveInteger(input.tarball.unpackedBytes, 'tarball unpacked bytes');
  assertPositiveInteger(input.tarball.entryCount, 'tarball entry count');
  assertHexDigest(input.tarball.manifestDigest, 'tarball manifest digest', 64, 64);
  const content = deepFreeze({ ...input });
  return deepFreeze({ ...content, receiptDigest: digestRuntimeValue(content) });
}

export function verifyTarballArtifactReceiptV1(value: unknown): TarballArtifactReceiptV1 {
  const receipt = value as TarballArtifactReceiptV1;
  if (!receipt || receipt.version !== 1 || receipt.kind !== 'orion.tarball-artifact') {
    throw new Error('Invalid TarballArtifactReceiptV1 envelope.');
  }
  const expected = createTarballArtifactReceiptV1({
    version: receipt.version,
    kind: receipt.kind,
    createdAt: receipt.createdAt,
    source: receipt.source,
    package: receipt.package,
    tarball: receipt.tarball,
  });
  if (expected.receiptDigest !== receipt.receiptDigest) {
    throw new Error('Tarball artifact receipt digest mismatch.');
  }
  assertSerializedReceipt(receipt);
  return expected;
}

export function createRuntimeMatrixReceiptV2(
  input: UnsignedRuntimeMatrixReceiptV2
): RuntimeMatrixReceiptV2 {
  if (input.version !== 2 || input.kind !== 'orion.cli-runtime-matrix') {
    throw new Error('Expected CLI-only runtime receipt V2.');
  }
  assertHexDigest(input.source.gitSha, 'runtime source gitSha', 40, 64);
  if (typeof input.source.dirty !== 'boolean')
    throw new Error('Runtime source dirty must be boolean.');
  assertIsoTimestamp(input.createdAt, 'runtime receipt createdAt');
  assertHexDigest(input.artifactReceiptDigest, 'artifact receipt digest', 64, 64);
  assertHexDigest(input.tarballSha256, 'runtime tarball sha256', 64, 64);
  assertNonEmpty(input.package.name, 'runtime package name');
  assertNonEmpty(input.package.version, 'runtime package version');
  assertNonEmpty(input.environment.node, 'Node version');
  assertNonEmpty(input.environment.npm, 'npm version');
  assertSupportedReleaseNodeVersionV1(input.environment.node, input.environment.nodeMajor);
  const expectedProbeIds = CLI_RUNTIME_PROBE_IDS_V2;
  const observedIds = input.probes.map(probe => probe.id);
  if (
    observedIds.length !== expectedProbeIds.length ||
    expectedProbeIds.some((id, index) => observedIds[index] !== id)
  ) {
    throw new Error(`Runtime probes must be complete and ordered: ${expectedProbeIds.join(', ')}.`);
  }
  for (const probe of input.probes) {
    if (probe.status !== 'pass' && probe.status !== 'fail') {
      throw new Error(`Runtime probe ${probe.id} has an invalid status.`);
    }
    assertNonEmpty(probe.detail, `runtime probe ${probe.id} detail`);
    if (!Number.isFinite(probe.durationMs) || probe.durationMs < 0) {
      throw new Error(`Runtime probe ${probe.id} duration must be finite and non-negative.`);
    }
    assertHexDigest(probe.runnerDigest, `runtime probe ${probe.id} runner digest`, 64, 64);
    assertHexDigest(probe.targetDigest, `runtime probe ${probe.id} target digest`, 64, 64);
  }
  const decision: ReleaseGateDecisionV1 = input.probes.every(probe => probe.status === 'pass')
    ? 'GO'
    : 'NO_GO';
  const content = deepFreeze({ ...input, decision });
  return deepFreeze({ ...content, receiptDigest: digestRuntimeValue(content) });
}

export function verifyRuntimeMatrixReceiptV2(value: unknown): RuntimeMatrixReceiptV2 {
  const receipt = value as RuntimeMatrixReceiptV2;
  if (!receipt || receipt.version !== 2 || receipt.kind !== 'orion.cli-runtime-matrix') {
    throw new Error('Invalid RuntimeMatrixReceiptV2 envelope.');
  }
  const expected = createRuntimeMatrixReceiptV2({
    version: receipt.version,
    kind: receipt.kind,
    createdAt: receipt.createdAt,
    source: receipt.source,
    artifactReceiptDigest: receipt.artifactReceiptDigest,
    tarballSha256: receipt.tarballSha256,
    package: receipt.package,
    environment: receipt.environment,
    probes: receipt.probes,
  });
  if (expected.decision !== receipt.decision || expected.receiptDigest !== receipt.receiptDigest) {
    throw new Error('Runtime matrix receipt decision or digest mismatch.');
  }
  assertSerializedReceipt(receipt);
  return expected;
}

export function assertSupportedReleaseNodeVersionV1(
  node: string,
  nodeMajor: number,
  label = 'release'
): void {
  if (!SUPPORTED_RELEASE_NODE_MAJORS_V1.includes(nodeMajor as SupportedReleaseNodeMajorV1)) {
    throw new Error(`Unsupported ${label} Node major ${nodeMajor}.`);
  }
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/u.exec(node);
  if (!match) throw new Error(`Invalid ${label} Node version ${node}.`);
  const observed = [Number(match[1]), Number(match[2]), Number(match[3])] as const;
  if (observed[0] !== nodeMajor) {
    throw new Error(`${label} Node version ${node} does not match declared major ${nodeMajor}.`);
  }
  const floor = SUPPORTED_RELEASE_NODE_FLOORS_V1[nodeMajor as SupportedReleaseNodeMajorV1];
  let comparison = 0;
  for (let index = 0; index < observed.length; index += 1) {
    if (observed[index] === floor[index]) continue;
    comparison = observed[index] - floor[index];
    break;
  }
  if (comparison < 0) {
    throw new Error(`${label} Node version ${node} is below supported floor v${floor.join('.')}.`);
  }
}

export function createReleaseReceiptV2(input: {
  readonly createdAt: string;
  readonly artifact: TarballArtifactReceiptV1;
  readonly runtimeMatrix: readonly RuntimeMatrixReceiptV2[];
  readonly evidence: HarnessReleaseEvidenceV1;
}): ReleaseReceiptV2 {
  if ('webE2E' in input) throw new Error('Retired Web evidence is not CLI release evidence.');
  assertIsoTimestamp(input.createdAt, 'release receipt createdAt');
  for (const [name, value] of Object.entries(input.evidence)) {
    if (name.endsWith('Digest')) assertHexDigest(value as string, name, 64, 64);
  }
  for (const name of ['benchmarkOk', 'fullTestsPassed'] as const) {
    if (typeof input.evidence[name] !== 'boolean') throw new Error(`Invalid ${name} evidence.`);
  }
  for (const name of ['taskEvalDecision', 'architectureDecision'] as const) {
    if (!['GO', 'NO_GO'].includes(input.evidence[name]))
      throw new Error(`Invalid ${name} evidence.`);
  }
  // Reject retired evidence instead of silently accepting a browser receipt as CLI qualification.
  const evidenceKeys = [
    'benchmarkComparisonDigest',
    'benchmarkOk',
    'taskEvalComparisonDigest',
    'taskEvalDecision',
    'architectureConfluenceDigest',
    'architectureDecision',
    'fullTestDigest',
    'fullTestsPassed',
  ];
  if (
    Object.keys(input.evidence).length !== evidenceKeys.length ||
    evidenceKeys.some(key => !(key in input.evidence))
  )
    throw new Error('Incomplete CLI release evidence.');
  const artifact = verifyTarballArtifactReceiptV1(input.artifact);
  const runtimeMatrix = input.runtimeMatrix
    .map(verifyRuntimeMatrixReceiptV2)
    .sort((a, b) => a.environment.nodeMajor - b.environment.nodeMajor);
  const checks: Array<{ id: string; status: 'pass' | 'fail'; detail: string }> = [];
  const check = (id: string, ok: boolean, detail: string): void => {
    checks.push({ id, status: ok ? 'pass' : 'fail', detail });
  };
  const majors = runtimeMatrix.map(receipt => receipt.environment.nodeMajor);
  check('source_clean', !artifact.source.dirty, 'candidate source must be clean');
  check(
    'package_identity',
    artifact.package.name === '@orion-agents/orion-code',
    'candidate must be the Orion Code CLI package'
  );
  const version = artifact.package.version;
  const stable = STABLE_RELEASE_VERSION.exec(version);
  const supported = stable !== null && (stable[1] !== '0' || Number(stable[2]) >= 4);
  // Preserve published 0.4.x receipt digests when verifying archived releases.
  const expectedVersion = stable?.[1] === '0' && stable[2] === '4' ? '0.4.x' : 'stable >=0.4.0';
  check('release_version', supported, `expected=${expectedVersion} observed=${version}`);
  check(
    'runtime_matrix_complete',
    majors.length === 3 &&
      SUPPORTED_RELEASE_NODE_MAJORS_V1.every((major, index) => majors[index] === major),
    `required=22,24,26 observed=${majors.join(',')}`
  );
  check(
    'runtime_floor_versions',
    runtimeMatrix.length === 3 &&
      runtimeMatrix.every(
        receipt =>
          receipt.environment.node.replace(/^v/u, '') ===
          SUPPORTED_RELEASE_NODE_FLOORS_V1[
            receipt.environment.nodeMajor as SupportedReleaseNodeMajorV1
          ].join('.')
      ),
    'qualification must execute exact Node 22.12.0 / 24.0.0 / 26.0.0 floors'
  );
  check(
    'single_exact_tarball',
    runtimeMatrix.every(
      receipt =>
        receipt.artifactReceiptDigest === artifact.receiptDigest &&
        receipt.tarballSha256 === artifact.tarball.sha256 &&
        receipt.package.name === artifact.package.name &&
        receipt.package.version === artifact.package.version &&
        receipt.source.gitSha === artifact.source.gitSha &&
        receipt.source.dirty === artifact.source.dirty
    ),
    'every runtime source/version/tarball must bind to this artifact'
  );
  check(
    'runtime_probes',
    runtimeMatrix.length === 3 && runtimeMatrix.every(receipt => receipt.decision === 'GO'),
    'all installed CLI, PTY, Goal, native, Skill, MCP and recovery probes must pass'
  );
  const mismatches = CLI_RUNTIME_PROBE_IDS_V2.filter(id => {
    const probes = runtimeMatrix.map(receipt => receipt.probes.find(probe => probe.id === id));
    return (
      probes.some(probe => !probe) ||
      new Set(probes.map(probe => probe?.runnerDigest)).size !== 1 ||
      new Set(probes.map(probe => probe?.targetDigest)).size !== 1
    );
  });
  check(
    'runtime_probe_identity',
    runtimeMatrix.length === 3 && mismatches.length === 0,
    mismatches.length
      ? `runner/target mismatch: ${mismatches.join(',')}`
      : 'identical runners and installed targets'
  );
  check('harness_benchmark', input.evidence.benchmarkOk, input.evidence.benchmarkComparisonDigest);
  check(
    'task_eval',
    input.evidence.taskEvalDecision === 'GO',
    input.evidence.taskEvalComparisonDigest
  );
  check(
    'architecture_confluence',
    input.evidence.architectureDecision === 'GO',
    input.evidence.architectureConfluenceDigest
  );
  check('full_tests', input.evidence.fullTestsPassed, input.evidence.fullTestDigest);
  const content = deepFreeze({
    version: CLI_RELEASE_RECEIPT_VERSION_V2,
    kind: 'orion.cli-release' as const,
    createdAt: input.createdAt,
    artifact,
    runtimeMatrix,
    evidence: { ...input.evidence },
    checks,
    decision: checks.every(item => item.status === 'pass') ? ('GO' as const) : ('NO_GO' as const),
  });
  return deepFreeze({ ...content, receiptDigest: digestRuntimeValue(content) });
}

/** Recompute every decision and digest; a caller cannot turn NO_GO into GO in JSON. */
export function verifyReleaseReceiptV2(value: unknown): ReleaseReceiptV2 {
  const receipt = value as ReleaseReceiptV2;
  if (!receipt || receipt.version !== 2 || receipt.kind !== 'orion.cli-release') {
    throw new Error('Invalid CLI release receipt V2 envelope.');
  }
  const expected = createReleaseReceiptV2(receipt);
  if (expected.receiptDigest !== receipt.receiptDigest || expected.decision !== receipt.decision) {
    throw new Error('CLI release decision or digest mismatch.');
  }
  assertSerializedReceipt(receipt);
  return expected;
}

export function createGateEvidenceReceiptV1(
  input: Omit<GateEvidenceReceiptV1, 'receiptDigest'>
): GateEvidenceReceiptV1 {
  assertIsoTimestamp(input.createdAt, 'gate evidence createdAt');
  assertNonEmpty(input.gateId, 'gate evidence id');
  assertHexDigest(input.source.gitSha, 'gate evidence gitSha', 40, 64);
  assertNonEmpty(input.source.packageVersion, 'gate evidence package version');
  assertHexDigest(input.commandDigest, 'gate evidence command digest', 64, 64);
  assertHexDigest(input.outputDigest, 'gate evidence output digest', 64, 64);
  if (!Number.isFinite(input.durationMs) || input.durationMs < 0) {
    throw new Error('Gate evidence duration must be finite and non-negative.');
  }
  if (input.status !== 'pass' && input.status !== 'fail') {
    throw new Error('Gate evidence status must be pass or fail.');
  }
  const content = deepFreeze({ ...input });
  return deepFreeze({ ...content, receiptDigest: digestRuntimeValue(content) });
}

export function verifyGateEvidenceReceiptV1(value: unknown): GateEvidenceReceiptV1 {
  const receipt = value as GateEvidenceReceiptV1;
  if (!receipt || receipt.version !== 1 || receipt.kind !== 'orion.gate-evidence') {
    throw new Error('Invalid GateEvidenceReceiptV1 envelope.');
  }
  const expected = createGateEvidenceReceiptV1({
    version: receipt.version,
    kind: receipt.kind,
    createdAt: receipt.createdAt,
    gateId: receipt.gateId,
    source: receipt.source,
    commandDigest: receipt.commandDigest,
    outputDigest: receipt.outputDigest,
    durationMs: receipt.durationMs,
    status: receipt.status,
  });
  if (expected.receiptDigest !== receipt.receiptDigest) {
    throw new Error('Gate evidence receipt digest mismatch.');
  }
  assertSerializedReceipt(receipt);
  return expected;
}

function assertSerializedReceipt(value: { readonly receiptDigest: string }): void {
  const { receiptDigest, ...content } = value;
  if (digestRuntimeValue(content) !== receiptDigest) {
    throw new Error('Serialized receipt content was modified.');
  }
}

function assertIsoTimestamp(value: string, label: string): void {
  if (!value || Number.isNaN(Date.parse(value))) throw new Error(`${label} must be ISO-8601.`);
}

function assertNonEmpty(value: string, label: string): void {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} must not be empty.`);
}

function assertPositiveInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${label} must be a positive safe integer.`);
  }
}

function assertHexDigest(value: string, label: string, minLength: number, maxLength: number): void {
  if (
    typeof value !== 'string' ||
    value.length < minLength ||
    value.length > maxLength ||
    !/^[a-f0-9]+$/u.test(value)
  ) {
    throw new Error(`${label} must be a lowercase hexadecimal digest.`);
  }
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const nested of Object.values(value as Record<string, unknown>)) deepFreeze(nested);
  }
  return value;
}
