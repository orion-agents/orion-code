export const LOCAL_VERIFICATION_KINDS = ['test', 'build', 'lint', 'typecheck', 'diff'] as const;

export type LocalVerificationKind = (typeof LOCAL_VERIFICATION_KINDS)[number];
export type VerificationCommandKind = LocalVerificationKind | 'generic';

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
  /(?:^|[\s'"])(?:-h|--help|--version|--listTests|--listFilesOnly|--showConfig|--collect-only|--dry-run|--no-run|--passWithNoTests|--pass-with-no-tests|--if-present|-list)(?=[\s'"=]|$)/u;
const nonCheckingInvocation = /^(?:npx\s+)?(?:vitest\s+list|tsc\s+(?:-v|--init))(?=\s|$)/u;
const fileAssertion = /^test\s+-(?:e|f|d|s)\s+(?:"[^"]+"|'[^']+'|[^\s'"<>]+)$/u;

export function classifyDirectVerificationCommand(
  command: string
): VerificationCommandKind | undefined {
  const normalized = command.trim();
  if (
    SHELL_CONTROL_OPERATOR.test(normalized) ||
    nonCheckingOption.test(normalized) ||
    nonCheckingInvocation.test(normalized)
  ) {
    return undefined;
  }
  return (
    LOCAL_VERIFICATION_KINDS.find(kind => directChecks[kind].test(normalized)) ??
    (fileAssertion.test(normalized) ? 'generic' : undefined)
  );
}
