import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { publishNpmRelease } = require('../scripts/release/publish-npm.js') as {
  publishNpmRelease(options: {
    sourceSha: string;
    projectDirectory: string;
    lookup: () => Promise<unknown>;
    getMainSha: () => string;
    publish: (path: string) => void;
    wait: (ms: number) => Promise<void>;
  }): Promise<string>;
};

const name = '@orion-agents/orion-code';
const sourceSha = 'a'.repeat(40);
const previousVersion = '0.4.9';
const candidateVersion = '0.4.10';
const filename = `orion-agents-orion-code-${candidateVersion}.tgz`;
const tarball = Buffer.from('CI tarball fixture');
const integrity = `sha512-${createHash('sha512').update(tarball).digest('base64')}`;

function registryMetadata(latest = previousVersion, candidateIntegrity?: string) {
  return {
    name,
    'dist-tags': { latest },
    versions: {
      [previousVersion]: {},
      ...(candidateIntegrity
        ? { [candidateVersion]: { dist: { integrity: candidateIntegrity } } }
        : {}),
    },
  };
}

let projectDirectory: string;
let lookup: jest.Mock;
let getMainSha: jest.Mock;
let publish: jest.Mock;
let wait: jest.Mock;

function writeManifest(version: string) {
  writeFileSync(join(projectDirectory, 'package.json'), JSON.stringify({ name, version }));
}

function writeArtifact({ decision = 'GO', gitSha = sourceSha, version = candidateVersion } = {}) {
  const artifactDir = join(projectDirectory, '.release', 'package');
  const receiptDir = join(projectDirectory, '.release', 'receipt');
  mkdirSync(artifactDir, { recursive: true });
  mkdirSync(receiptDir, { recursive: true });
  writeFileSync(join(artifactDir, filename), tarball);
  writeFileSync(
    join(receiptDir, 'release-receipt.json'),
    JSON.stringify({
      kind: 'orion.cli-release',
      version: 2,
      decision,
      artifact: {
        source: { gitSha, dirty: false },
        package: { name, version },
        tarball: {
          filename,
          bytes: tarball.length,
          sha256: createHash('sha256').update(tarball).digest('hex'),
          npmIntegrity: integrity,
        },
      },
    })
  );
  return join(artifactDir, filename);
}

function run() {
  return publishNpmRelease({ sourceSha, projectDirectory, lookup, getMainSha, publish, wait });
}

beforeEach(() => {
  projectDirectory = mkdtempSync(join(tmpdir(), 'orion-npm-publish-'));
  writeManifest(candidateVersion);
  lookup = jest.fn().mockResolvedValue(registryMetadata());
  getMainSha = jest.fn().mockReturnValue(sourceSha);
  publish = jest.fn();
  wait = jest.fn().mockResolvedValue(undefined);
});

afterEach(() => {
  rmSync(projectDirectory, { recursive: true, force: true });
});

test.each([
  [previousVersion, 'Already published'],
  ['0.4.8', 'latest is 0.4.9'],
  ['0.4.10-rc.1', 'Skipping non-stable version'],
])('skips %s before loading the artifact or calling npm', async (version, expected) => {
  writeManifest(version);
  await expect(run()).resolves.toContain(expected);
  expect(publish).not.toHaveBeenCalled();
});

test('resumes verification when the matching version is public before latest updates', async () => {
  writeArtifact();
  lookup
    .mockResolvedValueOnce(registryMetadata(previousVersion, integrity))
    .mockResolvedValueOnce(registryMetadata(previousVersion, integrity))
    .mockResolvedValueOnce(registryMetadata(candidateVersion, integrity));

  await expect(run()).resolves.toContain(`Verified ${name}@${candidateVersion} as latest`);
  expect(publish).not.toHaveBeenCalled();
  expect(wait).toHaveBeenCalledTimes(1);
});

test('rejects a different tarball already visible under the target version', async () => {
  writeArtifact();
  lookup.mockResolvedValue(registryMetadata(previousVersion, 'sha512-different'));
  await expect(run()).rejects.toThrow('Registry integrity does not match');
  expect(publish).not.toHaveBeenCalled();
});

test.each([
  [{ decision: 'NO_GO' }, 'requires a GO release receipt'],
  [{ gitSha: 'b'.repeat(40) }, 'does not match the tested commit'],
  [{ version: previousVersion }, 'does not match the tested commit'],
])('blocks a mismatched release receipt %o', async (options, expected) => {
  writeArtifact(options);
  await expect(run()).rejects.toThrow(expected);
  expect(publish).not.toHaveBeenCalled();
});

test('blocks a changed tarball and skips a superseded CI run', async () => {
  writeFileSync(writeArtifact(), 'changed');
  await expect(run()).rejects.toThrow('downloaded npm tarball does not match');
  writeArtifact();
  getMainSha.mockReturnValue('b'.repeat(40));
  await expect(run()).resolves.toContain('main has advanced');
  expect(publish).not.toHaveBeenCalled();
});

test('publishes the exact tarball once and waits for the registry to confirm latest and integrity', async () => {
  const path = writeArtifact();
  lookup
    .mockResolvedValueOnce(registryMetadata())
    .mockRejectedValueOnce(new Error('temporary registry read failure'))
    .mockResolvedValueOnce(registryMetadata(previousVersion, integrity))
    .mockResolvedValueOnce(registryMetadata(candidateVersion, integrity));

  await expect(run()).resolves.toContain(`Published and verified ${name}@${candidateVersion}`);
  expect(publish).toHaveBeenCalledWith(path);
  expect(publish).toHaveBeenCalledTimes(1);
  expect(wait).toHaveBeenCalledTimes(2);
});

test('keeps checking when npm processing outlasts the first 30 seconds', async () => {
  const path = writeArtifact();
  for (let read = 0; read < 12; read += 1) {
    lookup.mockResolvedValueOnce(registryMetadata());
  }
  lookup.mockResolvedValueOnce(registryMetadata(candidateVersion, integrity));

  await expect(run()).resolves.toContain(`Published and verified ${name}@${candidateVersion}`);
  expect(publish).toHaveBeenCalledWith(path);
  expect(publish).toHaveBeenCalledTimes(1);
  expect(wait).toHaveBeenCalledTimes(11);
  expect(wait.mock.calls.reduce((elapsed, [ms]) => elapsed + ms, 0)).toBeGreaterThan(30_000);
});

test('verifies the published bytes if a newer stable release is already latest', async () => {
  writeArtifact();
  lookup
    .mockResolvedValueOnce(registryMetadata())
    .mockResolvedValueOnce(registryMetadata('0.4.11', integrity));

  await expect(run()).resolves.toContain('Latest advanced to 0.4.11.');
  expect(publish).toHaveBeenCalledTimes(1);
});

test('reports an unconfirmed latest tag without sending a second publish', async () => {
  writeArtifact();
  lookup
    .mockResolvedValueOnce(registryMetadata())
    .mockResolvedValue(registryMetadata(previousVersion, integrity));

  await expect(run()).rejects.toThrow(
    `Registry verification timed out for ${name}@${candidateVersion} (version visible, latest is ${previousVersion}).`
  );
  expect(publish).toHaveBeenCalledTimes(1);
  expect(lookup.mock.calls.length).toBeLessThan(50);
});

test('reports a registry integrity mismatch without retrying the publication', async () => {
  writeArtifact();
  lookup
    .mockResolvedValueOnce(registryMetadata())
    .mockResolvedValueOnce(registryMetadata(candidateVersion, 'sha512-different'));

  await expect(run()).rejects.toThrow('Registry integrity does not match');
  expect(publish).toHaveBeenCalledTimes(1);
});
