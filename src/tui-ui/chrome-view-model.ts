import type { TuiStatusItem } from '../services/global-config';
import {
  backgroundCompactStatusText,
  contextUsageStatusText,
  formatResearchLifecycleEvent,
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
  segments: TuiChromeSegment[];
}

const DEFAULT_ITEMS: readonly TuiStatusItem[] = [
  'mode',
  'goal',
  'model',
  'effort',
  'context',
  'queue',
  'activity',
];

const MODE_LABELS = { interactive: 'BUILD', plan: 'PLAN', auto: 'AUTO' } as const;

// Exact presentation formats from statusSnapshotString and the runtime status emitters.
// Messages with additional user-facing text stay available as notices.
const SNAPSHOT_STATUS =
  /^model=(\S+)(?:\s+(?:ctx=\d+%(?: (?:auto-compact|\/compact))?|session=\S+|tokens=\S+))*$/u;
const SNAPSHOT_CONTEXT = /(?:^|\s)(ctx=\d+%(?: (?:auto-compact|\/compact))?)(?:\s|$)/u;
const RUNNER_STATUS =
  /^(?:Ready|Running(?: · (?:BUILD|PLAN|AUTO|INTERACTIVE))?|Working(?:: (?:thinking|reading tool results|running (?:tool|\d+ tools)))?|Waiting: permission required for \S+)$/u;
const GOAL_DECISION_NOTICE = /^Goal (?:(?:evidence|audit) (?:passed|failed)|complete)\b/u;
const GOAL_ACTION_NOTICE = /^Goal (?:paused|blocked|budget_limited|usage_limited)\b/u;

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
  const status = state.statusMessage.trim();
  const snapshotStatus = SNAPSHOT_STATUS.exec(status);
  const goalMode = state.goal?.status === 'active';
  const baseTone =
    state.agentMode.baseMode === 'plan'
      ? 'mode-plan'
      : state.agentMode.baseMode === 'auto'
        ? 'mode-auto'
        : 'mode-build';
  all.set('mode', {
    id: 'mode',
    label: MODE_LABELS[state.agentMode.baseMode],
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
    const statusShowsAudit = status.startsWith('Goal audit failed (');
    const audit =
      !statusShowsAudit && state.goal.auditRemaining?.[0]
        ? ` audit:${state.goal.auditRemaining[0]}`
        : '';
    const next =
      state.goal.nextAction && !status.includes(state.goal.nextAction)
        ? ` next:${state.goal.nextAction}`
        : '';
    const reason =
      state.goal.status !== 'complete' &&
      state.goal.stopReason &&
      !status.includes(state.goal.stopReason)
        ? ` reason:${state.goal.stopReason}`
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
      label: `${progressLabel}${objective}${plan}${audit}${next}${reason}`,
      compactLabel: progressLabel,
      priority: 115,
    });
  }
  const snapshot = state.statusState.snapshot;
  const model = snapshot?.model || snapshotStatus?.[1];
  if (model) {
    all.set('model', {
      id: 'model',
      label: model,
      priority: 105,
    });
  }
  if (state.effort) {
    const value =
      state.effort.type === 'effort_unavailable' ? 'off' : (state.effort.effective ?? 'auto');
    all.set('effort', {
      id: 'effort',
      label: `effort ${value}`,
      compactLabel: value,
      priority: 35,
    });
  }
  const contextMeter =
    contextUsageStatusText(snapshot?.context) ||
    (snapshotStatus ? (SNAPSHOT_CONTEXT.exec(status)?.[1] ?? '') : '');
  const background = backgroundCompactStatusText(snapshot?.backgroundCompact);
  const context = [contextMeter, background].filter(Boolean).join(' ');
  if (context) {
    all.set('context', {
      id: 'context',
      label: context.toUpperCase(),
      compactLabel: (background || contextMeter.split(' ')[0]).toUpperCase(),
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
  const goal = state.goal;
  const statusDuplicatesGoal =
    goal &&
    (status === `Goal restored ${goal.status}: ${goal.objective}` ||
      (goal.status === 'active' && status === `Goal active: ${goal.objective}`));
  const message =
    snapshotStatus || statusDuplicatesGoal || RUNNER_STATUS.test(status) ? '' : status;
  const lastResearchEvent = state.researchEvents.at(-1);
  const research = state.research;
  const notice =
    research &&
    (!message ||
      (lastResearchEvent && message === formatResearchLifecycleEvent(lastResearchEvent, 'tui')))
      ? researchProjectionLabel(research)
      : message;
  const pendingMode = state.agentMode.pendingBaseMode;
  const pendingModeNotice = pendingMode ? `${MODE_LABELS[pendingMode]} next` : '';
  if (notice || pendingModeNotice) {
    const decision = GOAL_DECISION_NOTICE.exec(notice)?.[0];
    const action = GOAL_ACTION_NOTICE.exec(notice)?.[0];
    all.set('activity', {
      id: 'activity',
      label: [notice, pendingModeNotice].filter(Boolean).join(' · '),
      compactLabel: decision ?? action ?? (pendingModeNotice || undefined),
      // Keep evidence and audit decisions visible before the next tool prompt.
      // Recovery actions in the Goal segment take priority over the stop reason.
      priority: errored || waiting ? 140 : decision ? 120 : action || pendingMode ? 110 : 70,
    });
  }

  return {
    phase,
    pose,
    segments: (['mode', ...requested.filter(id => id !== 'mode')] as TuiStatusItem[])
      .map(id => all.get(id))
      .filter((item): item is TuiChromeSegment => Boolean(item)),
  };
}

function formatGoalTokenUsage(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}K`;
  return String(tokens);
}
