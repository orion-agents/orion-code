/**
 * v0.5.8 TOOL-01 — bounded out-of-band stdout/stderr evidence for one-shot
 * exec_command. The model-visible preview stays bounded, while a unique
 * diagnostic lost from the middle of a large log must be recoverable from the
 * first (and only) spawn through paginated per-channel artifact reads.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';

import { getProjectArtifactsDir } from '../src/services/config-dir';
import {
  channelArtifactToolName,
  storeArtifact,
  TOOL_ARTIFACT_WEB_SAFE_SUFFIX,
} from '../src/core/tool-artifacts';
import type { ToolContext } from '../src/framework/tool';
import { FileToolDetailRepository } from '../src/runtime/tool-detail-repository';
import { coreTool as execCommand } from '../src/tools/core/exec-command';
import { EXEC_COMMAND_EVIDENCE_MAX_BYTES } from '../src/tools/core/exec-command';

function writeEmitFixture(workspace: string, name: string, body: string): void {
  writeFileSync(join(workspace, name), body);
}

describe('exec_command per-channel output evidence (TOOL-01)', () => {
  let temp: string;
  let workspace: string;
  let context: ToolContext;
  let originalConfigDir: string | undefined;
  const repository = new FileToolDetailRepository();

  beforeEach(() => {
    temp = mkdtempSync(join(tmpdir(), 'orion-shell-evidence-'));
    workspace = join(temp, 'workspace');
    context = { cwd: workspace, config: { name: 'orion', mode: 'build' } };
    mkdirSync(workspace);
    originalConfigDir = process.env.ORION_CODE_CONFIG_DIR;
    process.env.ORION_CODE_CONFIG_DIR = join(temp, 'config');
  });

  afterEach(() => {
    if (originalConfigDir === undefined) delete process.env.ORION_CODE_CONFIG_DIR;
    else process.env.ORION_CODE_CONFIG_DIR = originalConfigDir;
    rmSync(temp, { recursive: true, force: true });
  });

  test('recovers a middle diagnostic from the first spawn with host counter=1', async () => {
    const token = `MIDDLE-DIAGNOSTIC-${Math.random().toString(36).slice(2, 10)}`;
    const counterPath = join(workspace, 'spawn-counter.txt');
    writeEmitFixture(
      workspace,
      'emit.cjs',
      `const fs = require('fs');
       const [,, counter, marker] = process.argv;
       fs.appendFileSync(counter, 'spawn\\n');
       const lines = [];
       for (let i = 0; i < 4096; i++) lines.push('stdout line ' + i + ' 进度🙂 ' + 'x'.repeat(12));
       lines[2048] = 'unique diagnostic ' + marker;
       process.stdout.write(lines.join('\\n') + '\\n');
       process.stderr.write('small stderr diagnostic\\n');`
    );

    const result = await execCommand.execute(
      { command: `node emit.cjs ${JSON.stringify(counterPath)} ${JSON.stringify(token)}` },
      context
    );

    // Exactly one real spawn for the whole scenario.
    expect(readFileSync(counterPath, 'utf8').match(/spawn\n/gu)).toHaveLength(1);

    // The bounded preview must not claim or leak the full stream.
    expect(result.success).toBe(true);
    expect(result.output).not.toContain(token);
    expect(Buffer.byteLength(result.output, 'utf8')).toBeLessThanOrEqual(51_200 + 64);
    expect(result.output).not.toContain('\ufffd');

    // Evidence metadata expresses original and retained sizes honestly.
    const evidence = result.metadata?.outputEvidence as {
      retentionCapBytes: number;
      stdout: {
        artifactId?: string;
        originalBytes: number;
        retainedBytes: number;
        capped: boolean;
      };
      stderr?: { artifactId?: string; originalBytes: number };
    };
    expect(evidence.retentionCapBytes).toBe(EXEC_COMMAND_EVIDENCE_MAX_BYTES);
    expect(evidence.stdout.capped).toBe(false);
    expect(evidence.stdout.originalBytes).toBeGreaterThan(51_200);
    expect(evidence.stdout.retainedBytes).toBe(evidence.stdout.originalBytes);
    expect(typeof evidence.stdout.artifactId).toBe('string');
    expect(result.summary).toContain(
      `${evidence.stdout.retainedBytes} of ${evidence.stdout.originalBytes}B retained`
    );

    // Small streams stay fully visible and need no separate evidence write.
    expect(evidence.stderr).toBeUndefined();

    // Stored evidence is a private file.
    const artifactDir = getProjectArtifactsDir(workspace);
    const artifactPath = join(artifactDir, `${evidence.stdout.artifactId}.txt`);
    expect((statSync(artifactPath).mode & 0o777) === 0o600).toBe(true);
    expect(existsWebSafeDerivative(artifactDir, evidence.stdout.artifactId!)).toBe(true);

    // A unique middle diagnostic is recoverable by bounded pagination on the
    // first call — no second spawn.
    const pages: string[] = [];
    let offsetBytes = 0;
    for (let guard = 0; guard < 10_000; guard++) {
      const page = await repository.read(
        {
          callId: evidence.stdout.artifactId!,
          sequence: 0,
          artifactId: evidence.stdout.artifactId,
          outputBytes: evidence.stdout.retainedBytes,
        },
        { offsetBytes, limitBytes: 8192 },
        workspace
      );
      expect(page.redacted).toBe(true);
      expect(page.totalBytes).toBe(evidence.stdout.retainedBytes);
      pages.push(page.content);
      if (page.nextOffsetBytes === undefined) break;
      expect(page.nextOffsetBytes).toBeGreaterThan(offsetBytes);
      offsetBytes = page.nextOffsetBytes;
    }
    expect(pages.join('')).toContain(`unique diagnostic ${token}`);
    expect(pages.join('')).not.toContain('\ufffd');
  });

  test('reports a capped stream without claiming completeness', async () => {
    writeEmitFixture(
      workspace,
      'emit-capped.cjs',
      `const lines = [];
       for (let i = 0; i < 40000; i++) lines.push('cap line ' + i + ' ' + 'y'.repeat(14));
       process.stdout.write(lines.join('\\n') + '\\n');`
    );

    const result = await execCommand.execute({ command: 'node emit-capped.cjs' }, context);

    expect(result.success).toBe(true);
    const evidence = result.metadata?.outputEvidence as {
      stdout: {
        artifactId?: string;
        originalBytes: number;
        retainedBytes: number;
        capped: boolean;
      };
    };
    expect(evidence.stdout.capped).toBe(true);
    expect(evidence.stdout.retainedBytes).toBe(EXEC_COMMAND_EVIDENCE_MAX_BYTES);
    expect(evidence.stdout.originalBytes).toBeGreaterThan(EXEC_COMMAND_EVIDENCE_MAX_BYTES);
    expect(typeof evidence.stdout.artifactId).toBe('string');

    const artifactPath = join(
      getProjectArtifactsDir(workspace),
      `${evidence.stdout.artifactId}.txt`
    );
    expect(statSync(artifactPath).size).toBe(EXEC_COMMAND_EVIDENCE_MAX_BYTES);
    expect(result.summary).toContain(
      `${EXEC_COMMAND_EVIDENCE_MAX_BYTES} of ${evidence.stdout.originalBytes}B retained`
    );
  });

  test.each([
    ['only stdout is clipped', 700, 450, true],
    ['both streams fit', 200, 200, false],
  ] as const)(
    'retains output selectively when %s',
    async (_label, stdoutBytes, stderrBytes, clipped) => {
      writeEmitFixture(
        workspace,
        'emit-combined.cjs',
        `process.stdout.write('x'.repeat(${stdoutBytes}));
       process.stderr.write('y'.repeat(${stderrBytes}));
       process.exitCode = 3;`
      );
      const result = await execCommand.execute(
        { command: 'node emit-combined.cjs', maxOutput: 1024 },
        context
      );

      expect(result.success).toBe(false);
      expect(result.metadata?.exitCode).toBe(3);
      expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(1024);
      if (clipped) {
        expect(result.output).toContain('stdout truncated');
        expect(result.metadata?.outputEvidence).toMatchObject({
          stdout: {
            artifactId: expect.any(String),
            originalBytes: stdoutBytes,
            retainedBytes: stdoutBytes,
          },
        });
        expect(result.metadata?.outputEvidence).not.toHaveProperty('stderr', expect.anything());
      } else {
        expect(result.output).not.toContain('truncated');
        expect(result.metadata?.outputEvidence).toBeUndefined();
      }
    }
  );

  test('retains both channels of a failed command below the storage threshold', async () => {
    const stdout = 'short stdout\n';
    const stderr = `${'a'.repeat(4400)}\nORION_DIAGNOSTIC_MID_61\n${'z'.repeat(2900)}\n`;
    writeEmitFixture(workspace, 'stdout.txt', stdout);
    writeEmitFixture(workspace, 'stderr.txt', stderr);
    writeEmitFixture(
      workspace,
      'emit-medium.cjs',
      `const fs = require('fs');
       process.stdout.write(fs.readFileSync('stdout.txt'));
       process.stderr.write(fs.readFileSync('stderr.txt'));
       process.exitCode = 7;`
    );

    const result = await execCommand.execute({ command: 'node emit-medium.cjs' }, context);

    expect(result.success).toBe(false);
    expect(result.metadata?.exitCode).toBe(7);
    expect(result.output).toContain('ORION_DIAGNOSTIC_MID_61');
    const evidence = result.metadata?.outputEvidence as {
      stdout: { artifactId: string; retainedBytes: number };
      stderr: { artifactId: string; retainedBytes: number };
    };
    expect(evidence).toMatchObject({
      stdout: { artifactId: expect.any(String), retainedBytes: Buffer.byteLength(stdout) },
      stderr: { artifactId: expect.any(String), retainedBytes: Buffer.byteLength(stderr) },
    });
    const artifactDir = getProjectArtifactsDir(workspace);
    expect(readFileSync(join(artifactDir, `${evidence.stdout.artifactId}.txt`), 'utf8')).toBe(
      stdout
    );
    expect(readFileSync(join(artifactDir, `${evidence.stderr.artifactId}.txt`), 'utf8')).toBe(
      stderr
    );
  });

  test('keeps the real result and marks evidence missing when the artifact write fails', async () => {
    // Block the artifact directory by occupying its path with a regular file.
    const artifactDir = getProjectArtifactsDir(workspace);
    mkdirSync(dirname(artifactDir), { recursive: true });
    writeFileSync(artifactDir, 'not a directory');

    writeEmitFixture(
      workspace,
      'emit-fail.cjs',
      `process.stdout.write('abcdefghij'.repeat(2048));
       process.stderr.write('stderr failure location\\n');`
    );

    const result = await execCommand.execute({ command: 'node emit-fail.cjs' }, context);

    // The actual execution result survives the storage failure unchanged.
    expect(result.success).toBe(true);
    expect(result.metadata?.exitCode).toBe(0);
    expect(Buffer.byteLength(result.output, 'utf8')).toBeGreaterThan(10_000);

    const evidence = result.metadata?.outputEvidence as {
      stdout: {
        artifactId?: string;
        originalBytes: number;
        retainedBytes: number;
        writeFailed?: true;
      };
    };
    expect(evidence.stdout.writeFailed).toBe(true);
    expect(evidence.stdout.artifactId).toBeUndefined();
    expect(evidence.stdout.retainedBytes).toBe(0);
    expect(evidence.stdout.originalBytes).toBe(20_480);
    expect(result.summary).toContain('stdout evidence unavailable');
  });

  test('lists channel artifacts with their captured stream', async () => {
    const stdout = storeArtifact(
      workspace,
      channelArtifactToolName('exec_command', 'stdout'),
      'out',
      3
    );
    const stderr = storeArtifact(
      workspace,
      channelArtifactToolName('exec_command', 'stderr'),
      'err',
      3
    );
    expect(stdout).not.toBeNull();
    expect(stderr).not.toBeNull();

    const entries = await repository.list(workspace);
    const byId = new Map(entries.map(entry => [entry.artifactId, entry]));
    expect(byId.get(stdout!.id)).toMatchObject({
      toolName: 'exec_command_stdout',
      channel: 'stdout',
    });
    expect(byId.get(stderr!.id)).toMatchObject({
      toolName: 'exec_command_stderr',
      channel: 'stderr',
    });
  });
});

function existsWebSafeDerivative(artifactDir: string, artifactId: string): boolean {
  try {
    statSync(join(artifactDir, `${artifactId}.txt${TOOL_ARTIFACT_WEB_SAFE_SUFFIX}`));
    return true;
  } catch {
    return false;
  }
}
