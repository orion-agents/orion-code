import { isAbsolute, relative, resolve, sep } from 'path';
import {
  classifyDirectVerificationCommand,
  classifyVerificationSelector,
  isLocalVerificationKind,
  SHELL_CONTROL_OPERATOR,
  type VerificationCommandKind,
} from '../framework/verification-command';
import type { ContextLedgerEntry, TaskCriterion, VerificationKind } from './types';

const KIND_ORDER: VerificationKind[] = [
  'test',
  'build',
  'lint',
  'typecheck',
  'diff',
  'git',
  'ci',
  'release',
  'file',
  'generic',
];

/** An explicit file deliverable can be checked against its durable tool readback. */
export function requestedFileArtifact(
  statement: string
): { path: string; contains?: string } | undefined {
  const objective = statement.replace(/^(?:Address the objective:|Objective:|目标[:：])\s*/iu, '');
  const match =
    /^(?:(?:please\s+)?(?:create|write)\s+(?:(?:a|the)\s+file\s+)?|(?:请\s*)?(?:创建|新建|写入)\s*)(?:`([^`]+)`|"([^"]+)"|'([^']+)'|([^\s，。]+\.[\p{L}\p{N}]+))(?:\s+(?:containing|with content)\s+|\s*[,，]?\s*(?:包含|内容为)\s*)?(.*)$/iu.exec(
      objective
    );
  if (!match) return undefined;
  const path = match[1] ?? match[2] ?? match[3] ?? match[4];
  const tail = match[5].trim();
  if (!path || !path.includes('.')) return undefined;
  if (!tail || tail === '.' || tail === '。') return { path };
  if (!/\b(?:containing|with content)\s|(?:包含|内容为)/iu.test(objective)) return undefined;
  const quoted = /^(?:`([^`]+)`|"([^"]+)"|'([^']+)'|“([^”]+)”)/u.exec(tail);
  const contains = quoted
    ? (quoted[1] ?? quoted[2] ?? quoted[3] ?? quoted[4])
    : tail.replace(/[.。]$/u, '');
  return contains ? { path, contains } : undefined;
}

export function workspaceArtifactPath(root: string, path: string): string | undefined {
  const candidate = relative(root, resolve(root, path));
  return candidate &&
    candidate !== '..' &&
    !candidate.startsWith(`..${sep}`) &&
    !isAbsolute(candidate)
    ? candidate
    : undefined;
}

export function latestArtifactWrite(
  ledger: readonly ContextLedgerEntry[],
  contractId: string,
  cwd: string,
  path: string
): ContextLedgerEntry | undefined {
  const target = workspaceArtifactPath(cwd, path);
  if (!target) return;
  for (let index = ledger.length - 1; index >= 0; index--) {
    const entry = ledger[index];
    const metadata = entry.metadata;
    if (
      (metadata?.toolName === 'write_file' || metadata?.toolName === 'edit_file') &&
      metadata.taskContractId === contractId &&
      typeof metadata.toolReceiptDigest === 'string' &&
      metadata.success === true &&
      isTrustedEvidence(entry) &&
      metadata.changedFile === target
    )
      return entry;
  }
  return undefined;
}

function uniqueKinds(kinds: VerificationKind[]): VerificationKind[] {
  const found = new Set(kinds);
  return KIND_ORDER.filter(kind => found.has(kind));
}

export function classifyVerificationCommand(command: string | undefined): VerificationKind {
  const normalized = command?.trim();
  if (!normalized) return 'generic';
  const local = classifyDirectVerificationCommand(normalized);
  if (local) return local;
  if (SHELL_CONTROL_OPERATOR.test(normalized)) return 'generic';
  if (/^(?:npm\s+publish|gh\s+release|git\s+tag)(?=\s|$)/u.test(normalized)) {
    return 'release';
  }
  if (/^(?:gh\s+(?:run|workflow|pr)|circleci|buildkite|jenkins)(?=\s|$)/u.test(normalized)) {
    return 'ci';
  }
  if (/^git\s+(?:status|commit|push|fetch|pull|merge|rebase|rev-parse)(?=\s|$)/u.test(normalized)) {
    return 'git';
  }
  return 'generic';
}

