import { resolve } from 'path';
import { digestRuntimeValue } from '../runtime/protocol/canonical';
import type { ToolExternalAssertion } from './external-assertion';

export const ADAPTIVE_CHECKPOINT_REQUESTS = 8;

// Accept direct checks with meaningful exit semantics. A shell wrapper or
// arbitrary successful output alone does not establish workspace progress.
const DIRECT_VERIFICATION =
  /^(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|build|lint|typecheck|type-check)|npx\s+(?:jest|vitest|tsc|eslint)|(?:pytest|mypy|pyright|jest|vitest|tsc|eslint|stylelint)|(?:go|cargo)\s+(?:test|build)|git\s+diff\s+--check)(?=\s|$)/u;
const DIRECT_REPOSITORY_READ =
  /^(?:(?:rg|grep|cat|head|tail|ls)|git\s+(?:grep|show|log|status|diff|ls-files))(?=\s|$)/u;
const COMPOUND_SHELL = /[;&|\x60\n\r]|\$\(/u;
const READ_TRUNCATION_NOTE =
  /\n\n\[\.\.\. truncated(?:, \d+ more lines; showing lines \d+-\d+ of \d+| at \d+B(?: of \d+B)?)\]$/u;

interface LoopObservation {
  readonly name: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly output: string;
  readonly fileEdit?: boolean;
  readonly assertion?: ToolExternalAssertion;
}

/** Request-scoped evidence. Assistant prose, failed actions and repeated probes earn no progress. */
export class LoopProgress {
  private readonly seen = new Set<string>();
  private lastProgress = 0;
  private recoveryAt: number | undefined;

  constructor(private readonly cwd: string) {}

  observe(observation: LoopObservation, requests: number): void {
    const { name, args, output, fileEdit, assertion } = observation;
    if (name === 'todo_write') return;
    const verified = assertion?.status === 'passed' ? assertion : undefined;
    const command = typeof args.command === 'string' ? args.command.trim() : '';
    const direct = name === 'exec_command' && !COMPOUND_SHELL.test(command);
    const verificationCommand = direct && DIRECT_VERIFICATION.test(command);
    const repositoryRead = direct && DIRECT_REPOSITORY_READ.test(command);
    if (name === 'exec_command' && !verified && !verificationCommand && !repositoryRead) return;
    if (
      name === 'edit_file' &&
      (args.preview === true ||
        (typeof args.old_string === 'string' && args.old_string === args.new_string))
    )
      return;

    const observed = (
      name === 'read_file' ? output.replace(READ_TRUNCATION_NOTE, '') : output
    ).trim();
    if (!observed && !fileEdit && !verified && !verificationCommand) return;

    const path = typeof args.path === 'string' ? resolve(this.cwd, args.path) : undefined;
    const commandCwd = resolve(this.cwd, typeof args.cwd === 'string' ? args.cwd : '.');
    const identity = verified
      ? [verified.provider, verified.action, verified.target, verified.observedValue]
      : verificationCommand
        ? [name, commandCwd, command]
        : repositoryRead
          ? [name, commandCwd, observed]
          : fileEdit && path
            ? [name, path, args.content, args.old_string, args.new_string]
            : name === 'read_file' && path
              ? // Reading different ranges of a file can be necessary. Credit stable,
                // distinct content in that file, regardless of relative-path spelling.
                [name, path, observed]
              : name === 'grep' ||
                  name === 'glob' ||
                  name === 'list_files' ||
                  name === 'git_status' ||
                  name === 'git_diff'
                ? [name, observed]
                : [name, args];
    const digest = digestRuntimeValue(identity);
    if (this.seen.has(digest)) return;
    this.seen.add(digest);
    this.lastProgress = requests;
    this.recoveryAt = undefined;
  }

  checkpoint(requests: number): 'working' | 'recover' | 'stop' {
    if (requests - this.lastProgress < ADAPTIVE_CHECKPOINT_REQUESTS) return 'working';
    if (this.recoveryAt !== undefined) {
      return requests - this.recoveryAt < ADAPTIVE_CHECKPOINT_REQUESTS ? 'working' : 'stop';
    }
    this.recoveryAt = requests;
    return 'recover';
  }

  recentlyAdvanced(requests: number): boolean {
    return this.lastProgress > 0 && requests - this.lastProgress < ADAPTIVE_CHECKPOINT_REQUESTS;
  }
}
