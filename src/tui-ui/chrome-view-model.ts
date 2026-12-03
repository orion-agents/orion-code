import type { TuiStatusItem } from '../services/global-config';
import {
  backgroundCompactStatusText,
  contextUsageStatusText,
  researchProjectionLabel,
} from '../runtime/ui-view-model';
import type { TuiUiState } from './state';
import type { PixelHunterPose } from './pixel-mascot';

export interface TuiChromeSegment {
  id: TuiStatusItem;
  label: string;
  compactLabel?: string;
  priority: number;
  tone?: 'mode-build' | 'mode-plan' | 'mode-auto' | 'mode-goal' | 'warning' | 'muted';
}

export interface TuiChromeViewModel {
  phase: 'ready' | 'working' | 'waiting' | 'error' | 'paused';
  pose: PixelHunterPose;
  promptMode: 'normal' | 'plan' | 'auto' | 'goal';
  segments: TuiChromeSegment[];
  hint: string;
}

const DEFAULT_ITEMS: TuiStatusItem[] = [
  'mode',
  'goal',
  'model',
  'effort',
  'context',
  'queue',
  'activity',
];

export function createTuiChromeViewModel(
  state: TuiUiState,
  requested: readonly TuiStatusItem[] = DEFAULT_ITEMS
): TuiChromeViewModel {
  const waiting = state.overlay?.type === 'permission';
  const errored = state.statusState.phase === 'error';
  const paused = state.goal?.status === 'paused';
  const phase = errored
    ? 'error'
    : waiting
      ? 'waiting'
      : paused
        ? 'paused'
        : state.processing
          ? 'working'
          : 'ready';
  const pose: PixelHunterPose = errored
    ? 'error'
    : waiting
      ? 'waiting'
      : paused
        ? 'paused'
        : state.statusState.activeTools > 0
          ? 'tool'
          : state.processing
            ? 'thinking'
            : state.statusMessage.toLowerCase().includes('success')
              ? 'success'
              : 'ready';

  const all = new Map<TuiStatusItem, TuiChromeSegment>();
  const baseModeLabel =
    state.agentMode.baseMode === 'interactive' ? 'BUILD' : state.agentMode.baseMode.toUpperCase();
  const pendingModeLabel = state.agentMode.pendingBaseMode
    ? state.agentMode.pendingBaseMode === 'interactive'
      ? 'BUILD'
      : state.agentMode.pendingBaseMode.toUpperCase()
    : null;
  const goalMode = state.goal?.status === 'active';
  const modeLabel = `${goalMode ? `GOAL · ${baseModeLabel}` : baseModeLabel}${pendingModeLabel ? ` → ${pendingModeLabel} NEXT` : ''}`;
  const baseTone =
    state.agentMode.baseMode === 'plan'
      ? 'mode-plan'
      : state.agentMode.baseMode === 'auto'
        ? 'mode-auto'
        : 'mode-build';
  all.set('mode', {
    id: 'mode',
    label: modeLabel,
    priority: Number.MAX_SAFE_INTEGER,
    tone: goalMode ? 'mode-goal' : baseTone,
  });
  if (state.goal) {
    const progress = state.goal.criteria?.total
      ? ` ${state.goal.criteria.passed}/${state.goal.criteria.total}`
      : '';
    const objective = ` ${state.goal.objective}`;
    const plan = state.goal.planPhase ? ` ${state.goal.planPhase}` : '';
    const budgetLimited = state.goal.status === 'budget_limited';
    const tokenLimit = budgetLimited ? state.goal.tokenBudget : undefined;
    const timeLimit = budgetLimited ? state.goal.timeBudgetMs : undefined;
    const tokens = formatGoalTokenUsage(state.goal.tokensUsed);
    const usage = `tokens:${tokens}${tokenLimit === undefined ? '' : `/${formatGoalTokenUsage(tokenLimit)}`}`;
    const time =
      timeLimit === undefined
        ? ''
        : ` time:${Math.floor(state.goal.timeUsedMs / 1000)}/${timeLimit / 1000}s`;
    const statusShowsAudit = state.statusMessage.startsWith('Goal audit failed (');
    const audit =
      !statusShowsAudit && state.goal.auditRemaining?.[0]
        ? ` audit:${state.goal.auditRemaining[0]}`
        : '';
    const next =
      state.goal.nextAction && !state.statusMessage.includes(state.goal.nextAction)
        ? ` next:${state.goal.nextAction}`
        : '';
    const actions = budgetLimited
      ? ' /goal budget'
      : ['paused', 'blocked', 'usage_limited'].includes(state.goal.status)
        ? ' /goal resume /goal clear'
        : '';
    const progressLabel = `goal:${state.goal.status}${progress}${actions} ${usage}${time}`;
    all.set('goal', {
      id: 'goal',
      // Usage is the durable progress signal operators need most. Keep it at
      // the left edge so objective/plan text can be clipped on narrow frames
      // without hiding how much this Goal has consumed.
      label: `${progressLabel}${objective}${plan}${audit}${next}`,
      compactLabel: progressLabel,
      priority: 115,
    });
  }
  const snapshot = state.statusState.snapshot;
  const modelStatus = snapshot?.model
    ? `model=${snapshot.model}`
    : state.statusMessage.match(/\bmodel=[^\s]+/u)
      ? state.statusMessage
      : undefined;
  if (modelStatus) {
    all.set('model', {
      id: 'model',
      label: modelStatus,
      priority: 105,
    });
  }
  if (state.effort) {
    const value = 'effective' in state.effort ? (state.effort.effective ?? 'auto') : 'off';
    all.set('effort', { id: 'effort', label: `EFFORT ${value}`, priority: 35 });
  }
  const contextMeter = contextUsageStatusText(snapshot?.context);
  const background = backgroundCompactStatusText(snapshot?.backgroundCompact);
  const context = [contextMeter, background].filter(Boolean).join(' ');
  if (context) {
    all.set('context', {
      id: 'context',
      label: context.toUpperCase(),
      compactLabel: (background || contextMeter.split(' ')[0])
        .replace(/ history$/u, '')
        .toUpperCase(),
      priority: background ? 130 : 107,
    });
  }
  if (state.followupQueue.items.length > 0) {
    all.set('queue', {
      id: 'queue',
      label: `QUEUE ${state.followupQueue.items.length}/${state.followupQueue.limit}`,
      // Show the queue receipt before a long Goal label can fill the row.
      priority: 125,
    });
  }
  const active = state.statusState.activeTools + state.statusState.activeSubtasks;
  const statusDuplicatesGoal = Boolean(
    state.goal &&
    (state.statusMessage.startsWith('Goal restored ') ||
      (state.goal.status !== 'complete' &&
        state.statusMessage.startsWith(`Goal ${state.goal.status}:`)))
  );
  const researchStatus = state.research ? researchProjectionLabel(state.research) : '';
  const working = active > 0 ? `Tools ${active}` : state.processing ? 'Working' : '';
  const attention = errored ? 'Error' : waiting ? 'Approval' : working;
  const message =
    !statusDuplicatesGoal && !state.statusMessage.startsWith(modelStatus ?? '\0') && !researchStatus
      ? state.statusMessage
      : '';
  const activityParts = [attention, researchStatus, message].filter(Boolean);
  if (activityParts.length > 0) {
    const lifecycleDecision =
      state.statusMessage.startsWith('Goal complete:') ||
      /^Goal (?:evidence|audit) (?:passed|failed)/u.test(state.statusMessage);
    const compactDecision = /^Goal (?:(?:evidence|audit) (?:passed|failed)|complete)/u.exec(
      state.statusMessage
    )?.[0];
    all.set('activity', {
      id: 'activity',
      label: activityParts.join(' · '),
      compactLabel: compactDecision ?? (attention || undefined),
      // Evidence/audit decisions are state transitions, not decorative activity.
      // Keep them visible ahead of the model and Goal summary so operators and
      // PTY automation can observe the transition before the next tool prompt.
      priority: errored || waiting ? 140 : lifecycleDecision ? 120 : working ? 110 : 70,
    });
  }

  return {
    phase,
    pose,
    promptMode: state.goal
      ? 'goal'
      : state.agentMode.baseMode === 'plan'
        ? 'plan'
        : state.agentMode.baseMode === 'auto'
          ? 'auto'
          : 'normal',
    segments: (['mode', ...requested.filter(id => id !== 'mode')] as TuiStatusItem[])
      .map(id => all.get(id))
      .filter((item): item is TuiChromeSegment => Boolean(item)),
    hint: state.processing
      ? 'Enter steer · Tab queue · Shift+Tab mode · Esc stop · ? help'
      : 'Enter send · Shift+Tab mode · / commands · @ files · ? help',
  };
}

function formatGoalTokenUsage(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}K`;
  return String(tokens);
}
