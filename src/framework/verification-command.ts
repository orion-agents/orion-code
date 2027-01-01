import { stripVTControlCharacters } from 'node:util';

import { literalShellWords, scanShellCommand } from '../utils/shell-command';

export const LOCAL_VERIFICATION_KINDS = ['test', 'build', 'lint', 'typecheck', 'diff'] as const;

export type LocalVerificationKind = (typeof LOCAL_VERIFICATION_KINDS)[number];
export type VerificationCommandKind = LocalVerificationKind | 'generic';

/** Model-visible diagnostic. Evidence is derived independently from executor receipts. */
export interface VerificationToolFeedback {
  readonly kind: VerificationCommandKind;
  readonly status: 'passed' | 'failed' | 'unverified';
  readonly reason?:
    | 'shell_pipeline'
    | 'compound_shell'
    | 'workspace_unavailable'
    | 'interrupted'
    | 'process_did_not_exit'
    | 'test_execution_disabled'
    | 'no_tests_executed';
  readonly message?: string;
  readonly retry?: {
    readonly tool: 'exec_command';
    readonly args: {
      readonly command: string;
      readonly cwd: string;
      readonly maxOutput: number;
      readonly timeout?: number;
    };
  };
}

export type VerificationToolStatus = Pick<VerificationToolFeedback, 'kind' | 'status' | 'reason'>;

/** Projected by the authoritative executor, outside of model-visible tool output. */
export interface LocalVerificationReceipt {
  readonly kind: VerificationCommandKind;
  readonly toolReceiptDigest: string;
  readonly command: string;
  readonly cwd: string;
  readonly passed: boolean;
}

export function isLocalVerificationKind(value: unknown): value is LocalVerificationKind {
  return LOCAL_VERIFICATION_KINDS.some(kind => kind === value);
}

export function verificationToolStatus(value: unknown): VerificationToolStatus | undefined {
  if (!value || typeof value !== 'object') return;
  const { kind, status, reason } = value as Partial<VerificationToolFeedback>;
  if (
    (kind === 'generic' || isLocalVerificationKind(kind)) &&
    (status === 'passed' || status === 'failed' || status === 'unverified')
  ) {
    return {
      kind,
      status,
      ...(reason === 'shell_pipeline' ||
      reason === 'compound_shell' ||
      reason === 'workspace_unavailable' ||
      reason === 'interrupted' ||
      reason === 'process_did_not_exit' ||
      reason === 'test_execution_disabled' ||
      reason === 'no_tests_executed'
        ? { reason }
        : {}),
    };
  }
}

export function hasNonzeroShellExitCode(metadata: Record<string, unknown> | undefined): boolean {
  const exitCode = metadata?.exitCode;
  return typeof exitCode === 'number' && Number.isSafeInteger(exitCode) && exitCode > 0;
}

