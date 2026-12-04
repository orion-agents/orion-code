import { createContextCapsule, normalizeContextCapsule } from './capsule';
import { isReadOnlyQuestion } from './clarification';
import { createTaskContract, extractExplicitObjective, normalizeTaskContract } from './contract';
import { buildEvidenceIndex } from './evidence';
import { shouldReplaceActiveInstruction } from './intent';
import type { HarnessState } from './types';

interface TranscriptMessage {
  role: string;
  content: string;
}

/** Matches feedback inserted by older runtimes as a synthetic user message. */
export function isLegacyCompletionFeedback(message: TranscriptMessage): boolean {
  return (
    message.role === 'user' &&
    message.content.startsWith(
      '[Harness Completion Gate]\nThe task is not ready to finish.\nMissing:\n- '
    ) &&
    message.content.endsWith(
      '\nContinue working or explicitly explain why verification cannot be run.'
    )
  );
}

const legacyGoalGate =
  '\nDo not claim completion unless the TaskContext completion gate verifies every criterion.';

export function withoutLegacyGoalGate(content: string): string | undefined {
  if (
    content.startsWith('Continue the active Goal using saved state and receipts.\nObjective: ') &&
    content.endsWith(legacyGoalGate)
  ) {
    return content.slice(0, -legacyGoalGate.length);
  }
}

function unique(items: string[]): string[] {
  return [...new Set(items.map(item => item.trim()).filter(Boolean))];
}

function latestRealUserMessage(messages?: TranscriptMessage[]): string | undefined {
  const users = (messages ?? [])
    .filter(message => message.role === 'user' && message.content.trim())
    .filter(message => !message.content.startsWith('[Context Summary]'))
    .filter(message => !message.content.startsWith('[Orion Code Context State v2]'))
    .filter(message => !message.content.startsWith('## Context Capsule'));
  return users[users.length - 1]?.content;
}

function firstRealUserMessage(messages?: TranscriptMessage[]): string | undefined {
  return (messages ?? [])
    .filter(message => message.role === 'user' && message.content.trim())
    .filter(message => !message.content.startsWith('[Context Summary]'))
    .filter(message => !message.content.startsWith('[Orion Code Context State v2]'))
    .filter(message => !message.content.startsWith('## Context Capsule'))[0]?.content;
}