export function isVerificationReplacement(statement: string): boolean {
  const prose = statement.replace(/\x60[^\x60]+\x60/gu, ' ').trim();
  return (
    /^(?:please\s+)?(?:replace|change|switch)\s+(?:(?:the|previous|old|current|required|generic|unbound|unspecified|workflow)\s+)*(?:verification|check)\s+(?:with|to)\b/iu.test(
      prose
    ) ||
    /^(?:请\s*)?(?:(?:把|将)\s*)?(?:原来的?|之前的?|前面的?|当前的?|通用的?|未指定的?|工作流的?)*(?:验证|检查)\s*(?:改为|改成|换成|换为|替换为|指定为|绑定到)/u.test(
      prose
    )
  );
}

/** Recognize a standalone short test request, including after a status question. */
export function requestsBriefTest(statement: string): boolean {
  return /(?:^|[?？。!！;；,，、\r\n])\s*(?:请\s*|帮我\s*)?(?:test|测试)\s*一下\s*[。.!！]?\s*$/iu.test(
    statement.replace(/\x60[^\x60\r\n]+\x60|“[^”\r\n]+”|"[^"\r\n]+"/gu, ' ')
  );
}

export function requiredVerificationKinds(statement: string): VerificationKind[] {
  const normalized = statement.toLowerCase();
  const englishAction =
    /^(?:please\s+)?(?:run|execute|verify|validate|check|ensure)\b/u.test(normalized) ||
    /\b(?:must|should|need(?:s)?\s+to|required\s+to|require[sd]?|ensure|please|run|execute)\b.{0,120}\b(?:tests?|jest|vitest|tsc|lint|build|verify|verification|validate|check|ci|publish|release|git)\b/u.test(
      normalized
    ) ||
    /\b(?:tests?|jest|vitest|tsc|lint|build|verification|ci|release)\b.{0,120}\b(?:must|should|required|pass(?:ed|ing)?|succeed(?:ed|ing)?|green|complete[sd]?)\b/u.test(
      normalized
    ) ||
    /\b(?:npm|pnpm|yarn)\s+(?:run\s+)?(?:test|build|lint|typecheck)\b/u.test(normalized) ||
    /\bgit\s+(?:diff\s+--check|commit|push|merge|rebase)\b/u.test(normalized);
  // Runnable examples (可运行/可执行示例) describe the deliverable. They
  // do not add an obligation to pass a separate verification command.
  const chineseAction =
    /^(?:请\s*)?(?:验证|检查)\s*(?![一下呢吗么？?\s])[\p{L}\p{N}]/u.test(statement) ||
    /(?:必须|需要|要求|确保|请|(?<!可)(?:运行|执行)|通过|完成|成功).{0,60}(?:测试|验证|构建|编译|检查|发布|提交|推送|流水线)/u.test(
      statement
    ) ||
    /(?:测试|验证|构建|编译|检查|发布|提交|推送|流水线).{0,60}(?:必须|需要|要求|确保|通过|成功|(?<!可)(?:运行|执行)|完成)/u.test(
      statement
    );
  const briefTest = requestsBriefTest(statement);
  if (!englishAction && !chineseAction && !briefTest && !isVerificationReplacement(statement))
    return [];

  const checks = requestedLocalChecks(statement);
  const prose = normalized.replace(/\x60[^\x60]+\x60/gu, '');
  const kinds: VerificationKind[] = checks.map(check => check.kind);
  if (
    briefTest ||
    /\b(?:tests?|jest|vitest|pytest)\b/u.test(prose) ||
    /(?:测试|用例).{0,20}(?:通过|运行|执行|成功)/u.test(statement) ||
    /(?:运行|执行|通过).{0,20}(?:测试|用例)/u.test(statement)
  ) {
    kinds.push('test');
  }
  if (
    /\b(?:npm\s+run\s+build|build\s+(?:must\s+)?(?:pass|succeed|green)|successful\s+build)\b/u.test(
      normalized
    ) ||
    /(?:构建|编译).{0,20}(?:通过|运行|执行|成功)/u.test(statement)
  ) {
    kinds.push('build');
  }
  if (
    /\b(?:eslint|stylelint|lint(?:ing)?)(?:\s+(?:must\s+)?(?:pass|succeed|green))?\b/u.test(
      normalized
    ) ||
    /(?:lint|代码检查).{0,20}(?:通过|运行|执行|成功)/iu.test(statement)
  ) {
    kinds.push('lint');
  }
  if (
    /\b(?:tsc|typecheck|type-check|mypy|pyright)\b/u.test(normalized) ||
    /(?:类型检查).{0,20}(?:通过|运行|执行|成功)/u.test(statement)
  ) {
    kinds.push('typecheck');
  }
  if (
    /\b(?:git\s+diff\s+--check|diff\s+check)\b/u.test(normalized) ||
    /(?:diff|差异检查).{0,20}(?:通过|运行|执行|成功)/iu.test(statement)
  ) {
    kinds.push('diff');
  }
  if (
    /\b(?:github\s+actions?|ci)(?:\s+(?:must\s+)?(?:pass|succeed|green))?\b/u.test(normalized) ||
    /(?:CI|流水线).{0,20}(?:通过|成功|绿色)/u.test(statement)
  ) {
    kinds.push('ci');
  }
  if (
    /\b(?:npm\s+publish|publish(?:ed|ing)?|release(?:d|ing)?|tagged)\b/u.test(normalized) ||
    /(?:发布|打标签|tag).{0,20}(?:完成|成功|验证)/iu.test(statement)
  ) {
    kinds.push('release');
  }
  if (
    /\bgit\s+(?:commit|push|merge|rebase)\b/u.test(normalized) ||
    /(?:提交|推送).{0,20}(?:完成|成功)/u.test(statement)
  ) {
    kinds.push('git');
  }
  if (kinds.length === 0 && /\b(?:verify|validate|check)\b/u.test(normalized)) {
    kinds.push('generic');
  }
  if (kinds.length === 0 && /(?:验证|检查)/u.test(statement)) {
    kinds.push('generic');
  }
  return uniqueKinds(kinds);
}

