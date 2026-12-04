import {
  classifyDirectVerificationCommand,
  identifyVerificationRunner,
  SHELL_CONTROL_OPERATOR,
  type VerificationToolFeedback,
} from '../framework/verification-command';
import { redactTraceText } from '../services/redaction';
import { scanShellCommand } from '../utils/shell-command';

const displayCommand = /^(?:head|tail)(?:[ \t]+-(?:[0-9]+|n[ \t]*[0-9]+))?$/u;
const retryOutputLimit = 4096;

/** Describe an identifiable check whose Shell composition hides its individual exit status. */
export function describeCompoundVerification(
  command: string,
  args: Readonly<Record<string, unknown>>
): VerificationToolFeedback | undefined {
  if (!SHELL_CONTROL_OPERATOR.test(command)) return;
  const operators: string[] = [];
  const scan = scanShellCommand(command, operator => operators.push(operator));
  if (!operators.length) return;

  const commands = scan.segments.map(segment => segment.replace(/[ \t]+2>&1$/u, ''));
  const kind = commands.map(identifyVerificationRunner).find(check => check !== undefined);
  if (!kind) return;

  const pipe = operators.includes('|');
  const retryCommand =
    scan.supported &&
    !scan.writesFile &&
    operators.length === 1 &&
    operators[0] === '|' &&
    commands.length === 2 &&
    classifyDirectVerificationCommand(commands[0]) === kind &&
    displayCommand.test(commands[1]) &&
    !scan.segments[0].includes('\\') &&
    !/[<>&]/u.test(commands[0])
      ? commands[0]
      : undefined;
  const cwd = typeof args.cwd === 'string' ? args.cwd : '.';
  const maxOutput =
    typeof args.maxOutput === 'number' && args.maxOutput >= 1024
      ? Math.min(args.maxOutput, retryOutputLimit)
      : retryOutputLimit;
  const retryArgs = retryCommand
    ? {
        command: retryCommand,
        cwd,
        maxOutput,
        ...(typeof args.timeout === 'number' ? { timeout: args.timeout } : {}),
      }
    : undefined;
  const retry =
    retryArgs &&
    redactTraceText(retryArgs.command) === retryArgs.command &&
    redactTraceText(cwd) === cwd &&
    Buffer.byteLength(JSON.stringify(retryArgs), 'utf8') <= 768
      ? { tool: 'exec_command' as const, args: retryArgs }
      : undefined;

  return {
    kind,
    status: 'unverified',
    reason: pipe ? 'shell_pipeline' : 'compound_shell',
    message: pipe
      ? 'The shell status can come from the final pipeline command. This execution supplied no verification receipt.'
      : 'The compound shell status does not establish the individual check result. No verification receipt was recorded.',
    ...(retry ? { retry } : {}),
  };
}