export function upgradeHarnessState(
  state?: Partial<HarnessState> | null,
  options: { cwd?: string; messages?: TranscriptMessage[] } = {}
): HarnessState {
  const now = Date.now();
  const ledger = (state?.ledger ?? []).filter(
    entry => entry.source.kind !== 'system' || entry.source.ref !== 'completion_gate'
  );
  const diagnostics = [...(state?.diagnostics ?? [])].filter(
    message =>
      message !==
        'latest transcript user message differs from active instruction; using stored active instruction' &&
      message !==
        'root objective does not exactly match the first transcript user message; preserving harness root objective'
  );
  const recordedUserInputs = new Set([
    state?.activeInstruction,
    state?.contract?.userIntent,
    ...ledger.filter(entry => entry.source.kind === 'user').map(entry => entry.content),
  ]);
  const messages = options.messages?.filter(
    message => !isLegacyCompletionFeedback(message) || recordedUserInputs.has(message.content)
  );
  const firstUser = firstRealUserMessage(messages);
  const lastUser = latestRealUserMessage(messages);
  const explicitObjective = firstUser ? extractExplicitObjective(firstUser) : undefined;
  const storedContract = state?.contract
    ? {
        ...state.contract,
        objective: explicitObjective ?? state.contract.objective,
      }
    : firstUser
      ? createTaskContract(firstUser, options.cwd ?? process.cwd())
      : undefined;
  const contract = storedContract ? normalizeTaskContract(storedContract) : undefined;
  const taskEpoch = Math.max(1, state?.taskEpoch ?? (contract ? 1 : 1));
  const rootObjective =
    explicitObjective ??
    state?.rootObjective ??
    contract?.objective ??
    (firstUser ? firstUser.trim().replace(/\s+/g, ' ') : undefined);
  const storedInstruction =
    state?.activeInstruction ?? contract?.userIntent ?? lastUser ?? rootObjective;
  const intents = state?.intentHistory ?? [];
  const matchingIntent = [...intents]
    .reverse()
    .find(
      intent => intent.taskEpoch === taskEpoch && intent.activeInstruction === storedInstruction
    );
  const activeInstruction = isReadOnlyQuestion(matchingIntent?.input ?? storedInstruction ?? '')
    ? ([...intents]
        .reverse()
        .find(
          intent =>
            intent.taskEpoch === taskEpoch &&
            shouldReplaceActiveInstruction(intent) &&
            !isReadOnlyQuestion(intent.input)
        )?.activeInstruction ?? rootObjective)
    : storedInstruction;
  const turnSummaries = (state?.turnSummaries ?? []).map(summary =>
    summary.assistantOutcome.startsWith('Completion gate stopped this turn: ')
      ? {
          ...summary,
          assistantOutcome: 'The previous turn ended with incomplete verification.',
          decisions: summary.decisions.filter(decision => decision !== summary.assistantOutcome),
        }
      : summary
  );
  const evidenceIndex = buildEvidenceIndex({
    ledger,
    turnSummaries,
    existing: state?.evidenceIndex,
  });
  const capsule = state?.capsule
    ? normalizeContextCapsule(state.capsule, contract)
    : contract || ledger.length > 0
      ? createContextCapsule(contract, ledger, state?.workspaceRevision)
      : undefined;
  if (capsule?.verification) {
    capsule.verification = {
      ...capsule.verification,
      warnings: capsule.verification.warnings.filter(
        warning => !warning.startsWith('Completion gate missing: ')
      ),
    };
  }

  if (state && state.version !== 2) {
    diagnostics.push('upgraded legacy harness state to v2');
  }
  if (
    lastUser &&
    activeInstruction &&
    lastUser !== activeInstruction &&
    !lastUser.includes(activeInstruction) &&
    !activeInstruction.includes(lastUser)
  ) {
    diagnostics.push(
      'latest transcript user message differs from active instruction; using stored active instruction'
    );
  }
  if (
    !explicitObjective &&
    rootObjective &&
    firstUser &&
    !firstUser.includes(rootObjective) &&
    !rootObjective.includes(firstUser.slice(0, 40))
  ) {
    diagnostics.push(
      'root objective does not exactly match the first transcript user message; preserving harness root objective'
    );
  }

  return {
    version: 2,
    contract,
    ledger,
    workspaceRevision: state?.workspaceRevision,
    ...(state?.verificationWorkspace ? { verificationWorkspace: state.verificationWorkspace } : {}),
    capsule,
    completionBlockCount: state?.completionBlockCount ?? 0,
    taskEpoch,
    ...(state?.taskChecklistRequired !== undefined
      ? { taskChecklistRequired: state.taskChecklistRequired }
      : {}),
    ...(state?.taskChecklistTargets ? { taskChecklistTargets: state.taskChecklistTargets } : {}),
    ...(state?.goalTaskId ? { goalTaskId: state.goalTaskId } : {}),
    ...(state?.goalVerificationBlocker
      ? { goalVerificationBlocker: state.goalVerificationBlocker }
      : {}),
    ...(state?.taskTodos ? { taskTodos: state.taskTodos } : {}),
    ...(state?.taskTodoReceipts ? { taskTodoReceipts: state.taskTodoReceipts } : {}),
    rootObjective,
    activeInstruction,
    intentHistory: intents,
    activeConstraints: unique([
      ...(state?.activeConstraints ?? []),
      ...(contract?.constraints ?? []),
    ]),
    nonGoals: unique([...(state?.nonGoals ?? []), ...(contract?.prohibitions ?? [])]),
    openQuestions: state?.openQuestions ?? [],
    evidenceIndex,
    turnSummaries,
    promptAssemblyStats: state?.promptAssemblyStats,
    diagnostics: unique(diagnostics).slice(-20),
    progressState: state?.progressState,
    capabilityProfile: state?.capabilityProfile,
    capabilityHistory: state?.capabilityHistory?.slice(-10),
    reconciledAt: options.messages ? now : state?.reconciledAt,
    updatedAt: state?.updatedAt ?? now,
  };
}

export function summarizeHarnessStateForMeta(state: HarnessState): HarnessState {
  const upgraded = upgradeHarnessState(state);
  return {
    ...upgraded,
    ledger: upgraded.ledger.slice(-30),
    evidenceIndex: upgraded.evidenceIndex?.slice(0, 30),
    intentHistory: upgraded.intentHistory?.slice(-10),
    turnSummaries: upgraded.turnSummaries?.slice(-10),
    updatedAt: upgraded.updatedAt,
  };
}
