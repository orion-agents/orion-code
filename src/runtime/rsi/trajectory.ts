import { lstatSync } from 'fs';
import { isAbsolute, join } from 'path';
import {
  formatReadFilePage,
  parseReadFilePage,
  type ReadFilePage,
} from '../../framework/read-file-page';
import { parseToolResultEnvelope } from '../../framework/tool-serializer';
import type { Message } from '../../services/llm';
import { getProjectThreadsV2Dir } from '../../product/paths';
import {
  loadThreadCutoverIndexV1,
  openSessionStorageV1,
  type ThreadCutoverIndexEntryV1,
} from '../legacy-thread-materializer';
import { deterministicRuntimeId } from '../agent-loop';
import { digestRuntimeValue } from '../protocol/canonical';
import { isRuntimeId } from '../protocol/runtime-protocol-v1';
import { parseToolInvocationIntentV1 } from '../thread-tool-journal';
import type { ToolInvocationReceiptV1 } from '../tool-gateway';
import { validateDurableToolInvocationReceiptV1 } from '../tool-receipt-validator';
import { parseTurnCommitV1 } from '../turn-commit';
import { diagnoseRsiTurn } from './diagnosis';
import {
  RSI_CATEGORIES,
  type RsiCategory,
  type RsiSelectedTurnV1,
  type RsiSelectionV1,
  type RsiTurnEvidenceV1,
} from './contracts';

const SHA256 = /^[a-f0-9]{64}$/u;
const COMMIT_ID = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u;
const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const TOOL_NAME = /^[A-Za-z0-9_.:-]{1,112}$/u;
const MAX_TURNS = 16;
const MAX_TURN_EVENTS = 4_096;
const MAX_THREAD_BYTES = 32 * 1024 * 1024;

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Expected an RSI selection object.');
  }
  return value as Record<string, unknown>;
}

function parseTurn(value: unknown): RsiSelectedTurnV1 {
  const turn = record(value);
  const { sessionId, turnId, category, result, skill } = turn;
  if (
    Object.keys(turn).some(
      key => !['sessionId', 'turnId', 'category', 'result', 'skill'].includes(key)
    ) ||
    !isRuntimeId(sessionId) ||
    !isRuntimeId(turnId) ||
    typeof category !== 'string' ||
    !RSI_CATEGORIES.includes(category as RsiCategory) ||
    (result !== 'corrected' && result !== 'failed' && result !== 'accepted') ||
    (skill !== undefined && (typeof skill !== 'string' || !SKILL_NAME.test(skill)))
  ) {
    throw new Error(
      'Invalid selected turn. Supply session and turn UUIDs, a category, and a feedback result.'
    );
  }
  return {
    sessionId,
    turnId,
    category: category as RsiCategory,
    result,
    ...(skill ? { skill } : {}),
  };
}

export function parseRsiSelection(value: unknown): RsiSelectionV1 {
  const selection = record(value);
  const { repository, baseCommit, version, turns } = selection;
  if (
    Object.keys(selection).some(
      key => !['version', 'repository', 'baseCommit', 'turns'].includes(key)
    ) ||
    version !== 1 ||
    typeof repository !== 'string' ||
    !isAbsolute(repository) ||
    repository.includes('\0') ||
    typeof baseCommit !== 'string' ||
    !COMMIT_ID.test(baseCommit) ||
    !Array.isArray(turns) ||
    turns.length === 0 ||
    turns.length > MAX_TURNS
  ) {
    throw new Error(
      'Invalid RSI selection. Supply a repository root, full Git commit, and 1 to 16 selected turns.'
    );
  }
  const selected = turns.map(parseTurn);
  if (new Set(selected.map(turn => turn.turnId)).size !== selected.length) {
    throw new Error('The same selected turn cannot count more than once.');
  }
  return { version, repository, baseCommit, turns: selected };
}

export interface RsiExpectedSkill {
  readonly name: string;
  readonly descriptor?: { readonly id: string; readonly digest: string };
}

interface RsiReadAssertion {
  readonly fixturePath: string;
  readonly content: string;
  readonly lines: readonly string[];
}