export interface RequestedCheck {
  readonly kind: VerificationCommandKind;
  readonly command: string;
  readonly cwd?: string;
}

/** Quoted commands preserve user-specified test selectors and workspace scope. */
export function requestedLocalChecks(statement: string): RequestedCheck[] {
  return locateRequestedChecks(statement).map(({ kind, command, cwd }) => ({ kind, command, cwd }));
}

interface LocatedCheck extends RequestedCheck {
  readonly start: number;
  readonly end: number;
  readonly cwdStart?: number;
  readonly cwdEnd?: number;
}

export function locateRequestedChecks(statement: string): LocatedCheck[] {
  const checks: LocatedCheck[] = [];
  for (const match of statement.matchAll(/\x60([^\x60\r\n]+)\x60/gu)) {
    const [span, literal] = match;
    const command = literal.trim();
    const kind = classifyVerificationSelector(command);
    if (!kind) continue;
    const index = match.index ?? 0;
    const before = statement.slice(0, index);
    const after = statement.slice(index + span.length);
    const trailing = after.match(/^\s*(?:(?:in|inside|under)\s+|在\s*)\x60([^\x60\r\n]+)\x60/iu);
    const leading = before.match(
      /(?:\b(?:in|inside|under)\s+|在\s*)\x60([^\x60\r\n]+)\x60\s*(?:中|内|下)?\s*[,，]?\s*(?:run|execute|运行|执行)\s*$/iu
    );
    const cwdMatch = trailing ?? leading;
    const cwd = cwdMatch?.[1].trim();
    const cwdStart = cwdMatch
      ? (trailing ? index + span.length : (leading?.index ?? 0)) + cwdMatch[0].indexOf('`') + 1
      : undefined;
    checks.push({
      kind,
      command,
      cwd,
      start: index,
      end: index + span.length,
      ...(cwdStart === undefined
        ? {}
        : { cwdStart, cwdEnd: cwdStart + (cwdMatch?.[1].length ?? 0) }),
    });
  }
  return checks;
}

