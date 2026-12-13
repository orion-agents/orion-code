/** Handler implementations for the session-command-handlers boundary. */

import chalk from 'chalk';
import { type CommandContext, type CommandResult } from './types';
import { createStatusSnapshot } from '../runtime/ui-view-model';
import { materializeLegacyThreadV1 } from '../runtime/legacy-thread-materializer';
import {
  captureSessionForkHistory,
  openThreadSessionRuntimeActivationV1,
} from '../runtime/thread-session-view';
import type { SessionPickerRequest, TranscriptEntry } from '../runtime/ui-events';
import { RESUME_TRANSCRIPT_WINDOW_MESSAGES } from '../runtime/thread-session-index';
import { formatBytes } from '../services/format';
import type { Message } from '../services/llm';
import {
  listSessions,
  listProjectSessions,
  createForkedSession,
  deleteSession,
  peekSavedSessions,
  getLastSession,
  filterSessionsWithRestorableHistory,
  lookupSessionRef,
  lookupSessionRefInSessions,
  loadSessionMeta,
  loadSessionRestoreBundle,
  resumeSession,
  renameSession,
  resolveProjectPath,
  redactTraceText,
  type SessionMessage,
  type SessionMeta,
} from '../services/session-storage';
import { loadSessionIndex, searchSessions } from '../services/session-index';

// ============================================================================
// 颜色常量
// ============================================================================

const BRAND = chalk.hex('#FF6B35');

const ACCENT = chalk.hex('#00D4AA');

const DIM = chalk.dim;

const ERROR = chalk.red;

const WARN = chalk.yellow;

const SUCCESS = chalk.green;

const HEADER = chalk.cyan.bold;

const RESUME_TRANSCRIPT_WINDOW_BYTES = 256 * 1024;

const RESUME_TRANSCRIPT_ENTRY_BYTES = 64 * 1024;

const RESUME_TRANSCRIPT_ENTRY_OVERHEAD_BYTES = 128;

interface ResumeTranscriptWindow {
  readonly entries: readonly TranscriptEntry[];
  readonly truncated: boolean;
}

/**
 * Project a bounded renderer window from the durable transcript. Provider
 * history is restored independently and remains complete. The byte ceiling is
 * intentional: one very large tool result must not turn /resume back into an
 * unbounded terminal or JSON operation.
 */
function createResumeTranscriptWindow(
  sessionId: string,
  messages: readonly (SessionMessage | TranscriptEntry)[],
  totalEntries = messages.length
): ResumeTranscriptWindow {
  const entries: TranscriptEntry[] = [];
  let bytes = 0;
  let contentTruncated = false;

  for (
    let index = messages.length - 1;
    index >= 0 && entries.length < RESUME_TRANSCRIPT_WINDOW_MESSAGES;
    index -= 1
  ) {
    const remaining =
      RESUME_TRANSCRIPT_WINDOW_BYTES - bytes - RESUME_TRANSCRIPT_ENTRY_OVERHEAD_BYTES;
    if (remaining < 256) break;
    const message = messages[index];
    const projected = truncateUtf8ForResume(
      message.content,
      Math.min(remaining, RESUME_TRANSCRIPT_ENTRY_BYTES)
    );
    contentTruncated ||= projected.truncated;
    const display = 'id' in message ? message : undefined;
    const entry: TranscriptEntry = {
      ...display,
      id: display?.id ?? `resume:${sessionId}:${index + 1}`,
      role: message.role,
      content: projected.value,
      title: display?.title ?? (message.role === 'user' ? 'you' : undefined),
    };
    entries.unshift(entry);
    bytes += Buffer.byteLength(projected.value, 'utf8') + RESUME_TRANSCRIPT_ENTRY_OVERHEAD_BYTES;
  }

  return Object.freeze({
    entries: Object.freeze(entries),
    truncated: contentTruncated || entries.length < totalEntries,
  });
}

function truncateUtf8ForResume(
  value: string,
  maxBytes: number
): { readonly value: string; readonly truncated: boolean } {
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return { value, truncated: false };
  const suffix = '\n… [display truncated; full content remains durable]';
  const prefixBudget = Math.max(0, maxBytes - Buffer.byteLength(suffix, 'utf8'));
  let low = 0;
  let high = value.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(value.slice(0, middle), 'utf8') <= prefixBudget) low = middle;
    else high = middle - 1;
  }
  let prefix = value.slice(0, low);
  if (/[\uD800-\uDBFF]$/u.test(prefix)) prefix = prefix.slice(0, -1);
  return { value: `${prefix}${suffix}`, truncated: true };
}