interface RsiReadAssertionIndex {
  readonly byPath: ReadonlyMap<string, RsiReadAssertion>;
  readonly byArgs: ReadonlyMap<string, RsiReadAssertion>;
}

function openRsiSource(repository: string, identity: ThreadCutoverIndexEntryV1) {
  if (!isRuntimeId(identity.sessionId) || !isRuntimeId(identity.threadId)) {
    throw new Error('Invalid RSI Session or Thread identity.');
  }
  const log = lstatSync(
    join(getProjectThreadsV2Dir(repository), `${identity.threadId}.events.v1.jsonl`)
  );
  if (!log.isFile() || log.size > MAX_THREAD_BYTES) {
    throw new Error('Selected Thread must have a regular log within the RSI size limit.');
  }
  const opened = openSessionStorageV1(repository, identity.sessionId);
  if (!('store' in opened) || opened.resolution.threadId !== identity.threadId) {
    throw new Error('Selected Session no longer resolves to the same durable Thread.');
  }
  return { store: opened.store, projection: opened.store.loadProjection() };
}

export function collectRsiEvidence(
  selection: RsiSelectionV1,
  expectedSkill?: RsiExpectedSkill,
  requiredReads?: Readonly<Record<string, string>>
): RsiTurnEvidenceV1[] {
  const index = loadThreadCutoverIndexV1(selection.repository);
  const sources = new Map<string, ReturnType<typeof openRsiSource>>();
  const assertions = requiredReads && indexReadAssertions(selection.repository, requiredReads);
  return selection.turns.map(selected => {
    const identity = index.sessions[selected.sessionId];
    if (!identity || identity.sessionId !== selected.sessionId) {
      throw new Error(`Session ${selected.sessionId} has no durable Thread in this repository.`);
    }
    let source = sources.get(selected.sessionId);
    if (!source) {
      source = openRsiSource(selection.repository, identity);
      sources.set(selected.sessionId, source);
    }
    return readRsiTurn(selected, source, expectedSkill, assertions);
  });
}

function indexReadAssertions(
  repository: string,
  requiredReads: Readonly<Record<string, string>>
): RsiReadAssertionIndex {
  const byPath = new Map<string, RsiReadAssertion>();
  const byArgs = new Map<string, RsiReadAssertion>();
  for (const [fixturePath, content] of Object.entries(requiredReads)) {
    const assertion = { fixturePath, content, lines: content.split('\n') };
    byPath.set(digestRuntimeValue(fixturePath), assertion);
    for (const path of [fixturePath, `./${fixturePath}`, join(repository, fixturePath)]) {
      byArgs.set(digestRuntimeValue({ path }), assertion);
    }
  }
  return { byPath, byArgs };
}

function readPageMatches(lines: readonly string[], page: ReadFilePage, output: string): boolean {
  return (
    !page.partialLine &&
    page.totalLines === lines.length &&
    formatReadFilePage(lines.slice(page.startLine - 1, page.endLine).join('\n'), page) === output
  );
}

