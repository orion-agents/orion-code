import { mkdirSync } from 'fs';
import { resolve } from 'path';
import type { Readable } from 'stream';

import { buildTool, type ToolContext, type ToolResult } from '../../framework/tool';
import { describeEmptyCargoTest, isDirectCargoTest } from '../../framework/verification-command';
import {
  ARTIFACT_THRESHOLD,
  storeShellOutputArtifact,
  type ToolOutputChannel,
} from '../../core/tool-artifacts';
import { coreToolDescriptorV1 } from '../../runtime/core-tools/descriptors';
import {
  DEFAULT_PROCESS_YIELD_MS,
  MAX_PROCESS_YIELD_MS,
} from '../../runtime/shell-process-sessions';
import { CommandOutputBuffer } from '../../utils/command-output';
import { signalCommandProcess, spawnCommandProcess } from '../../utils/command-process';
import { assessCommandSecurity, containsRecursiveRm, isReadOnlyCommand } from '../bash_security';
import { describeSandboxPlan, planSandboxedCommand, resolveSandboxSettings } from '../sandbox';
import {
  compactOneLine,
  isExecCwdWithinWorkspace,
  normalizeToolPath,
  safePath,
  summarizeFailedToolResult,
  validateOptionalSafeInteger,
} from './common';

const EXEC_COMMAND_MIN_TIMEOUT_MS = 1;
const EXEC_COMMAND_MAX_TIMEOUT_MS = 600_000;
const EXEC_COMMAND_MIN_OUTPUT_BYTES = 1024;
const EXEC_COMMAND_MAX_OUTPUT_BYTES = 10 * 1024 * 1024;
// Leave room for status, summaries and budget metadata in the 2 KiB recovery receipt.
const FAILED_INLINE_OUTPUT_BYTES = 1280;

/**
 * v0.5.8 TOOL-01: per-channel out-of-band evidence cap. The first N bytes of
 * each stream are retained independently of the model-visible preview so a
 * diagnostic lost from the middle of a large log stays readable from the first
 * run. The artifact store also bounds the total retained workspace evidence.
 */
export const EXEC_COMMAND_EVIDENCE_MAX_BYTES = 1_048_576;

/** Honest per-stream evidence description attached to one-shot exec results. */
export interface ShellOutputChannelEvidence {
  channel: ToolOutputChannel;
  /** Total UTF-8 bytes the stream actually produced. */
  originalBytes: number;
  /** Bytes readable from the artifact; 0 when the evidence write failed. */
  retainedBytes: number;
  /** True when the stream exceeded the evidence retention cap. */
  capped: boolean;
  /** Artifact reference; absent when nothing was stored. */
  artifactId?: string;
  /** True when the artifact could not be written; evidence is missing. */
  writeFailed?: true;
}

export interface ShellOutputEvidence {
  retentionCapBytes: number;
  stdout?: ShellOutputChannelEvidence;
  stderr?: ShellOutputChannelEvidence;
}

const descriptor = coreToolDescriptorV1('exec_command');