export const SHELL_CONTROL_OPERATOR = /[;&|\x60\n\r]|\$\(/u;

const directChecks: Record<LocalVerificationKind, RegExp> = {
  test: /^(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test|(?:npx\s+)?(?:jest|vitest)|(?:python3?\s+-m\s+)?pytest|(?:go|cargo|make)\s+test)(?=\s|$)/u,
  build: /^(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?build|(?:go|cargo)\s+build)(?=\s|$)/u,
  lint: /^(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?lint|(?:npx\s+)?eslint|stylelint)(?=\s|$)/u,
  typecheck:
    /^(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?type-?check|(?:npx\s+)?tsc|mypy|pyright)(?=\s|$)/u,
  diff: /^git\s+diff\s+(?:(?:--cached|--staged)\s+)?--check(?=\s|$)/u,
};

// These calls can return zero without running a check.
const nonCheckingOption =
  /^(?:-h|--help|--version|--listTests|--listFilesOnly|--showConfig|--collect-only|--dry-run|--no-run|--passWithNoTests|--pass-with-no-tests|--if-present|-list)(?==|$)/u;
const cargoTestInvocation = /^\s*cargo\s+test(?=\s|$)/u;
const pytestInvocation = /^(?:(?:python3?\s+-m\s+)?pytest)(?=\s|$)/u;
const pytestListingOption =
  /^(?:-[qvsxlf]*[Vh][qvsxlf]*|--co|--collectonly|--cache-show|--fixtures|--fixtures-per-test|--markers|--setup-plan|--setup-only)(?==|$)/u;
const nonCheckingInvocation = /^(?:npx\s+)?(?:vitest\s+list|tsc\s+(?:-v|--init))(?=\s|$)/u;
const fileAssertion = /^test\s+-(?:e|f|d|s)\s+(?:"[^"]+"|'[^']+'|[^\s'"<>]+)$/u;
const customCheck =
  /^(?:(?:python3?|node)\s+(?:"[^"]+\.(?:py|[cm]?js)"|'[^']+\.(?:py|[cm]?js)'|[^\s'"<>]+\.(?:py|[cm]?js))|\.\/[^\s'"<>]+|(?:npm|pnpm|yarn|bun)\s+run\s+[\w:.-]+)(?=\s|$)/u;

function isCargoTestProbe(words: readonly string[]): boolean {
  if (words[0] !== 'cargo' || words[1] !== 'test') return false;
  const delimiter = words.indexOf('--', 2);
  if (delimiter === -1) return false;

  const flags = new Set<string>();
  for (let index = delimiter + 1; index < words.length && words[index] !== '--'; index += 1) {
    // These libtest options accept arbitrary strings, including a flag-shaped value.
    const argument = words[index];
    if (argument === '--skip' || argument === '--logfile') index += 1;
    else flags.add(argument);
  }
  return flags.has('--list') || (flags.has('--bench') && !flags.has('--test'));
}

function isCheckingArguments(command: string, words: string[]): boolean {
  return (
    !words.some(word => nonCheckingOption.test(word)) &&
    !isCargoTestProbe(words) &&
    !(pytestInvocation.test(command) && words.some(word => pytestListingOption.test(word))) &&
    !nonCheckingInvocation.test(words.join(' '))
  );
}

function directLiteralArguments(command: string): string[] | undefined {
  let compound = false;
  const scan = scanShellCommand(command, () => {
    compound = true;
  });
  if (compound || !scan.supported || scan.segments.length !== 1) return;
  return literalShellWords(scan.segments[0]);
}

function isCheckingInvocation(command: string): boolean {
  const words = directLiteralArguments(command);
  return Boolean(words?.length && isCheckingArguments(command, words));
}

/** Explain a successful Cargo probe without supplying verification evidence. */
export function describeCargoTestProbe(command: string): VerificationToolFeedback | undefined {
  if (!cargoTestInvocation.test(command)) return;
  const words = directLiteralArguments(command);
  if (!words || words.some(word => nonCheckingOption.test(word)) || !isCargoTestProbe(words))
    return;
  return {
    kind: 'test',
    status: 'unverified',
    reason: 'test_execution_disabled',
    message:
      'With libtest, this Cargo invocation runs zero unit tests. Its exit code describes the listing or benchmark operation.',
  };
}

const emptyLibtestReport =
  /^test result: ok\. 0 passed; 0 failed; 0 ignored; 0 measured; \d+ filtered out(?:; finished in \d+\.\d+s)?$/u;

export function isDirectCargoTest(command: string): boolean {
  return cargoTestInvocation.test(command) && classifyDirectVerificationCommand(command) === 'test';
}

/** Match complete stdout consisting of zero-test libtest reports from a direct check. */
export function describeEmptyCargoTest(output: string): VerificationToolFeedback | undefined {
  const lines = stripVTControlCharacters(output)
    .split(/\r?\n/u)
    .filter(line => line.trim());
  if (
    lines.length === 0 ||
    lines.length % 2 !== 0 ||
    !lines.every((line, index) =>
      index % 2 === 0 ? line === 'running 0 tests' : emptyLibtestReport.test(line)
    )
  )
    return;
  return {
    kind: 'test',
    status: 'unverified',
    reason: 'no_tests_executed',
    message: 'Cargo exited successfully. The test runner reports that zero tests were executed.',
  };
}

export function isEmptyCargoTestFeedback(value: unknown): boolean {
  const status = verificationToolStatus(value);
  return (
    status?.kind === 'test' &&
    status.status === 'unverified' &&
    status.reason === 'no_tests_executed'
  );
}

/** Identify a runner for diagnostics when shell composition prevents a receipt. */
export function identifyVerificationRunner(command: string): LocalVerificationKind | undefined {
  const normalized = command.trim();
  const words = literalShellWords(normalized);
  if (words && !isCheckingArguments(normalized, words)) return;
  return LOCAL_VERIFICATION_KINDS.find(kind => directChecks[kind].test(normalized));
}

export function classifyDirectVerificationCommand(
  command: string
): VerificationCommandKind | undefined {
  const normalized = command.trim();
  if (!isCheckingInvocation(normalized)) return undefined;
  return (
    LOCAL_VERIFICATION_KINDS.find(kind => directChecks[kind].test(normalized)) ??
    (fileAssertion.test(normalized) ? 'generic' : undefined)
  );
}

/** Support an explicitly requested script without treating arbitrary script runs as checks. */
export function classifyVerificationSelector(command: string): VerificationCommandKind | undefined {
  const normalized = command.trim();
  return (
    classifyDirectVerificationCommand(normalized) ??
    (isCheckingInvocation(normalized) && !/[<>]/u.test(normalized) && customCheck.test(normalized)
      ? 'generic'
      : undefined)
  );
}