function verifiedReadPage(
  serializedIntent: string | undefined,
  receipt: ToolInvocationReceiptV1,
  assertions: RsiReadAssertionIndex,
  history: readonly Message[]
): { assertion: RsiReadAssertion; page: ReadFilePage } | undefined {
  if (
    !serializedIntent ||
    receipt.toolName !== 'read_file' ||
    !receipt.success ||
    receipt.terminalPhase !== 'execute'
  ) {
    return undefined;
  }
  let intent: ReturnType<typeof parseToolInvocationIntentV1>;
  try {
    intent = parseToolInvocationIntentV1(serializedIntent);
  } catch {
    return undefined;
  }
  if (
    receipt.intentDigest !== intent.digest ||
    receipt.invocationId !== intent.invocationId ||
    receipt.parentInvocationId !== intent.parentInvocationId ||
    receipt.threadId !== intent.threadId ||
    receipt.turnId !== intent.turnId ||
    receipt.stepId !== intent.stepId ||
    receipt.toolName !== intent.toolName ||
    receipt.snapshotDigest !== intent.snapshotDigest
  ) {
    return undefined;
  }
  const pathDigest = receipt.result.metadata?.readFilePathDigest;
  const assertion =
    typeof pathDigest === 'string'
      ? assertions.byPath.get(pathDigest)
      : assertions.byArgs.get(intent.argsDigest);
  if (!assertion) return undefined;
  const visible = visibleReadResult(receipt, history);
  if (!visible) return undefined;

  // Older receipts can bind an unpaged read by its original argument digest.
  if (typeof pathDigest !== 'string') {
    if (receipt.result.output !== assertion.content || visible.output !== assertion.content) {
      return undefined;
    }
    const totalLines = assertion.lines.length;
    return { assertion, page: { startLine: 1, endLine: totalLines, totalLines } };
  }

  const durablePage = parseReadFilePage(receipt.result.metadata?.readFilePage);
  const page = parseReadFilePage(visible.metadata?.readFilePage);
  if (
    !durablePage ||
    !page ||
    page.startLine !== durablePage.startLine ||
    page.endLine > durablePage.endLine ||
    !readPageMatches(assertion.lines, durablePage, receipt.result.output) ||
    !readPageMatches(assertion.lines, page, visible.output)
  ) {
    return undefined;
  }
  return { assertion, page };
}

/** Read the unique model-visible result for the same verified invocation. */
export function visibleReadResult(
  receipt: Pick<ToolInvocationReceiptV1, 'threadId' | 'turnId' | 'stepId' | 'invocationId'>,
  history: readonly Message[]
) {
  const callIds = history.flatMap(message =>
    message.role === 'assistant'
      ? (message.tool_calls ?? [])
          .filter(
            (call, index) =>
              deterministicRuntimeId([
                receipt.threadId,
                receipt.turnId,
                receipt.stepId,
                call.id,
                String(index),
              ]) === receipt.invocationId
          )
          .map(call => call.id)
      : []
  );
  if (callIds.length !== 1) return undefined;
  const results = history.filter(
    message => message.role === 'tool' && message.tool_call_id === callIds[0]
  );
  if (results.length !== 1) return undefined;
  const visible = parseToolResultEnvelope(results[0].content);
  return visible.schemaVersion === 1 && visible.success ? visible : undefined;
}