export const coreTool = buildTool({
  name: descriptor.name,
  aliases: [...descriptor.aliases],
  description: descriptor.description,
  parameters: structuredClone(descriptor.parameters),
  execute: async (args, context) => {
    // Ensure command is a valid string
    const command = args.command;
    if (!command || typeof command !== 'string') {
      return { success: false, output: '', error: 'exec_command requires a command parameter' };
    }
    return execCommand(command, args, context);
  },
  validateInput: args =>
    validateOptionalSafeInteger(
      args,
      'exec_command',
      'timeout',
      EXEC_COMMAND_MIN_TIMEOUT_MS,
      EXEC_COMMAND_MAX_TIMEOUT_MS
    ) ??
    validateOptionalSafeInteger(
      args,
      'exec_command',
      'maxOutput',
      EXEC_COMMAND_MIN_OUTPUT_BYTES,
      EXEC_COMMAND_MAX_OUTPUT_BYTES
    ) ??
    (args.interactive !== undefined && typeof args.interactive !== 'boolean'
      ? 'exec_command interactive must be a boolean'
      : undefined) ??
    (args.yieldMs !== undefined && args.interactive !== true
      ? 'exec_command yieldMs requires interactive: true'
      : undefined) ??
    validateOptionalSafeInteger(args, 'exec_command', 'yieldMs', 0, MAX_PROCESS_YIELD_MS),
  isDestructive: args => {
    const cmd = (args.command as string) || '';
    return containsRecursiveRm(cmd) || /(?:^|[;&|]\s*)(?:[^\s]+\/)?(?:mkfs|dd)(?:\s|$)/.test(cmd);
  },
  checkPermissions: (args, context) => {
    const cmd = (args.command as string) || '';

    // Use the bash_security module for comprehensive checks
    const security = assessCommandSecurity(cmd);

    if (security.level === 'blocked') {
      return {
        behavior: 'deny',
        reason: security.reason || `Command blocked by safety policy: ${cmd.slice(0, 50)}`,
      };
    }

    // v0.1.3-2 §1.2: a configured-but-unusable sandbox is a hard deny, decided
    // here so the user sees the reason instead of an opaque execution failure.
    let paths: { workdir: string; projectRoot: string };
    try {
      paths = resolveExecCommandPaths(args.cwd as string | undefined, context?.cwd);
    } catch (error) {
      return {
        behavior: 'deny',
        reason: error instanceof Error ? error.message : 'exec_command cwd is outside workspace',
      };
    }
    const { workdir, projectRoot } = paths;
    const sandboxSettings = resolveSandboxSettings(projectRoot);
    let sandboxNote = '';
    if ((sandboxSettings.profile ?? 'none') !== 'none') {
      const plan = planSandboxedCommand(cmd, {
        cwd: workdir,
        projectRoot,
        settings: sandboxSettings,
      });
      if (!plan.ok) {
        return {
          behavior: 'deny',
          reason: `sandbox profile "${plan.profile}" is configured but cannot be applied — ${plan.reason}`,
        };
      }
      sandboxNote = ` [${describeSandboxPlan(plan)}]`;
    }

    if (security.level === 'safe' && security.isReadOnly && args.interactive !== true) {
      return { behavior: 'allow' };
    }

    if (security.level === 'caution') {
      return {
        behavior: 'ask',
        reason: (security.reason || 'Command requires confirmation') + sandboxNote,
      };
    }

    // Default: ask for confirmation
    return { behavior: 'ask', reason: 'Command requires confirmation' + sandboxNote };
  },
  isReadOnly: args => {
    const cmd = (args.command as string) || '';
    return args.interactive !== true && isReadOnlyCommand(cmd);
  },
  isConcurrencySafe: args => {
    const cmd = (args.command as string) || '';
    return args.interactive !== true && isReadOnlyCommand(cmd);
  },
  userFacingName: args => `Exec ${compactOneLine((args.command as string) || '', 80)}`,
  getSummary: (args, result) => {
    const command = (args.command as string) || '';
    const commandSummary = command ? `\n  $ ${compactOneLine(command, 160)}` : '';
    if (!result.success) {
      const detail = summarizeFailedToolResult(result);
      return `🔧 exec → error${detail ? ` (${detail})` : ''}${commandSummary}`;
    }
    const bytes = Buffer.byteLength(result.output, 'utf8');
    return `🔧 exec (${bytes}B output)${commandSummary}`;
  },
});

function collectOutput(
  stream: Readable,
  maxBytes: number,
  name: 'stdout' | 'stderr'
): CommandOutputBuffer {
  const output = new CommandOutputBuffer(
    maxBytes,
    `\n[... ${name} truncated]\n`,
    EXEC_COMMAND_EVIDENCE_MAX_BYTES
  );
  // Let the stream resolve UTF-8 characters split across pipe buffers.
  stream.setEncoding('utf8');
  stream.on('data', (chunk: string) => output.append(chunk));
  return output;
}

