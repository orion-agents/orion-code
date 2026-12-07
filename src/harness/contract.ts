import { createHash, randomUUID } from 'crypto';
import { isReadOnlyQuestion } from './clarification';
import { bindUnspecifiedVerification } from './goal-verification';
import type { IntentUpdate, TaskContract, TaskCriterion, TaskCriterionStatus } from './types';
import {
  requestedFileArtifact,
  requestedLocalChecks,
  requestsBriefTest,
  requiredVerificationKinds,
} from './verification';

function normalizeLine(text: string): string {
  return text
    .trim()
    .replace(/\x60[^\x60\r\n]+\x60|\s+/gu, value => (value.startsWith('\x60') ? value : ' '));
}

function cleanLine(line: string): string {
  return line.replace(/^[-*+\d.)\s]+/, '').trim();
}

function splitMeaningfulLines(input: string): string[] {
  return input
    .split(/\r?\n/)
    .map(cleanLine)
    .filter(line => line && !isSectionHeading(line));
}

function isSectionHeading(line: string): boolean {
  const normalized = line.replace(/^#{1,6}\s*/, '').trim();
  return normalized.length <= 32 && /^[^。.!?？；;，,、/:：]+[:：]$/.test(normalized);
}

function unique(items: string[]): string[] {
  return [...new Set(items.map(item => normalizeLine(item)).filter(Boolean))];
}

const BRIEF_TEST_CRITERION = 'Run a test for the requested behavior.';

function toCriterion(statement: string): string {
  return requestsBriefTest(statement) && requestedLocalChecks(statement).length === 0
    ? BRIEF_TEST_CRITERION
    : statement;
}

function hasEvidenceBinding(statement: string): boolean {
  if (requestedFileArtifact(statement)) return true;
  const kinds = requiredVerificationKinds(statement);
  // A general inspection is work for the model. A generic verification criterion
  // needs an actual verification request or a user-specified checker.
  if (
    kinds.length === 1 &&
    kinds[0] === 'generic' &&
    /^(?:please\s+|请\s*)?(?:check\b|检查)/iu.test(statement)
  ) {
    return requestedLocalChecks(statement).length > 0;
  }
  return kinds.length > 0;
}

function stableCriterionId(statement: string): string {
  const normalized = normalizeLine(statement)
    .split(/(\x60[^\x60\r\n]+\x60)/u)
    .map((part, index) => (index % 2 === 0 ? part.toLowerCase() : part))
    .join('');
  const digest = createHash('sha256').update(normalized).digest('hex');
  return `criterion:harness:${digest.slice(0, 16)}`;
}

function normalizeCriterionStatus(criterion: TaskCriterion): TaskCriterionStatus {
  if (
    criterion.status === 'waived' &&
    criterion.waiver?.authorizedBy === 'user' &&
    criterion.waiver.reason?.trim() &&
    Number.isFinite(criterion.waiver.at)
  ) {
    return 'waived';
  }
  return criterion.status === 'passed' || criterion.status === 'failed'
    ? criterion.status
    : 'pending';
}

function normalizeCriteria(
  statements: string[],
  existing: TaskContract['criteria']
): TaskCriterion[] {
  const byStatement = new Map<string, TaskCriterion>();
  for (const criterion of existing ?? []) {
    if (!criterion || typeof criterion.statement !== 'string') continue;
    const statement = normalizeLine(criterion.statement);
    if (!statement || byStatement.has(statement)) continue;
    byStatement.set(statement, {
      id:
        typeof criterion.id === 'string' && criterion.id.trim()
          ? criterion.id.trim()
          : stableCriterionId(statement),
      statement,
      evidenceRefs: unique(
        Array.isArray(criterion.evidenceRefs)
          ? criterion.evidenceRefs.filter(ref => typeof ref === 'string')
          : []
      ),
      source:
        criterion.source?.kind === 'user' ||
        criterion.source?.kind === 'derived' ||
        criterion.source?.kind === 'system'
          ? {
              kind: criterion.source.kind,
              ref:
                typeof criterion.source.ref === 'string' && criterion.source.ref.trim()
                  ? criterion.source.ref.trim()
                  : undefined,
            }
          : { kind: 'user' },
      scope:
        criterion.scope === 'project' || criterion.scope === 'release' ? criterion.scope : 'task',
      dependencies: unique(
        Array.isArray(criterion.dependencies)
          ? criterion.dependencies.filter(item => typeof item === 'string')
          : []
      ),
      status: normalizeCriterionStatus(criterion),
      waiver:
        criterion.waiver?.authorizedBy === 'user' &&
        criterion.waiver.reason?.trim() &&
        Number.isFinite(criterion.waiver.at)
          ? {
              authorizedBy: 'user',
              reason: normalizeLine(criterion.waiver.reason),
              at: criterion.waiver.at,
              sourceRef:
                typeof criterion.waiver.sourceRef === 'string' && criterion.waiver.sourceRef.trim()
                  ? criterion.waiver.sourceRef.trim()
                  : undefined,
            }
          : undefined,
    });
  }
  return statements.map(
    statement =>
      byStatement.get(statement) ?? {
        id: stableCriterionId(statement),
        statement,
        evidenceRefs: [],
        source: { kind: 'user' },
        scope: 'task',
        dependencies: [],
        status: 'pending',
      }
  );
}

export function extractExplicitObjective(input: string): string | undefined {
  const lines = input.split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const line = cleanLine(lines[index]).replace(/^#{1,6}\s*/, '');
    const match = line.match(/^(?:目标|objective)\s*[:：]\s*(.*)$/i);
    if (!match) continue;
    if (match[1].trim()) return normalizeLine(match[1]);
    const objectiveLines: string[] = [];
    for (let next = index + 1; next < lines.length; next++) {
      const candidate = cleanLine(lines[next]);
      if (!candidate) continue;
      if (isSectionHeading(candidate)) break;
      if (
        objectiveLines.length > 0 &&
        /(必须|禁止|不得|要求|must|should|required|do not|never)/i.test(candidate)
      ) {
        break;
      }
      objectiveLines.push(candidate);
      if (objectiveLines.length >= 4) break;
    }
    if (objectiveLines.length > 0) return normalizeLine(objectiveLines.join(' '));
  }
  return undefined;
}

export function normalizeTaskContract(contract: TaskContract): TaskContract {
  const explicitlyTracked = new Set(
    (contract.criteria ?? [])
      .filter(
        criterion =>
          typeof criterion?.statement === 'string' &&
          (criterion.id !== stableCriterionId(criterion.statement) ||
            criterion.scope !== 'task' ||
            criterion.source?.kind !== 'user' ||
            criterion.source.ref ||
            criterion.waiver ||
            criterion.evidenceRefs?.length ||
            criterion.status !== 'pending')
      )
      .map(criterion => normalizeLine(criterion.statement))
  );
  const keepRequirement = (item: string): boolean =>
    !isSectionHeading(item) && (explicitlyTracked.has(item) || !isReadOnlyQuestion(item));
  const requirements = unique(
    unique(contract.requirements ?? [])
      .filter(keepRequirement)
      .map(item => (explicitlyTracked.has(item) ? item : toCriterion(item)))
  );
  const typedCriterionStatements = (contract.criteria ?? [])
    .map(criterion => criterion?.statement)
    .filter((statement): statement is string => typeof statement === 'string');

  // `successCriteria` remains the compatibility projection and therefore the
  // authoritative statement list when present. Merging stale typed entries
  // back in can resurrect criteria that an older persisted state explicitly
  // removed. Typed-only callers are still supported when the legacy projection
  // is empty or absent; normalizeCriteria preserves ids/status/evidence for
  // statements that remain authoritative.
  const legacySuccessCriteria = contract.successCriteria ?? [];
  const inputSuccessCriteria =
    legacySuccessCriteria.length > 0 ? legacySuccessCriteria : typedCriterionStatements;
  const successCriteria = unique(
    unique(inputSuccessCriteria)
      .filter(
        item => explicitlyTracked.has(item) || (keepRequirement(item) && hasEvidenceBinding(item))
      )
      .map(item => (explicitlyTracked.has(item) ? item : toCriterion(item)))
  );

  return {
    ...contract,
    version: 3,
    requirements,
    successCriteria,
    criteria: normalizeCriteria(successCriteria, contract.criteria),
    taskEpoch: Math.max(1, Math.floor(contract.taskEpoch ?? 1)),
    nonGoals: unique(contract.nonGoals ?? []),
    openQuestions: unique(contract.openQuestions ?? []),
  };
}

export function createTaskContract(input: string, cwd: string): TaskContract {
  const now = Date.now();
  const lines = splitMeaningfulLines(input);
  const workLines = isReadOnlyQuestion(input)
    ? []
    : lines.filter(line => !isReadOnlyQuestion(line));
  const objective =
    extractExplicitObjective(input) ??
    normalizeLine(workLines[0] || lines[0] || input || 'Continue the current task');

  const requirementHints =
    /(must|should|required|require|need|ensure|verify|test|build|run|希望|需要|必须|要求|确保|验证|测试|完成)/i;
  const prohibitionHints = /(do not|don't|never|avoid|without|禁止|不要|不能|不准|避免)/i;
  const requirements = unique(workLines.filter(line => requirementHints.test(line)));
  const prohibitions = unique(workLines.filter(line => prohibitionHints.test(line)));
  const successCriteria = unique(workLines.filter(hasEvidenceBinding).map(toCriterion));

  return normalizeTaskContract({
    version: 3,
    id: randomUUID(),
    objective,
    userIntent: input.trim(),
    requirements,
    successCriteria,
    constraints: [],
    prohibitions,
    nonGoals: [],
    openQuestions: [],
    taskEpoch: 1,
    allowedScope: { cwd },
    createdAt: now,
    updatedAt: now,
  });
}

export function updateTaskContract(
  previous: TaskContract | undefined,
  input: string,
  cwd: string,
  intent?: IntentUpdate
): TaskContract {
  if (!previous) {
    return createTaskContract(input, cwd);
  }

  const original = normalizeTaskContract(previous);
  if (intent?.kind === 'clarification' || (!intent && isReadOnlyQuestion(input))) return original;
  const next = createTaskContract(input, cwd);
  if (intent?.kind === 'new_task') {
    return { ...next, taskEpoch: intent.taskEpoch };
  }

  const normalizedPrevious = bindUnspecifiedVerification(original, input) ?? original;

  return normalizeTaskContract({
    ...normalizedPrevious,
    objective: normalizedPrevious.objective,
    userIntent: input.trim(),
    requirements: unique([...normalizedPrevious.requirements, ...next.requirements]),
    successCriteria: unique([...normalizedPrevious.successCriteria, ...next.successCriteria]),
    constraints: unique([
      ...normalizedPrevious.constraints,
      ...next.constraints,
      ...(intent?.constraints ?? []),
    ]),
    prohibitions: unique([
      ...normalizedPrevious.prohibitions,
      ...next.prohibitions,
      ...(intent?.nonGoals ?? []),
    ]),
    nonGoals: unique([...(normalizedPrevious.nonGoals ?? []), ...(intent?.nonGoals ?? [])]),
    openQuestions: unique([
      ...(normalizedPrevious.openQuestions ?? []),
      ...(intent?.openQuestions ?? []),
    ]),
    taskEpoch: intent?.taskEpoch ?? normalizedPrevious.taskEpoch ?? 1,
    allowedScope: { ...normalizedPrevious.allowedScope, cwd },
    updatedAt: Date.now(),
  });
}