function readRsiTurn(
  selected: RsiSelectedTurnV1,
  { store, projection }: ReturnType<typeof openRsiSource>,
  expectedSkill?: RsiExpectedSkill,
  readAssertions?: RsiReadAssertionIndex
): RsiTurnEvidenceV1 {
  const turn = projection.turns[selected.turnId];
  if (
    !turn?.commit ||
    !turn.terminalSeq ||
    (turn.status !== 'completed' && turn.status !== 'failed')
  ) {
    throw new Error(
      `Selected turn ${selected.turnId} needs a completed or failed durable turn commit.`
    );
  }
  const commit = parseTurnCommitV1(turn.commit.receipt);
  if (
    commit.threadId !== store.threadId ||
    commit.turnId !== selected.turnId ||
    commit.terminal !== turn.status ||
    commit.digest !== turn.commit.digest
  ) {
    throw new Error('Selected turn does not match its verified commit.');
  }
  const eventSpan = turn.terminalSeq - turn.startedSeq + 1;
  if (eventSpan <= 0 || eventSpan > MAX_TURN_EVENTS) {
    throw new Error('Selected turn exceeds the RSI evidence window.');
  }
  const { events } = store.replay(turn.startedSeq - 1, eventSpan);
  if (
    !events.some(
      event =>
        event.seq === turn.terminalSeq &&
        event.turnId === selected.turnId &&
        event.payload.type === `turn.${turn.status}`
    )
  ) {
    throw new Error('Selected turn terminal event is missing from the verified replay.');
  }

  const bySequence = new Map(events.map(event => [event.seq, event]));
  const skillDigests = new Set<string>();
  const promptDigests = new Set<string>();
  const capabilityDigests = new Set<string>();
  const coveredReads = new Map<RsiReadAssertion, Set<number>>();
  const readHistory = readAssertions ? (JSON.parse(commit.history) as Message[]) : undefined;
  let skillMismatch = false;
  const start = bySequence.get(turn.startedSeq);
  const explicitSkill =
    start?.payload.type === 'turn.started'
      ? /^\$([a-z0-9-]+)(?:\s|$)/iu.exec(start.payload.data.input.trim())?.[1]?.toLowerCase()
      : undefined;
  const toolReceipts: RsiTurnEvidenceV1['toolReceipts'][number][] = [];
  const failurePhases = new Set<string>();
  for (const event of events) {
    if (event.turnId !== selected.turnId) continue;
    if (event.payload.type === 'capability.receipt') {
      const capability = record(JSON.parse(event.payload.data.receipt));
      const { digest, loadedSkillDigests, ...rest } = capability;
      if (
        digest !== event.payload.data.digest ||
        typeof digest !== 'string' ||
        !commit.capabilityReceiptDigests.includes(digest) ||
        digestRuntimeValue({ ...rest, loadedSkillDigests }) !== digest ||
        !loadedSkillDigests ||
        typeof loadedSkillDigests !== 'object' ||
        Array.isArray(loadedSkillDigests) ||
        !Object.values(loadedSkillDigests).every(
          value => typeof value === 'string' && SHA256.test(value)
        )
      ) {
        throw new Error('Selected turn contains an invalid Skill capability receipt.');
      }
      for (const skillDigest of Object.values(loadedSkillDigests))
        skillDigests.add(skillDigest as string);
      if (expectedSkill) {
        const descriptor = expectedSkill.descriptor;
        const entries = Object.entries(loadedSkillDigests);
        const sections = Array.isArray(rest.promptManifest)
          ? rest.promptManifest.filter(
              (entry): entry is { id: string; selected: true; digest: string } =>
                typeof entry?.id === 'string' &&
                entry.id.startsWith('skill.selected-') &&
                entry.selected === true &&
                typeof entry.digest === 'string' &&
                SHA256.test(entry.digest)
            )
          : [];
        const matched = descriptor
          ? entries.length === 1 &&
            entries[0][0] === descriptor.id &&
            entries[0][1] === descriptor.digest &&
            sections.length === 1
          : entries.length === 0 && sections.length === 0;
        if (matched) {
          capabilityDigests.add(digest);
          for (const section of sections) promptDigests.add(section.digest);
        } else {
          skillMismatch = true;
        }
      }
    }
    if (event.payload.type === 'tool.receipt') {
      const itemId = event.itemId;
      const item = itemId ? projection.items[itemId] : undefined;
      const terminalEvent = bySequence.get(event.seq + 1);
      if (!itemId || !item?.name || !TOOL_NAME.test(item.name) || !terminalEvent) {
        throw new Error('Selected turn contains an incomplete tool receipt.');
      }
      const receipt = validateDurableToolInvocationReceiptV1({
        terminalEvent,
        factEvent: event,
        item: { itemId, toolName: item.name },
      });
      if (!commit.toolReceiptDigests.includes(receipt.digest)) {
        throw new Error('Tool receipt is outside the selected turn commit.');
      }
      toolReceipts.push({
        digest: receipt.digest,
        name: receipt.toolName,
        success: receipt.success,
      });
      if (readAssertions && readHistory) {
        const read = verifiedReadPage(item.intent, receipt, readAssertions, readHistory);
        if (read) {
          const { assertion, page } = read;
          let lines = coveredReads.get(assertion);
          if (!lines) {
            lines = new Set();
            coveredReads.set(assertion, lines);
          }
          for (let line = page.startLine; line <= page.endLine; line++) lines.add(line);
        }
      }
      if (!receipt.success) failurePhases.add(receipt.terminalPhase);
    }
  }
  const verifiedReads = Array.from(coveredReads)
    .filter(([assertion, lines]) => lines.size === assertion.lines.length)
    .map(([assertion]) => assertion.fixturePath)
    .sort();
  const diagnosticCode = diagnoseRsiTurn(commit, failurePhases);
  return {
    ...selected,
    threadId: store.threadId,
    turnCommitDigest: commit.digest,
    terminal: turn.status,
    toolReceipts,
    loadedSkillDigests: [...skillDigests].sort(),
    ...(readAssertions ? { verifiedReads } : {}),
    ...(diagnosticCode ? { diagnosis: { code: diagnosticCode, at: commit.createdAt } } : {}),
    ...(expectedSkill
      ? {
          skillProof: {
            verified:
              explicitSkill === expectedSkill.name &&
              capabilityDigests.size > 0 &&
              !skillMismatch &&
              capabilityDigests.size === commit.capabilityReceiptDigests.length,
            startedAt: start?.timestamp ?? 0,
            elapsedMs: Math.max(
              0,
              (bySequence.get(turn.terminalSeq)?.timestamp ?? 0) - (start?.timestamp ?? 0)
            ),
            descriptorDigest: expectedSkill.descriptor?.digest ?? null,
            capabilityReceiptDigests: [...capabilityDigests].sort(),
            promptDigests: [...promptDigests].sort(),
          },
        }
      : {}),
  };
}