/**
 * TOOL-01: store independent stdout/stderr evidence for this invocation using
 * the shared artifact store (0600 files, redacted web-safe derivative, 24h
 * cleanup). Evidence is captured whenever a stream can be lost from the
 * model-visible preview; per-channel reads stay available even when the
 * combined preview mixes or clips the streams.
 */
function storeOutputEvidence(
  projectRoot: string,
  stdout: CommandOutputBuffer,
  stderr: CommandOutputBuffer,
  previewLimits?: Record<ToolOutputChannel, number>,
  retainBoth = false
): ShellOutputEvidence | undefined {
  const captureChannel = (
    channel: ToolOutputChannel,
    buffer: CommandOutputBuffer
  ): ShellOutputChannelEvidence | undefined => {
    const previewLimit = retainBoth ? 0 : (previewLimits?.[channel] ?? ARTIFACT_THRESHOLD);
    if (!buffer.truncated && buffer.bytes <= Math.min(ARTIFACT_THRESHOLD, previewLimit)) {
      return undefined;
    }
    const entry: ShellOutputChannelEvidence = {
      channel,
      originalBytes: buffer.totalBytes,
      retainedBytes: buffer.evidenceBytes,
      capped: buffer.evidenceCapped,
    };
    const artifact = storeShellOutputArtifact(
      projectRoot,
      channel,
      buffer.evidence(),
      buffer.evidenceBytes
    );
    if (artifact) {
      entry.artifactId = artifact.id;
    } else {
      // Storage failed: nothing is readable out-of-band, so the result must
      // not claim retained evidence. The actual execution result is unchanged.
      entry.retainedBytes = 0;
      entry.writeFailed = true;
    }
    return entry;
  };

  const evidence: ShellOutputEvidence = {
    retentionCapBytes: EXEC_COMMAND_EVIDENCE_MAX_BYTES,
    stdout: captureChannel('stdout', stdout),
    stderr: captureChannel('stderr', stderr),
  };
  return evidence.stdout || evidence.stderr ? evidence : undefined;
}

/** Bounded, honest evidence pointer for the model-visible result summary. */
function describeOutputEvidence(evidence: ShellOutputEvidence): string {
  const parts: string[] = [];
  for (const channel of ['stdout', 'stderr'] as const) {
    const entry = evidence[channel];
    if (!entry) continue;
    parts.push(
      entry.artifactId
        ? `${channel} evidence artifact ${entry.artifactId} (${entry.retainedBytes} of ${entry.originalBytes}B retained)`
        : `${channel} evidence unavailable (${entry.originalBytes}B stream, storage limit or write failure)`
    );
  }
  return parts.join('; ');
}

function failedOutput(
  stdout: CommandOutputBuffer,
  stderr: CommandOutputBuffer,
  maxBytes: number
): { output: string; previewLimits?: Record<ToolOutputChannel, number> } {
  if (!stderr.truncated && !stderr.render().trim()) return { output: stdout.render().trim() };
  if (!stdout.truncated && !stdout.render().trim()) return { output: stderr.render().trim() };

  // Reserve space for both streams. Put stderr first so the diagnostic
  // survives even when the model-visible preview is smaller than this result.
  const stderrHeader = '[stderr]\n';
  const stdoutHeader = '\n[stdout]\n';
  const room = maxBytes - Buffer.byteLength(stderrHeader + stdoutHeader, 'utf8');
  const stdoutLimit = room - Math.min(stderr.bytes, Math.floor(room / 2));
  const stderrLimit = room - Math.min(stdout.bytes, stdoutLimit);
  return {
    output:
      stderrHeader +
      stderr.render(stderrLimit).trim() +
      stdoutHeader +
      stdout.render(stdoutLimit).trim(),
    previewLimits: { stderr: stderrLimit, stdout: stdoutLimit },
  };
}

