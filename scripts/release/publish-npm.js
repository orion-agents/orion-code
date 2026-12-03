const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const packageName = '@orion-agents/orion-code';
const registry = 'https://registry.npmjs.org/';
const stableVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const registryPollIntervalMs = 15_000;
// npm can acknowledge uploads minutes before the public registry exposes them.
const registryPollAttempts = 33;

async function readRegistry() {
  const url = new URL(encodeURIComponent(packageName), registry);
  // Registry CDN responses can stay cached even with Cache-Control: no-cache.
  url.searchParams.set('orion-release-read', String(Date.now()));
  const response = await fetch(url, {
    headers: { accept: 'application/vnd.npm.install-v1+json', 'cache-control': 'no-cache' },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`npm registry returned HTTP ${response.status}.`);
  return response.json();
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

function isNewerVersion(candidate, latest) {
  const latestParts = latest.split('.');
  for (const [index, part] of candidate.split('.').entries()) {
    if (part !== latestParts[index]) return BigInt(part) > BigInt(latestParts[index]);
  }
  return false;
}

function getApprovedTarball(projectDirectory, version, sourceSha) {
  // The upstream CI validates all gate evidence before uploading this receipt.
  const receipt = readJson(resolve(projectDirectory, '.release/receipt/release-receipt.json'));
  const artifact = receipt.artifact;
  if (receipt.kind !== 'orion.cli-release' || receipt.version !== 2 || receipt.decision !== 'GO') {
    throw new Error('Publishing requires a GO release receipt from CI.');
  }
  if (
    artifact?.source?.gitSha !== sourceSha ||
    artifact?.source?.dirty !== false ||
    artifact?.package?.name !== packageName ||
    artifact?.package?.version !== version
  ) {
    throw new Error('The release receipt does not match the tested commit and package version.');
  }

  const filename = `orion-agents-orion-code-${version}.tgz`;
  const path = resolve(projectDirectory, '.release/package', filename);
  const bytes = readFileSync(path);
  const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (
    artifact.tarball?.filename !== filename ||
    artifact.tarball.bytes !== bytes.length ||
    artifact.tarball.sha256 !== sha256 ||
    artifact.tarball.npmIntegrity !== integrity
  ) {
    throw new Error('The downloaded npm tarball does not match the approved artifact.');
  }
  return { path, integrity };
}

function git(projectDirectory, ...args) {
  return execFileSync('git', args, {
    cwd: projectDirectory,
    encoding: 'utf8',
    timeout: 15_000,
  }).trim();
}

function readMainSha(projectDirectory) {
  return git(projectDirectory, 'ls-remote', '--exit-code', 'origin', 'refs/heads/main').split(
    '\t'
  )[0];
}

function publishTarball(path) {
  execFileSync(
    'npm',
    [
      'publish',
      path,
      '--ignore-scripts',
      '--access',
      'public',
      '--tag',
      'latest',
      '--registry',
      registry,
    ],
    { stdio: 'inherit', timeout: 180_000 }
  );
}

function checkRegistryIntegrity(published, integrity, identity) {
  if (published && published.dist?.integrity !== integrity) {
    throw new Error(`Registry integrity does not match the approved tarball for ${identity}.`);
  }
}

async function publishNpmRelease({
  sourceSha,
  projectDirectory = process.cwd(),
  lookup = readRegistry,
  getMainSha = readMainSha,
  publish = publishTarball,
  wait = delay,
}) {
  const { name, version } = readJson(resolve(projectDirectory, 'package.json'));
  if (!/^[0-9a-f]{40}$/.test(sourceSha) || name !== packageName || typeof version !== 'string') {
    throw new Error('Invalid source commit or Orion Code package identity.');
  }
  if (!stableVersion.test(version)) return `Skipping non-stable version ${name}@${version}.`;

  const metadata = await lookup();
  const latest = metadata['dist-tags']?.latest;
  if (metadata.name !== name || !stableVersion.test(latest) || !metadata.versions?.[latest]) {
    throw new Error('Unable to confirm the current stable version in the npm registry.');
  }
  const alreadyPublished = metadata.versions[version];
  if (!isNewerVersion(version, latest)) {
    return alreadyPublished
      ? `Already published ${name}@${version}.`
      : `Skipping ${name}@${version} because latest is ${latest}.`;
  }
  const { path, integrity } = getApprovedTarball(projectDirectory, version, sourceSha);
  if (getMainSha(projectDirectory) !== sourceSha) {
    return `Skipping ${name}@${version} because main has advanced beyond ${sourceSha}.`;
  }

  const identity = `${name}@${version}`;
  checkRegistryIntegrity(alreadyPublished, integrity, identity);
  if (!alreadyPublished) publish(path);

  let lastObservation = metadata;
  let lastReadError;
  for (let attempt = 0; attempt < registryPollAttempts; attempt += 1) {
    if (attempt > 0) await wait(registryPollIntervalMs);
    let current;
    try {
      current = await lookup();
      lastReadError = undefined;
    } catch (error) {
      lastReadError = error;
      continue;
    }
    lastObservation = current;
    const published = current.versions?.[version];
    checkRegistryIntegrity(published, integrity, identity);
    if (!published) continue;

    const confirmedLatest = current['dist-tags']?.latest;
    if (confirmedLatest === version) {
      const action = alreadyPublished ? 'Verified' : 'Published and verified';
      return `${action} ${identity} as latest from ${sourceSha}.`;
    }
    if (stableVersion.test(confirmedLatest) && isNewerVersion(confirmedLatest, version)) {
      return `Verified ${identity} from ${sourceSha}. Latest advanced to ${confirmedLatest}.`;
    }
  }
  const visibility = lastObservation.versions?.[version]
    ? 'version visible'
    : 'version not yet visible';
  const lastLatest = lastObservation['dist-tags']?.latest ?? 'unknown';
  const readFailure = lastReadError ? ` Last registry read failed: ${lastReadError.message}` : '';
  throw new Error(
    `Registry verification timed out for ${identity} (${visibility}, latest is ${lastLatest}).${readFailure}`
  );
}

async function main() {
  const sourceSha = process.env.ORION_RELEASE_SHA;
  if (!sourceSha || git(process.cwd(), 'rev-parse', 'HEAD') !== sourceSha) {
    throw new Error('The checked-out commit does not match the CI run.');
  }
  console.log(await publishNpmRelease({ sourceSha }));
}

if (require.main === module) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { publishNpmRelease };