export function equalRequestedChecks(
  left: RequestedCheck,
  right: RequestedCheck,
  workspace: string
): boolean {
  return (
    left.kind === right.kind &&
    left.command === right.command &&
    resolve(workspace, left.cwd ?? '.') === resolve(workspace, right.cwd ?? '.')
  );
}

/** Rewrite only the selected command and its own directory literal. */
export function replaceRequestedCheck(
  statement: string,
  previous: RequestedCheck,
  next: RequestedCheck,
  workspace: string
): string {
  const edits: Array<{ start: number; end: number; text: string }> = [];
  for (const check of locateRequestedChecks(statement)) {
    if (!equalRequestedChecks(check, previous, workspace)) continue;
    const needsDirectory = next.cwd && !check.cwd && resolve(workspace, next.cwd) !== workspace;
    edits.push({
      start: check.start,
      end: check.end,
      text: '\x60' + next.command + '\x60' + (needsDirectory ? ' in \x60' + next.cwd + '\x60' : ''),
    });
    if (check.cwdStart !== undefined && check.cwdEnd !== undefined && next.cwd !== check.cwd) {
      edits.push({ start: check.cwdStart, end: check.cwdEnd, text: next.cwd ?? '.' });
    }
  }
  for (const { start, end, text } of edits.sort((left, right) => right.start - left.start)) {
    statement = statement.slice(0, start) + text + statement.slice(end);
  }
  return statement;
}

export function matchesRequestedCheck(
  entry: ContextLedgerEntry,
  check: RequestedCheck,
  workspace: string
): boolean {
  const { command, cwd } = entry.metadata ?? {};
  return (
    typeof command === 'string' &&
    matchesRequestedCheckInvocation(
      command,
      typeof cwd === 'string' ? cwd : undefined,
      check,
      workspace
    )
  );
}

export function matchesRequestedCheckInvocation(
  command: string,
  cwd: string | undefined,
  check: RequestedCheck,
  workspace: string
): boolean {
  return (
    command.trim() === check.command &&
    (check.kind !== 'generic' || cwd !== undefined) &&
    resolve(workspace, cwd ?? '.') === resolve(workspace, check.cwd ?? '.')
  );
}

export function verificationKindForEntry(
  entry: ContextLedgerEntry,
  requireLocalReceipt = false
): VerificationKind {
  const stored = entry.metadata?.verificationKind;
  if (stored === 'generic') return stored;
  const command = entry.metadata?.command;
  const kind =
    typeof command === 'string'
      ? classifyVerificationCommand(command)
      : typeof stored === 'string' && KIND_ORDER.includes(stored as VerificationKind)
        ? (stored as VerificationKind)
        : 'generic';
  return requireLocalReceipt &&
    isLocalVerificationKind(kind) &&
    typeof entry.metadata?.toolReceiptDigest !== 'string'
    ? 'generic'
    : kind;
}

export function isTrustedEvidence(entry: ContextLedgerEntry): boolean {
  return (
    entry.metadata?.resultTrust === 'structured' && typeof entry.metadata?.success === 'boolean'
  );
}

export function isFreshVerification(
  entry: ContextLedgerEntry,
  workspaceRevision?: number
): boolean {
  return (
    workspaceRevision === undefined ||
    (entry.type !== 'verification' && entry.type !== 'test_result') ||
    entry.metadata?.workspaceRevision === workspaceRevision
  );
}

export function criterionHasAuthorizedWaiver(criterion: TaskCriterion): boolean {
  return !!(
    criterion.status === 'waived' &&
    criterion.waiver?.authorizedBy === 'user' &&
    criterion.waiver.reason.trim() &&
    Number.isFinite(criterion.waiver.at)
  );
}