// Issue #32 #3.2: execCommand_ 支持 abortSignal
function resolveExecCommandPaths(
  cwd?: string,
  baseCwd?: string
): { workdir: string; projectRoot: string } {
  const projectRoot = resolve(baseCwd ?? process.cwd());
  if (!cwd) return { workdir: projectRoot, projectRoot };

  const normalizedCwd = normalizeToolPath(cwd);
  const workdir = safePath(normalizedCwd, projectRoot);
  if (!isExecCwdWithinWorkspace(workdir, projectRoot)) {
    throw new Error('exec_command cwd must stay within the workspace');
  }
  return {
    workdir,
    projectRoot,
  };
}

async function execCommand(
  command: string,
  args: Record<string, unknown>,
  context: ToolContext
): Promise<ToolResult> {
  let paths: { workdir: string; projectRoot: string };
  try {
    paths = resolveExecCommandPaths(args.cwd as string | undefined, context.cwd);
  } catch (error) {
    return {
      success: false,
      output: '',
      error: error instanceof Error ? error.message : 'exec_command cwd is outside workspace',
    };
  }
  const { workdir, projectRoot } = paths;

  // v0.1.3-2 §1.2: plan the (possibly sandboxed) argv before spawning. A
  // configured sandbox that cannot be honoured must refuse the command rather
  // than silently degrade into an unsandboxed run.
  const plan = planSandboxedCommand(command, {
    cwd: workdir,
    projectRoot,
    settings: resolveSandboxSettings(projectRoot),
  });
  if (!plan.ok) {
    return {
      success: false,
      output: '',
      error:
        `Refusing to run: sandbox profile "${plan.profile}" is configured but cannot be applied — ${plan.reason}. ` +
        'Set sandbox.profile to "none" to run without isolation.',
    };
  }

  const timeoutMs = (args.timeout as number | undefined) ?? 30_000;
  const maxBytes = (args.maxOutput as number | undefined) ?? 51_200;
  const { abortSignal } = context;
  if (args.interactive === true) {
    if (!context.shellProcesses) {
      return {
        success: false,
        output: '',
        error: 'Interactive processes require an active runtime turn.',
      };
    }
    if (plan.backend === 'docker') {
      return {
        success: false,
        output: '',
        error: 'The Docker sandbox does not support interactive process sessions.',
      };
    }
    return context.shellProcesses.start({
      file: plan.file,
      args: plan.args,
      cwd: workdir,
      projectRoot,
      backend: plan.backend,
      timeoutMs,
      maxOutputBytes: maxBytes,
      yieldMs: (args.yieldMs as number | undefined) ?? DEFAULT_PROCESS_YIELD_MS,
      signal: abortSignal,
    });
  }

  return new Promise(resolve => {
    // The docker backend bind-mounts `workdir` into the container; the host
    // directory must exist at container-creation time or the mount fails with a
    // confusing "nonexistent directory" error. Create it deterministically
    // rather than relying on docker to materialise it.
    if (plan.backend === 'docker') {
      try {
        mkdirSync(workdir, { recursive: true });
      } catch {
        // If it cannot be created we let the spawn fail with a clear error.
      }
    }

    // Use spawn for streaming output with truncation support. The user command
    // is a single argv element, so no intermediate shell re-parses it.
    const child = spawnCommandProcess(plan.file, plan.args, workdir);

    // Issue #53: exec_command runs a complete command as a single argv element
    // and never pipes input into it. If stdin stays open, stdin-reading commands
    // (cat, sort, grep, `python3 -`, ...) block waiting for EOF until the timeout.
    // Close it immediately so the child receives EOF and can proceed.
    child.stdin?.end();

    const stdout = collectOutput(child.stdout, maxBytes, 'stdout');
    const stderr = collectOutput(child.stderr, maxBytes, 'stderr');
    let interrupted: 'aborted' | 'timeout' | null = null;

    // Issue #32 #3.2: AbortSignal 处理
    // Declared uninitialized on purpose: `finish()` below closes over it before the
    // `timeoutId = setTimeout(...)` assignment. `const` without an initializer is a
    // compile error (TS1155), and inlining the assignment would put it in the closure's TDZ.
    // eslint-disable-next-line prefer-const
    let timeoutId: NodeJS.Timeout | undefined;
    let killTimerId: NodeJS.Timeout | undefined;
    let settled = false;
    let escalated = false;

    const finish = (result: ToolResult) => {
      if (settled) return;
      settled = true;
      if (timeoutId) clearTimeout(timeoutId);
      if (killTimerId) clearTimeout(killTimerId);
      if (abortSignal) {
        abortSignal.removeEventListener('abort', abortHandler);
      }
      resolve(result);
    };

    const escalateChild = () => {
      if (settled || escalated) return;
      escalated = true;
      signalCommandProcess(child, 'SIGKILL');
    };

    const terminateChild = () => {
      if (killTimerId || !signalCommandProcess(child, 'SIGTERM')) return;
      killTimerId = setTimeout(escalateChild, 500);
      killTimerId.unref?.();
    };

    const abortHandler = () => {
      interrupted = 'aborted';
      terminateChild();
    };

    if (abortSignal) {
      abortSignal.addEventListener('abort', abortHandler);
      if (abortSignal.aborted) {
        abortHandler();
      }
    }

    // Timeout handling
    timeoutId = setTimeout(() => {
      if (!interrupted) {
        interrupted = 'timeout';
        terminateChild();
      }
    }, timeoutMs);

    child.on('close', (code, signal) => {
      if (killTimerId && process.platform !== 'win32') {
        // The shell can exit while group members with redirected pipes are still alive.
        // Finish the interrupted group's cleanup before clearing its escalation timer.
        escalateChild();
      }
      const failure =
        interrupted || code !== 0 ? failedOutput(stdout, stderr, maxBytes) : undefined;
      const retainFailedStreams =
        failure !== undefined &&
        interrupted === null &&
        code !== null &&
        (failure.output.length > FAILED_INLINE_OUTPUT_BYTES ||
          Buffer.byteLength(JSON.stringify(failure.output)) > FAILED_INLINE_OUTPUT_BYTES);
      const evidence = storeOutputEvidence(
        projectRoot,
        stdout,
        stderr,
        failure?.previewLimits,
        retainFailedStreams
      );
      if (failure) {
        const error =
          interrupted === 'aborted'
            ? 'Command aborted by user'
            : interrupted === 'timeout'
              ? 'Command timed out after ' + timeoutMs + 'ms'
              : signal
                ? 'Command terminated by signal ' + signal
                : 'Command exited with code ' + code;
        finish({
          success: false,
          output: failure.output,
          error,
          ...(evidence ? { summary: describeOutputEvidence(evidence) } : {}),
          metadata: {
            ...(!interrupted && code !== null ? { exitCode: code } : {}),
            ...(interrupted
              ? { termination: interrupted === 'timeout' ? 'timeout' : 'cancelled' }
              : {}),
            ...(interrupted === 'timeout' ? { timedOut: true } : {}),
            ...(evidence ? { outputEvidence: evidence } : {}),
          },
        });
        return;
      }
      const output = stdout.render().trim();
      // Use the complete retained stream when the display preview has dropped lines.
      const verification =
        !stdout.evidenceCapped && isDirectCargoTest(command)
          ? describeEmptyCargoTest(stdout.truncated ? stdout.evidence() : output)
          : undefined;
      finish({
        metadata: {
          exitCode: code,
          ...(evidence ? { outputEvidence: evidence } : {}),
          ...(verification ? { verification } : {}),
        },
        success: true,
        output: output || '(no output)',
        error: stderr.render().trim() || undefined,
        ...(evidence ? { summary: describeOutputEvidence(evidence) } : {}),
      });
    });

    child.on('error', err => {
      finish({
        success: false,
        output: '',
        error: err.message,
      });
    });
  });
}