/** Bounded, project-local inspection of recent closed turns. */
export function scanRsiProject(repository: string, limit: number) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 48) {
    throw new Error('RSI triage limit must be between 1 and 48 turns.');
  }
  const index = loadThreadCutoverIndexV1(repository);
  const root = getProjectThreadsV2Dir(repository);
  let unreadableSessions = 0;
  let unreadableTurns = 0;
  const entries = Object.values(index.sessions)
    .sort((left, right) => right.cutoverAt - left.cutoverAt)
    .slice(0, 128);
  const active = entries
    .flatMap(identity => {
      if (!isRuntimeId(identity.threadId)) {
        unreadableSessions++;
        return [];
      }
      try {
        const file = lstatSync(join(root, `${identity.threadId}.events.v1.jsonl`));
        if (file.isFile() && file.size <= MAX_THREAD_BYTES) {
          return [{ identity, updatedAt: file.mtimeMs }];
        }
      } catch {
        // An index from a concurrently removed Session is harmless for triage.
      }
      unreadableSessions++;
      return [];
    })
    .sort(
      (left, right) =>
        right.updatedAt - left.updatedAt ||
        left.identity.sessionId.localeCompare(right.identity.sessionId)
    );

  const evidence: RsiTurnEvidenceV1[] = [];
  const inspected = new Set<string>();
  const sources = active.slice(0, Math.min(12, limit)).flatMap(({ identity }) => {
    let source;
    try {
      source = openRsiSource(repository, identity);
    } catch {
      unreadableSessions++;
      return [];
    }
    const closed = Object.values(source.projection.turns)
      .filter(turn => turn.commit && (turn.status === 'failed' || turn.status === 'completed'))
      .sort((left, right) => right.startedSeq - left.startedSeq);
    return [{ identity, source, closed }];
  });
  const pending = sources.filter(item => item.closed.length > 0);
  const inspectedSessions = sources.length;
  // Sample one recent turn per Session before reading deeper into any single long Thread.
  for (let depth = 0; pending.length > 0 && inspected.size < limit; depth++) {
    for (let index = 0; index < pending.length && inspected.size < limit; ) {
      const { identity, source, closed } = pending[index];
      const turn = closed[depth];
      if (closed.length === depth + 1) pending.splice(index, 1);
      else index++;
      if (inspected.has(turn.turnId)) continue;
      inspected.add(turn.turnId);
      try {
        const result = readRsiTurn(
          {
            sessionId: identity.sessionId,
            turnId: turn.turnId,
            category: 'missing_verification',
            result: turn.status === 'failed' ? 'failed' : 'accepted',
          },
          source
        );
        if (result.diagnosis) evidence.push(result);
      } catch {
        unreadableTurns++;
      }
    }
  }
  return {
    inspectedSessions,
    inspectedTurns: inspected.size,
    unreadableSessions,
    unreadableTurns,
    evidence,
  };
}
