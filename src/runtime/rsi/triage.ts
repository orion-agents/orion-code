import { resolve } from 'path';
import { digestRuntimeValue } from '../protocol/canonical';
import type { RsiDiagnosticCode, RsiTurnEvidenceV1 } from './contracts';
import { RSI_DIAGNOSES } from './diagnosis';
import { resolveRsiBase, rsiGit } from './proposal';
import { scanRsiProject } from './trajectory';

export function summarizeRsiFindings(turns: readonly RsiTurnEvidenceV1[]) {
  const groups = new Map<RsiDiagnosticCode, RsiTurnEvidenceV1[]>();
  for (const turn of turns) {
    if (!turn.diagnosis) continue;
    const code = turn.diagnosis.code;
    const group = groups.get(code) ?? [];
    group.push(turn);
    groups.set(code, group);
  }
  return [...groups]
    .map(([code, group]) => ({
      code,
      ...RSI_DIAGNOSES[code],
      affectedTurns: group.length,
      affectedSessions: new Set(group.map(turn => turn.sessionId)).size,
      evidence: group
        .map(turn => ({
          sessionId: turn.sessionId,
          turnId: turn.turnId,
          turnCommitDigest: turn.turnCommitDigest,
          terminal: turn.terminal,
          at: turn.diagnosis!.at,
        }))
        .sort((left, right) => right.at - left.at || left.turnId.localeCompare(right.turnId)),
    }))
    .sort(
      (left, right) =>
        right.affectedSessions - left.affectedSessions ||
        right.affectedTurns - left.affectedTurns ||
        right.evidence[0].at - left.evidence[0].at ||
        left.code.localeCompare(right.code)
    );
}

export function triageRsiProject(project: string | undefined, limit: number) {
  const cwd = resolve(project ?? process.cwd());
  const baseCommit = rsiGit(cwd, ['rev-parse', 'HEAD']).trim();
  const repository = resolveRsiBase({
    repository: project ? cwd : rsiGit(cwd, ['rev-parse', '--show-toplevel']).trim(),
    baseCommit,
  });
  const { evidence, ...inspection } = scanRsiProject(repository, limit);
  const body = {
    version: 1,
    repository,
    baseCommit,
    ...inspection,
    findings: summarizeRsiFindings(evidence),
  };
  return { ...body, digest: digestRuntimeValue(body) };
}