function commandUICapabilities(ctx: CommandContext) {
  return createStatusSnapshot({
    renderer: ctx.uiRenderer ?? ctx.config.ui?.renderer ?? 'terminal',
    capabilities: ctx.uiCapabilities,
  }).renderer.capabilities;
}

async function handleCompact(ctx: CommandContext, args: string): Promise<CommandResult> {
  const trimmedArgs = args.trim();
  const match = trimmedArgs.match(/^(?:(\d+)(?:\s+|$))?([\s\S]*)$/u);
  const thresholdArg = match?.[1] ? Number.parseInt(match[1], 10) : NaN;
  const threshold = Number.isSafeInteger(thresholdArg) && thresholdArg > 0 ? thresholdArg : 20;
  const focus = (match?.[2] ?? trimmedArgs).trim() || undefined;
  if (!ctx.compact) {
    return {
      success: false,
      error: 'Compact is unavailable because no OrionRuntimeV1 maintenance owner is active.',
    };
  }
  try {
    const result = await ctx.compact({ maxMessages: threshold, ...(focus ? { focus } : {}) });
    if (result.status === 'completed') {
      return {
        success: true,
        output: `Compaction committed in maintenance turn ${result.turnId}.`,
      };
    }
    const detail =
      result.status === 'rejected'
        ? result.reason === 'non_steerable'
          ? 'Compact requires an idle Thread; finish or interrupt the active turn first.'
          : `Compact admission rejected: ${result.reason}.`
        : `Compact maintenance turn ${result.turnId} ended as ${result.status}.`;
    return { success: false, error: detail };
  } catch (error) {
    return {
      success: false,
      error: `Compact failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

// ============================================================================
// Session 命令
// ============================================================================

function parseSessionScopeArgs(
  args: string,
  cwd: string
): { allProjects: boolean; projectPath: string; query: string; last: boolean } {
  const parts = args.trim().split(/\s+/).filter(Boolean);
  let allProjects = false;
  let last = false;
  let projectPath = resolveProjectPath(cwd);
  const queryParts: string[] = [];

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (part === '--all' || part === '-a') {
      allProjects = true;
      continue;
    }
    if (part === '--last' || part === '-l') {
      last = true;
      continue;
    }
    if ((part === '--project' || part === '-p') && parts[i + 1]) {
      projectPath = resolveProjectPath(parts[i + 1]);
      i++;
      continue;
    }
    queryParts.push(part);
  }

  return {
    allProjects,
    projectPath,
    last,
    query: queryParts.join(' '),
  };
}

function sessionTitle(session: SessionMeta): string {
  return session.name || session.taskSummary || '(untitled)';
}

function truncateText(text: string, max: number): string {
  return text.length > max ? text.slice(0, max - 3) + '...' : text;
}

type SessionLineWriter = (text?: string) => void;
const writeSessionLineToConsole: SessionLineWriter = (text = '') => console.log(text);

function printSessionRows(
  sessions: SessionMeta[],
  options: { showProject?: boolean; indexed?: boolean; showIndexSummary?: boolean } = {},
  write: SessionLineWriter = writeSessionLineToConsole
): void {
  for (let i = 0; i < sessions.length; i++) {
    const session = sessions[i];
    const startTime = new Date(session.startTime).toLocaleString();
    const updatedTime = new Date(session.updatedAt ?? session.startTime).toLocaleString();
    const duration = session.endTime
      ? Math.round((session.endTime - session.startTime) / 1000) + 's'
      : 'active';
    const status = session.endTime ? DIM('completed') : ACCENT('active');
    const index = options.indexed ? `${String(i + 1).padStart(2, ' ')}. ` : '  ';
    const name = session.name ? ` ${ACCENT(`"${session.name}"`)}` : '';

    write(`${index}${status} ${BRAND(session.id.slice(0, 8))}${name} ${DIM(session.model)}`);
    write(`    ${truncateText(sessionTitle(session), 96)}`);
    write(
      `    ${DIM(`Started: ${startTime}`)} ${DIM(`Updated: ${updatedTime}`)} ${DIM(`Duration: ${duration}`)}`
    );
    write(
      `    ${DIM(`Messages: ${session.messageCount ?? 0}`)} ${DIM(`Size: ${formatBytes(session.historySizeBytes ?? 0)}`)} ${DIM(`Tokens: ${session.tokenCount}`)} ${DIM(`Cost: $${session.cost.toFixed(4)}`)}`
    );
    if (options.showIndexSummary) {
      const indexSummary = loadSessionIndex(session.id, session.projectPath);
      if (indexSummary) {
        const toolCount = Object.values(indexSummary.tools).reduce(
          (total, count) => total + count,
          0
        );
        write(
          `    ${DIM(`Index: ${indexSummary.files.length} files, ${toolCount} tool calls, ${indexSummary.topics.length} topics`)}`
        );
      } else {
        write(`    ${DIM('Index: not built')}`);
      }
    }
    if (options.showProject) {
      write(`    ${DIM(`Project: ${session.projectPath}`)}`);
    }
    write();
  }
}

function parsePickerIndex(ref: string, max: number): number | null {
  const trimmed = ref.trim();
  const match = trimmed.match(/^#?(\d+)$/);
  if (!match) return null;

  const index = Number(match[1]);
  if (!Number.isInteger(index) || index < 1 || index > max) return null;
  return index - 1;
}

function printSessionConflict(
  ref: string,
  matches: SessionMeta[],
  write: SessionLineWriter = writeSessionLineToConsole
): void {
  write(ERROR(`Session reference is ambiguous: ${ref}`));
  write(DIM('Use a longer id prefix, exact session name, or pick one of these:'));
  write();
  printSessionRows(matches.slice(0, 10), { indexed: true, showProject: true }, write);
  write(DIM('Example: /resume <longer-session-id>'));
  write();
}

function printSessionPicker(
  sessions: SessionMeta[],
  options: { title: string; showProject?: boolean; moreCount?: number },
  write: SessionLineWriter = writeSessionLineToConsole
): void {
  write(HEADER(options.title));
  write(DIM('─'.repeat(Math.min(process.stdout.columns || 80, 96))));
  printSessionRows(sessions, { indexed: true, showProject: options.showProject }, write);
  if (options.moreCount && options.moreCount > 0) {
    write(
      DIM(
        `... ${options.moreCount} more sessions. Use /session list to list them, or /resume <session-id>.`
      )
    );
  }
  write(DIM('Use /resume <number|session-id|name> or /resume --last.'));
}

function handleSessions(ctx: CommandContext, args: string = ''): CommandResult {
  const scope = parseSessionScopeArgs(args, ctx.cwd);
  const query = scope.query?.trim();

  // If there's a search query, use the session index
  if (query && !query.startsWith('--')) {
    const allSessions = scope.allProjects ? listSessions() : listProjectSessions(scope.projectPath);
    const matchedIds = searchSessions(
      query,
      allSessions.map(session => ({
        id: session.id,
        projectPath: session.projectPath,
      }))
    );

    if (matchedIds.length === 0) {
      console.log();
      console.log(HEADER(`Sessions (search: "${query}")`));
      console.log(DIM('─'.repeat(40)));
      console.log(DIM('  No matching sessions found'));
      console.log();
      console.log(DIM('Tip: search by file path, tool name, or topic keyword'));
      console.log();
      return { success: true };
    }

    // Rebuild session list in matched order
    const sessionMap = new Map(allSessions.map(s => [s.id, s]));
    const matchedSessions = matchedIds
      .map(id => sessionMap.get(id))
      .filter(Boolean) as SessionMeta[];

    console.log();
    console.log(HEADER(`Sessions (search: "${query}") — ${matchedSessions.length} matches`));
    console.log(DIM('─'.repeat(40)));
    console.log();
    printSessionRows(matchedSessions, {
      indexed: true,
      showProject: scope.allProjects,
      showIndexSummary: true,
    });
    console.log();
    console.log(
      DIM(`Searched ${allSessions.length} sessions, found ${matchedSessions.length} matches`)
    );
    console.log(DIM('Use /resume <number|session-id|name> to restore a session'));
    console.log();
    return { success: true };
  }

  console.log();
  console.log(HEADER(scope.allProjects ? 'Sessions (all projects)' : 'Sessions'));
  console.log(DIM('─'.repeat(40)));

  const sessions = scope.allProjects
    ? listSessions(10)
    : listProjectSessions(scope.projectPath, 10);

  if (sessions.length === 0) {
    console.log(
      DIM(scope.allProjects ? '  No sessions found' : '  No sessions found for this project')
    );
    console.log();
    return { success: true };
  }

  console.log();
  printSessionRows(sessions, { indexed: true, showProject: scope.allProjects });

  console.log(DIM('Use /resume <number|session-id|name> to restore a session'));
  console.log(DIM('Use /session rename <number|session-id|name> <new name> to rename'));
  console.log(DIM('Use /session list --all to list sessions from every project'));
  console.log(DIM('Use /session list <query> to search by file, tool, or keyword'));
  console.log();
  return { success: true };
}

function handleSessionInfo(ctx: CommandContext, args: string = ''): CommandResult {
  const scope = parseSessionScopeArgs(args, ctx.cwd);
  const active = ctx.getSession?.() ?? null;
  let session: SessionMeta | null = null;

  if (!scope.query) {
    session = active ?? listProjectSessions(scope.projectPath)[0] ?? null;
  } else {
    const found = lookupSessionRef(scope.query, scope.projectPath, {
      allProjects: scope.allProjects,
    });
    if (found.status === 'ambiguous') {
      return {
        success: false,
        error: `Session reference is ambiguous: ${scope.query}. Matches: ${found.matches
          .slice(0, 5)
          .map(item => item.id.slice(0, 8))
          .join(', ')}.`,
      };
    }
    if (found.status === 'not_found') {
      return { success: false, error: `Session not found: ${scope.query}.` };
    }
    session = found.session;
  }

  if (!session) return { success: false, error: 'No session is available for this project.' };
  return {
    success: true,
    output: [
      `Session ${session.id}`,
      `Name: ${session.name ?? '(untitled)'}`,
      `Status: ${session.endTime ? 'completed' : 'active'}`,
      `Model: ${session.model}`,
      `Project: ${session.projectPath}`,
      `Started: ${new Date(session.startTime).toISOString()}`,
      `Updated: ${new Date(session.updatedAt ?? session.startTime).toISOString()}`,
      `Messages: ${session.messageCount ?? 0}`,
      `History size: ${formatBytes(session.historySizeBytes ?? 0)}`,
      `Effort: ${session.effortPreference ?? 'auto'}`,
    ].join('\n'),
  };
}

async function handleNewSession(ctx: CommandContext, args: string): Promise<CommandResult> {
  if (args.trim()) return { success: false, error: 'Usage: /new' };
  if (!ctx.startNewSession) {
    return { success: false, error: 'The current runtime cannot start a new session.' };
  }

  const session = await ctx.startNewSession();
  return ctx.uiRenderer === 'tui' || ctx.uiRenderer === 'terminal'
    ? { success: true }
    : { success: true, output: 'New session ' + session.id };
}

async function handleForkSession(ctx: CommandContext, args: string): Promise<CommandResult> {
  if (!ctx.activateSessionRuntime || !ctx.getSession) {
    return { success: false, error: 'The current runtime cannot fork a session.' };
  }

  const projectPath = resolveProjectPath(ctx.cwd);
  const query = args.trim();
  let source = ctx.getSession();
  if (query) {
    const match = lookupSessionRefInSessions(query, listProjectSessions(projectPath));
    if (match.status === 'ambiguous') {
      return { success: false, error: 'Session reference is ambiguous. Use the full session ID.' };
    }
    source = match.status === 'found' ? match.session : null;
  }
  if (!source || source.projectPath !== projectPath) {
    return { success: false, error: 'Source session not found in this workspace.' };
  }

  const snapshot = captureSessionForkHistory(projectPath, source.id);
  if (!snapshot) {
    return {
      success: false,
      error: 'No verified completed turn to fork. Complete a turn in the source session first.',
    };
  }

  const child = createForkedSession(
    projectPath,
    source.model,
    { sessionId: source.id, turnId: snapshot.turnId },
    snapshot.messages
  );
  try {
    materializeLegacyThreadV1({ projectPath, sessionId: child.id });
    await restoreSession(ctx, child, false);
  } catch (error) {
    const openedElsewhere =
      error instanceof Error && 'code' in error && error.code === 'ORION_RUNTIME_OWNER_CONFLICT';
    if (ctx.getSession()?.id !== child.id && !openedElsewhere) deleteSession(child.id);
    throw error;
  }
  return {
    success: true,
    output: `Forked session ${child.id} from ${source.id}. Workspace files are shared.`,
  };
}

function createSessionPicker(
  scope: ReturnType<typeof parseSessionScopeArgs>,
  sessions: SessionMeta[],
  title: string
): SessionPickerRequest {
  return {
    title: scope.allProjects ? `${title} (all projects)` : title,
    showProject: scope.allProjects,
    moreCount: 0,
    sessions,
    allProjects: scope.allProjects,
    maxVisibleItems: 10,
  };
}

/** Build the live picker without taking session ownership or opening a runtime. */
export function buildLiveSessionPreview(cwd: string, args: string): SessionPickerRequest | null {
  const scope = parseSessionScopeArgs(args, cwd);
  const saved = peekSavedSessions(scope.allProjects ? undefined : scope.projectPath);
  if (!saved) return null;
  const sessions = filterSessionsWithRestorableHistory(saved);
  let initialQuery = scope.query;
  if (scope.query) {
    const index = parsePickerIndex(scope.query, sessions.length);
    if (index !== null) {
      initialQuery = sessions[index].id;
    } else {
      const lookup = lookupSessionRefInSessions(scope.query, sessions);
      if (lookup.status === 'found') initialQuery = lookup.session.id;
    }
  } else if (scope.last) {
    const latest = scope.allProjects ? sessions[0] : getLastSession(scope.projectPath, sessions);
    initialQuery = latest?.id ?? '';
  }
  return {
    ...createSessionPicker(scope, sessions, 'Preview saved sessions'),
    readOnly: true,
    initialQuery,
  };
}

async function handleResume(ctx: CommandContext, args: string): Promise<CommandResult> {
  const lines: string[] = [];
  const write: SessionLineWriter = (text = '') => lines.push(text);
  const output = (success: boolean): CommandResult => ({ success, output: lines.join('\n') });
  const ui = commandUICapabilities(ctx);
  const scope = parseSessionScopeArgs(args, ctx.cwd);
  const sessionRef = scope.query;
  const allScopedSessions = scope.allProjects
    ? listSessions()
    : listProjectSessions(scope.projectPath);
  const scopedSessions = filterSessionsWithRestorableHistory(allScopedSessions);

  if (!sessionRef) {
    const lastSession =
      scope.last && !scope.allProjects
        ? getLastSession(scope.projectPath, scopedSessions)
        : scopedSessions[0];
    if (!lastSession) {
      return {
        success: false,
        error:
          'No previous session found for this project. Use /session list --all to list all sessions.',
      };
    }

    if (scope.last || (scopedSessions.length === 1 && ctx.uiRenderer !== 'tui')) {
      return restoreSession(ctx, lastSession, true);
    }

    const picker = createSessionPicker(scope, scopedSessions, 'Pick a Session');

    if (ui.structuredPickers) {
      return { success: true, sessionPicker: picker };
    }

    const visibleSessions = scopedSessions.slice(0, 10);
    write();
    printSessionPicker(
      visibleSessions,
      {
        title: picker.title,
        showProject: picker.showProject,
        moreCount: Math.max(0, scopedSessions.length - visibleSessions.length),
      },
      write
    );
    write();
    return output(true);
  }

  const pickerIndex = parsePickerIndex(sessionRef, scopedSessions.length);
  if (pickerIndex !== null) {
    return restoreSession(ctx, scopedSessions[pickerIndex], false);
  }

  // Resume specific session
  const result = lookupSessionRefInSessions(sessionRef, allScopedSessions);

  if (result.status === 'ambiguous') {
    printSessionConflict(sessionRef, result.matches, write);
    return output(false);
  }

  if (result.status === 'not_found') {
    return {
      success: false,
      error: scope.allProjects
        ? `Session not found: ${sessionRef}. Use /session list --all to list sessions.`
        : `Session not found: ${sessionRef}. Use /session list, or /resume <id> --all.`,
    };
  }

  return restoreSession(ctx, result.session, false);
}

async function restoreSession(
  ctx: CommandContext,
  session: SessionMeta,
  isLast: boolean
): Promise<CommandResult> {
  // Validate and normalize every read-side projection before switching the
  // active runtime. A damaged target must never tear down the healthy session
  // the user is currently using.
  const restoredView = loadSessionRestoreBundle(session.id);
  const historyResult = restoredView.history;
  const history = historyResult.messages.map(message => structuredClone(message));
  const recoveryWarnings = historyResult.diagnostics.map(diagnostic => diagnostic.message);
  const transcriptMessages = restoredView.transcriptMessages;
  const transcriptDisplayCount =
    restoredView.resumeDisplay?.totalEntries ?? transcriptMessages.length;
  const transcriptWindow = createResumeTranscriptWindow(
    session.id,
    restoredView.resumeDisplay?.entries ?? transcriptMessages,
    restoredView.resumeDisplay?.totalEntries
  );
  const visibleTranscriptMessages =
    ctx.uiRenderer === 'web'
      ? Math.min(RESUME_TRANSCRIPT_WINDOW_MESSAGES, transcriptMessages.length)
      : ctx.replaceTranscript
        ? transcriptWindow.entries.length
        : 0;
  const transcriptTruncated =
    ctx.uiRenderer === 'web'
      ? transcriptMessages.length > RESUME_TRANSCRIPT_WINDOW_MESSAGES
      : ctx.replaceTranscript
        ? transcriptWindow.truncated
        : transcriptMessages.length > 0;
  const checkpoint = restoredView.checkpoint;
  const restoredHarnessState = restoredView.harnessState;
  let runtimeActivation = restoredView.runtimeActivation;
  if ((ctx.activateSessionRuntime || ctx.restoreSessionRuntime) && !runtimeActivation) {
    // A legacy target is cut over and verified while the healthy current
    // Runtime still owns the foreground. The same verified Store is then
    // handed to the replacement Runtime, so failure cannot tear down the
    // current Session and success cannot rescan the imported Thread.
    materializeLegacyThreadV1({ projectPath: session.projectPath, sessionId: session.id });
    runtimeActivation = openThreadSessionRuntimeActivationV1(session.projectPath, session.id);
    if (!runtimeActivation) {
      throw new Error(`Session ${session.id} did not produce a verified Thread activation.`);
    }
  }
  const selected = loadSessionMeta(session.id) ?? { ...session };

  // Notify runtime/TUI consumers only after the target view is validated.
  const resumeGeneratedAt = Date.now();
  const summary =
    checkpoint?.summary.text ?? (history.length > 0 ? generateHistorySummary(history) : '');
  const summaryGeneratedAt = checkpoint?.summary.generatedAt ?? resumeGeneratedAt;
  const summarySource = checkpoint?.summary.source ?? 'resume_heuristic';
  const summaryCoveredMessages =
    checkpoint?.summary.sourceMessageCount ?? restoredView.sourceMessageCount;
  if (ctx.activateSessionRuntime) {
    await ctx.activateSessionRuntime(selected, runtimeActivation, {
      conversationHistory: history,
      harnessState: restoredHarnessState,
    });
  } else {
    ctx.setSession?.(selected);
    if (restoredHarnessState) ctx.store.setState({ harnessState: restoredHarnessState });
    if (history.length > 0) ctx.store.setState({ conversationHistory: history });
    await ctx.restoreSessionRuntime?.(runtimeActivation);
  }

  // The runner needs the selected ID before it can acquire Thread ownership.
  // A rejected activation leaves the saved session's lifecycle and recent hint intact.
  const resumed = resumeSession(selected.id) ?? selected;
  Object.assign(selected, resumed);
  ctx.replaceTranscript?.(transcriptWindow.entries);
  if (ctx.onRestoreTranscriptHistory) {
    const source = restoredView.resumeDisplay?.historySource;
    const before = transcriptDisplayCount - transcriptWindow.entries.length;
    ctx.onRestoreTranscriptHistory(
      source && before !== source.before ? { ...source, before } : source
    );
  }
  if (history.length > 0) {
    const eventSummary = checkpoint?.summary.text ?? generateRestoredSessionEventSummary(history);
    ctx.sessionRestored?.({
      sessionId: resumed.id,
      projectPath: resumed.projectPath,
      model: resumed.model,
      restoredMessages: history.length,
      messageCount: resumed.messageCount,
      summary: eventSummary,
      summaryGeneratedAt,
      summarySource,
      summaryCoveredMessages,
      checkpointId: checkpoint?.checkpointId,
      transcriptMessages: transcriptDisplayCount,
      visibleTranscriptMessages,
      transcriptTruncated,
      ...(recoveryWarnings.length > 0 ? { warnings: recoveryWarnings } : {}),
    });
  } else {
    ctx.sessionRestored?.({
      sessionId: resumed.id,
      projectPath: resumed.projectPath,
      model: resumed.model,
      restoredMessages: 0,
      messageCount: resumed.messageCount,
      summaryGeneratedAt,
      summarySource,
      summaryCoveredMessages,
      checkpointId: checkpoint?.checkpointId,
      transcriptMessages: transcriptDisplayCount,
      visibleTranscriptMessages,
      transcriptTruncated,
      ...(recoveryWarnings.length > 0 ? { warnings: recoveryWarnings } : {}),
    });
  }

  // Emit the resume summary. In TUI (inline-surface) mode, route through the
  // command-output sink instead of raw console.log: a bare console.log writes
  // directly to stdout and desyncs the surface's cursor tracking, leaving the
  // live region mis-positioned (blank lower screen, content stuck at top).
  // Plain text is used so no raw ANSI escapes leak into the TUI frame.
  const bannerLines: string[] = [
    isLast ? 'Resuming last session' : `Resuming session ${resumed.id.slice(0, 8)}`,
    `  ID: ${resumed.id}`,
    `  Model: ${resumed.model}`,
    `  Project: ${resumed.projectPath}`,
    `  Started: ${new Date(resumed.startTime).toLocaleString()}`,
  ];
  if (history.length > 0) {
    bannerLines.push(`  Summary: ${summary}`);
    bannerLines.push(
      `  Generated: ${new Date(summaryGeneratedAt).toLocaleString()} (${checkpoint ? 'compact checkpoint' : 'generated on resume'})`
    );
    bannerLines.push(`  Covers: ${summaryCoveredMessages} source messages`);
    bannerLines.push(
      `✔ Restored ${history.length} model-context messages / ${transcriptDisplayCount} transcript messages`
    );
    if (transcriptTruncated) {
      bannerLines.push(
        visibleTranscriptMessages > 0
          ? `  Display: showing recent ${visibleTranscriptMessages}; older transcript remains durable`
          : '  Display: transcript omitted from non-interactive output; history remains durable'
      );
    }
  } else {
    bannerLines.push('  No messages in session');
  }
  for (const warning of recoveryWarnings) bannerLines.push(`⚠ ${warning}`);

  if (ctx.uiRenderer === 'tui') {
    if (!ctx.sessionRestored) {
      for (const line of bannerLines) ctx.writeLine?.(line);
    }
    return { success: true };
  }

  return {
    success: true,
    output: [
      '',
      HEADER(bannerLines[0]),
      ...bannerLines
        .slice(1)
        .map(line =>
          line.startsWith('✔') ? SUCCESS(line) : line.startsWith('⚠') ? WARN(line) : DIM(line)
        ),
      '',
    ].join('\n'),
  };
}

function handleSessionRename(ctx: CommandContext, args: string): CommandResult {
  const scope = parseSessionScopeArgs(args, ctx.cwd);
  const parts = scope.query.split(/\s+/).filter(Boolean);
  const ref = parts.shift();
  const newName = parts.join(' ').trim();

  if (!ref || !newName) {
    console.log(ERROR('Usage: /session rename <number|session-id|name> <new name>'));
    console.log(DIM('Run /session list first to see picker numbers for this project.'));
    console.log();
    return { success: false };
  }

  const scopedSessions = scope.allProjects
    ? listSessions()
    : listProjectSessions(scope.projectPath);
  const pickerIndex = parsePickerIndex(ref, scopedSessions.length);
  let session: SessionMeta | null = pickerIndex !== null ? scopedSessions[pickerIndex] : null;

  if (!session) {
    const result = lookupSessionRef(ref, scope.projectPath, { allProjects: scope.allProjects });
    if (result.status === 'ambiguous') {
      printSessionConflict(ref, result.matches);
      return { success: false };
    }
    if (result.status === 'not_found') {
      console.log(ERROR(`Session not found: ${ref}`));
      console.log(
        DIM(
          scope.allProjects
            ? 'Use /session list --all to list sessions'
            : 'Use /session list to list project sessions'
        )
      );
      console.log();
      return { success: false };
    }
    session = result.session;
  }

  return renameResolvedSession(ctx, session, newName, scopedSessions);
}

function handleCurrentSessionRename(ctx: CommandContext, args: string): CommandResult {
  const name = args.trim();
  if (!name) return { success: false, error: 'Usage: /rename <name>' };

  const session = ctx.getSession?.() ?? (ctx.sessionId ? loadSessionMeta(ctx.sessionId) : null);
  if (!session) {
    return { success: false, error: 'No current session. Use /new or /resume first.' };
  }

  return renameResolvedSession(ctx, session, name, listProjectSessions(session.projectPath));
}

function renameResolvedSession(
  ctx: CommandContext,
  session: SessionMeta,
  newName: string,
  scopedSessions: readonly SessionMeta[]
): CommandResult {
  const duplicate = scopedSessions.find(
    candidate => candidate.id !== session.id && candidate.name === newName
  );
  const renamed = renameSession(session.id, newName);
  if (!renamed) {
    return { success: false, error: 'Session not found: ' + session.id };
  }

  if (ctx.getSession?.()?.id === renamed.id) {
    ctx.setSession?.(renamed);
  }

  console.log();
  console.log(SUCCESS(`✔ Renamed session ${renamed.id.slice(0, 8)} to "${newName}"`));
  if (duplicate) {
    console.log(
      WARN(
        `  Name already exists on ${duplicate.id.slice(0, 8)}; /resume "${newName}" will be ambiguous.`
      )
    );
  }
  console.log();
  return { success: true };
}

/** Generate a brief summary of conversation history */
function truncateRedactedSummary(text: string, maxLength: number): string {
  const redacted = redactTraceText(text);
  if (redacted.length <= maxLength) return redacted;

  let truncated = redacted.slice(0, maxLength);
  for (const marker of ['[REDACTED_SECRET]']) {
    const markerStart = truncated.indexOf(marker.slice(0, 6));
    if (markerStart >= 0 && !truncated.includes(marker)) {
      truncated = `${truncated.slice(0, markerStart)}${marker}`;
      break;
    }
  }
  return `${truncated}...`;
}

function generateHistorySummary(messages: Message[]): string {
  const userMsgs = messages.filter(m => m.role === 'user' && m.content);
  const assistantMsgsWithTools = messages.filter(
    m => m.role === 'assistant' && m.tool_calls && m.tool_calls.length > 0
  );

  // Extract topics from first few user messages
  const topics = userMsgs.slice(0, 3).map(m => {
    return truncateRedactedSummary(m.content || '', 40);
  });

  // Extract tools used
  const toolsUsed = assistantMsgsWithTools.flatMap(
    m => m.tool_calls?.map(tc => tc.function.name) || []
  );
  const uniqueTools = [...new Set(toolsUsed)];

  // Build summary
  const parts: string[] = [];

  if (topics.length > 0) {
    parts.push(`Topics: ${topics.join('; ')}`);
  }

  if (uniqueTools.length > 0) {
    parts.push(`Tools: ${uniqueTools.join(', ')}`);
  }

  if (parts.length === 0) {
    return 'No significant activity';
  }

  return parts.join('. ');
}

function generateRestoredSessionEventSummary(messages: Message[]): string | undefined {
  const assistantMsgsWithTools = messages.filter(
    m => m.role === 'assistant' && m.tool_calls && m.tool_calls.length > 0
  );
  const toolsUsed = assistantMsgsWithTools.flatMap(
    m => m.tool_calls?.map(tc => tc.function.name) || []
  );
  const uniqueTools = [...new Set(toolsUsed)].slice(0, 8);

  if (uniqueTools.length === 0) return undefined;
  return `Tools: ${uniqueTools.join(', ')}`;
}

export {
  handleResume,
  handleSessions,
  handleSessionInfo,
  handleSessionRename,
  handleCompact,
  handleNewSession,
  handleForkSession,
  handleCurrentSessionRename,
};
