import { existsSync, readFileSync, readdirSync, statSync } from 'fs';
import { join } from 'path';
import {
  getConfigHome,
  getGlobalConfigPath,
  getLegacyProjectMemoryDir,
  getProjectArtifactsDir,
  getProjectCheckpointsDir,
  getProjectMemoryDir,
  getProjectSessionsDir,
  getMcpConfigPath,
} from './config-dir';
import { getConfigErrors, type OrionCodeCLIConfig } from './config';
import { resolveProviderCredential } from './model-client-pool';
import { createFirstPartyMcpAdapterV1, loadFirstPartyMcpConfigurationV1 } from '../runtime/mcp';
import { loadProjectInstructionFiles } from './project-instructions';
import { refreshProjectInstructions } from './prompt-context';
import { listProjectSessions, resolveProjectPath, type SessionMeta } from './session-storage';
import { createFilesystemSkillRootsV1 } from '../runtime/skills';
import type { Store } from '../framework/store';
import type { LLMService } from './llm';
import { getWarningState } from '../core/warn-dedup';
import { getAutoCompact } from './compact/auto-compact';
import type { CompactCoordinator } from './compact/coordinator';
import { resolveModelContext } from './model-context';
import { diagnoseProviderConfig, redactProviderSecrets } from './provider-diagnostics';

export type DoctorStatus = 'ok' | 'warn' | 'fail';

export interface DoctorCheck {
  id: string;
  status: DoctorStatus;
  label: string;
  summary: string;
  detail?: string;
}

export interface DoctorReport {
  generatedAt: string;
  cwd: string;
  projectPath: string;
  configHome: string;
  checks: DoctorCheck[];
  totals: Record<DoctorStatus, number>;
}

export interface DoctorContext {
  cwd: string;
  config: OrionCodeCLIConfig;
  store: Store;
  llm: LLMService | null;
  compactCoordinator?: CompactCoordinator;
  getSession?: () => SessionMeta | null;
}

function countStatuses(checks: DoctorCheck[]): Record<DoctorStatus, number> {
  return checks.reduce<Record<DoctorStatus, number>>(
    (totals, check) => {
      totals[check.status] += 1;
      return totals;
    },
    { ok: 0, warn: 0, fail: 0 }
  );
}

function summarizeMcpStatus(): DoctorCheck {
  const configPath = getMcpConfigPath();
  const hasConfig = existsSync(configPath);
  if (!hasConfig) {
    return {
      id: 'mcp',
      status: 'ok',
      label: 'MCP',
      summary: 'No MCP servers configured',
      detail: configPath,
    };
  }

  try {
    const adapter = createFirstPartyMcpAdapterV1({
      config: loadFirstPartyMcpConfigurationV1(configPath),
    });
    return {
      id: 'mcp',
      status: 'ok',
      label: 'MCP',
      summary: `${adapter.descriptors.length} configured, lazy activation enabled`,
      detail:
        adapter.descriptors.map(server => `${server.name}: dormant`).join('\n') ||
        'No enabled MCP servers configured',
    };
  } catch (error) {
    return {
      id: 'mcp',
      status: 'fail',
      label: 'MCP',
      summary: 'Invalid MCP configuration',
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

function formatTokenCount(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1000)}K`;
  return String(tokens);
}

function summarizeAutoCompact(ctx: DoctorContext): DoctorCheck {
  const modelId = ctx.llm?.getModel() ?? ctx.config.model;
  const modelContext = resolveModelContext(modelId);
  if (ctx.compactCoordinator) {
    ctx.compactCoordinator.configure({
      modelId,
      llm: ctx.llm,
      outputReserveTokens: ctx.llm?.getMaxTokens?.(),
    });
  }
  const stats = (ctx.compactCoordinator?.getAutomatic() ?? getAutoCompact({ modelId })).getStats();
  const sourceText =
    modelContext.source === 'fuzzy'
      ? `${modelContext.source}:${modelContext.matchedId}`
      : modelContext.source;

  return {
    id: 'auto-compact',
    status: modelContext.source === 'default' ? 'warn' : 'ok',
    label: 'Auto Compact',
    summary: `${stats.enabled ? 'enabled' : 'disabled'}, ${formatTokenCount(modelContext.contextWindow)} context, predict ${Math.round(stats.predictiveCompactThreshold * 100)}%, hard ${Math.round(stats.threshold * 100)}%`,
    detail: [
      `model=${modelId}`,
      `source=${sourceText}`,
      `lastTokenCount=${stats.lastTokenCount}`,
      `ctxPercent=${stats.ctxPercent}%`,
      `preCompactArmed=${stats.preCompactArmed}`,
      `compactCount=${stats.compactCount}`,
      `lastCompactMode=${stats.lastCompactMode ?? 'none'}`,
      ...(stats.backgroundCompact
        ? [
            `backgroundCompact=${stats.backgroundCompact.state}${stats.backgroundCompact.reason ? ` (${stats.backgroundCompact.reason})` : ''}`,
            `backgroundElapsedMs=${stats.backgroundCompact.elapsedMs}`,
            `backgroundSummaryAttempts=${stats.backgroundCompact.summaryAttempts ?? 0}`,
            ...(stats.backgroundCompact.promptTokens === undefined
              ? []
              : [
                  `backgroundPromptTokens=${stats.backgroundCompact.promptTokens}`,
                  `backgroundCompletionTokens=${stats.backgroundCompact.completionTokens}`,
                ]),
          ]
        : []),
    ].join('\n'),
  };
}

function summarizeSkills(ctx: DoctorContext): DoctorCheck {
  const roots = createFilesystemSkillRootsV1({
    cwd: ctx.cwd,
    configuredPaths: ctx.config.skills?.paths,
  });
  const available = roots.filter(root => existsSync(root.path));
  return {
    id: 'skills',
    status: 'ok',
    label: 'Skills',
    summary: `${available.length}/${roots.length} roots available, lazy definition loading enabled`,
    detail: roots
      .map(root => `${root.sourceScope}: ${existsSync(root.path) ? 'available' : 'absent'}`)
      .join('\n'),
  };
}

function summarizeProjectInstructions(ctx: DoctorContext): DoctorCheck {
  const files = loadProjectInstructionFiles(ctx.cwd);
  refreshProjectInstructions(ctx.store, ctx.cwd);
  const promptChars = ctx.store.getSnapshot().projectInstructionsContent.length;

  return {
    id: 'project-instructions',
    status: files.length > 0 ? 'ok' : 'warn',
    label: 'Project Rules',
    summary:
      files.length > 0
        ? `${files.length} files, ${promptChars} prompt chars`
        : 'No AGENTS.md / CLAUDE.md / .orion-code instructions found',
    detail:
      files.map(file => `${file.path}${file.truncated ? ' (truncated)' : ''}`).join('\n') ||
      undefined,
  };
}

function summarizeSessions(ctx: DoctorContext, projectPath: string): DoctorCheck {
  const active = ctx.getSession?.() ?? null;
  const sessions = listProjectSessions(projectPath, 20);
  return {
    id: 'sessions',
    status: active || sessions.length > 0 ? 'ok' : 'warn',
    label: 'Sessions',
    summary: active
      ? `Active ${active.id.slice(0, 8)}, ${sessions.length} recent project sessions`
      : `${sessions.length} recent project sessions, no active session`,
    detail:
      sessions
        .slice(0, 5)
        .map(
          session =>
            `${session.id.slice(0, 8)} ${session.name || session.taskSummary || '(untitled)'} ${session.messageCount ?? 0} msgs`
        )
        .join('\n') || undefined,
  };
}

function summarizeGoalSidecars(projectPath: string): DoctorCheck {
  const sessionsDir = getProjectSessionsDir(projectPath);
  if (!existsSync(sessionsDir)) {
    return {
      id: 'goal-sidecars',
      status: 'ok',
      label: 'Goal Sidecars',
      summary: 'No Goal sidecars',
      detail: 'Read-only check; no files changed.',
    };
  }

  const sessions = new Map(listProjectSessions(projectPath).map(session => [session.id, session]));
  const entries = readdirSync(sessionsDir);
  const goalFiles = entries.filter(entry => entry.endsWith('.goal.json'));
  const deletionFenceFiles = entries.filter(entry => entry.endsWith('.goal.json.deleted'));
  const staleTemps = entries.filter(entry => entry.includes('.goal.json.tmp-'));
  let corrupt = 0;
  let orphan = 0;
  let mismatched = 0;
  let validDeletionFences = 0;
  let invalidDeletionFences = 0;
  let liveFenceCollisions = 0;
  const detail: string[] = [];

  for (const entry of deletionFenceFiles) {
    const sessionId = entry.slice(0, -'.goal.json.deleted'.length);
    const hasLiveSidecar = entries.includes(`${sessionId}.goal.json`);
    if (hasLiveSidecar) liveFenceCollisions++;

    try {
      const parsed = JSON.parse(readFileSync(join(sessionsDir, entry), 'utf8')) as Record<
        string,
        unknown
      >;
      const valid =
        parsed.sessionId === sessionId &&
        typeof parsed.goalId === 'string' &&
        parsed.goalId.trim().length > 0 &&
        typeof parsed.revision === 'number' &&
        Number.isSafeInteger(parsed.revision) &&
        parsed.revision >= 0;
      if (valid) {
        validDeletionFences++;
        detail.push(`deletion fence=${entry}${hasLiveSidecar ? ' (live/fence collision)' : ''}`);
      } else {
        invalidDeletionFences++;
        detail.push(
          `invalid deletion fence=${entry}${hasLiveSidecar ? ' (live/fence collision)' : ''}`
        );
      }
    } catch {
      invalidDeletionFences++;
      detail.push(
        `invalid deletion fence=${entry}${hasLiveSidecar ? ' (live/fence collision)' : ''}`
      );
    }
  }

  for (const entry of goalFiles) {
    const sessionId = entry.slice(0, -'.goal.json'.length);
    const session = sessions.get(sessionId);
    if (!session) {
      orphan++;
      detail.push(`orphan=${entry}`);
    }
    try {
      const parsed = JSON.parse(readFileSync(join(sessionsDir, entry), 'utf8')) as Record<
        string,
        unknown
      >;
      const valid =
        parsed.version === 1 &&
        typeof parsed.goalId === 'string' &&
        parsed.goalId.length > 0 &&
        parsed.sessionId === sessionId &&
        typeof parsed.objective === 'string' &&
        parsed.objective.trim().length > 0 &&
        typeof parsed.revision === 'number';
      if (!valid) {
        corrupt++;
        detail.push(`corrupt=${entry}`);
      } else if (session?.activeGoalId && session.activeGoalId !== parsed.goalId) {
        mismatched++;
        detail.push(`metadata mismatch=${entry}`);
      }
    } catch {
      corrupt++;
      detail.push(`corrupt=${entry}`);
    }
  }

  for (const entry of staleTemps.slice(0, 10)) detail.push(`stale temp=${entry}`);
  const warnings =
    corrupt +
    orphan +
    mismatched +
    staleTemps.length +
    validDeletionFences +
    invalidDeletionFences +
    liveFenceCollisions;
  const safetyDetail: string[] = [];
  if (deletionFenceFiles.length > 0) {
    safetyDetail.push(
      'Rollback safety: Goal writes with v0.1.1 are NO-GO while any deletion fence exists; v0.1.1 does not understand deletion fences. Inspect and reconcile with a fence-aware Orion build before rollback.'
    );
  }
  if (invalidDeletionFences > 0) {
    safetyDetail.push(
      'Recovery: invalid deletion fences require manual inspection with a fence-aware Orion build; do not delete or rewrite them automatically.'
    );
  }
  if (liveFenceCollisions > 0) {
    safetyDetail.push(
      'Recovery: a live Goal sidecar and deletion fence coexist for the same session; treat this as possible stale-writer resurrection and do not choose either file automatically.'
    );
  }
  if (warnings > 0) {
    detail.push('Recovery: inspect the listed files; /doctor never deletes or rewrites Goal data.');
  } else {
    detail.push('Read-only check; no files changed.');
  }
  return {
    id: 'goal-sidecars',
    status: warnings > 0 ? 'warn' : 'ok',
    label: 'Goal Sidecars',
    summary: `${goalFiles.length} sidecars, ${corrupt} corrupt, ${orphan} orphan, ${mismatched} metadata mismatch, ${deletionFenceFiles.length} deletion fence (${validDeletionFences} valid, ${invalidDeletionFences} invalid), ${liveFenceCollisions} live/fence collision, ${staleTemps.length} stale temp`,
    detail: [...safetyDetail, ...detail].slice(0, 25).join('\n'),
  };
}

function summarizeHarness(ctx: DoctorContext): DoctorCheck {
  const harnessState = ctx.store.getSnapshot().harnessState;
  const objective = harnessState?.rootObjective || harnessState?.contract?.objective;
  const epoch = harnessState?.taskEpoch;
  return {
    id: 'harness',
    status: objective || harnessState?.capsule ? 'ok' : 'warn',
    label: 'Harness',
    summary: objective ? `epoch ${epoch ?? 0}: ${objective}` : 'No active objective captured yet',
    detail: harnessState?.capsule?.nextAction
      ? `Next: ${harnessState.capsule.nextAction}`
      : undefined,
  };
}

function summarizeArtifacts(projectPath: string): DoctorCheck {
  const artifactDir = getProjectArtifactsDir(projectPath);
  if (!existsSync(artifactDir)) {
    return { id: 'artifacts', status: 'ok', label: 'Artifacts', summary: 'No artifacts directory' };
  }
  const entries = readdirSync(artifactDir);
  let totalBytes = 0;
  for (const entry of entries) {
    try {
      totalBytes += statSync(join(artifactDir, entry)).size;
    } catch {
      /* skip */
    }
  }
  const status = entries.length > 100 || totalBytes > 50_000_000 ? 'warn' : 'ok';
  return {
    id: 'artifacts',
    status,
    label: 'Artifacts',
    summary: `${entries.length} files, ${(totalBytes / 1024).toFixed(0)}KB`,
    detail: status === 'warn' ? 'Consider running cleanupArtifacts()' : undefined,
  };
}

function dirStats(dir: string): { files: number; bytes: number } {
  if (!existsSync(dir)) return { files: 0, bytes: 0 };
  let files = 0;
  let bytes = 0;
  const visit = (current: string) => {
    for (const entry of readdirSync(current)) {
      const fullPath = join(current, entry);
      try {
        const stat = statSync(fullPath);
        if (stat.isDirectory()) {
          visit(fullPath);
        } else {
          files++;
          bytes += stat.size;
        }
      } catch {
        // ignore unreadable paths
      }
    }
  };
  visit(dir);
  return { files, bytes };
}

function countInvalidHarnessSidecars(projectPath: string): number {
  const sessionsDir = getProjectSessionsDir(projectPath);
  if (!existsSync(sessionsDir)) return 0;
  let invalid = 0;
  for (const entry of readdirSync(sessionsDir)) {
    if (!entry.endsWith('.harness.json')) continue;
    try {
      const content = readFileSync(join(sessionsDir, entry), 'utf8');
      const parsed = JSON.parse(content);
      if (parsed?.version !== 2 || !parsed.state) invalid++;
    } catch {
      invalid++;
    }
  }
  return invalid;
}

function summarizeStorageLayout(projectPath: string): DoctorCheck {
  const canonicalMemory = getProjectMemoryDir(projectPath);
  const legacyMemory = getLegacyProjectMemoryDir(projectPath);
  const artifacts = getProjectArtifactsDir(projectPath);
  const checkpoints = getProjectCheckpointsDir(projectPath);
  const legacyArtifacts = join(getProjectSessionsDir(projectPath), '_artifacts');
  const legacyCheckpoints = join(getProjectSessionsDir(projectPath), '_checkpoints');

  const canonicalMemoryStats = dirStats(canonicalMemory);
  const legacyMemoryStats = dirStats(legacyMemory);
  const artifactStats = dirStats(artifacts);
  const checkpointStats = dirStats(checkpoints);
  const legacyArtifactStats = dirStats(legacyArtifacts);
  const legacyCheckpointStats = dirStats(legacyCheckpoints);
  const invalidHarness = countInvalidHarnessSidecars(projectPath);

  const hasLegacy =
    legacyMemoryStats.files > 0 || legacyArtifactStats.files > 0 || legacyCheckpointStats.files > 0;
  const largeStorage =
    artifactStats.bytes +
      legacyArtifactStats.bytes +
      checkpointStats.bytes +
      legacyCheckpointStats.bytes >
    100_000_000;
  const status: DoctorStatus = invalidHarness > 0 || hasLegacy || largeStorage ? 'warn' : 'ok';

  return {
    id: 'storage-layout',
    status,
    label: 'Storage Layout',
    summary: `${canonicalMemoryStats.files} memory, ${artifactStats.files + legacyArtifactStats.files} artifacts, ${checkpointStats.files + legacyCheckpointStats.files} checkpoint files`,
    detail: [
      `memory=${canonicalMemory}`,
      legacyMemoryStats.files > 0
        ? `legacy memory=${legacyMemory} (${legacyMemoryStats.files} files)`
        : '',
      `artifacts=${artifactStats.files} files ${(artifactStats.bytes / 1024).toFixed(0)}KB`,
      legacyArtifactStats.files > 0
        ? `legacy artifacts=${legacyArtifactStats.files} files ${(legacyArtifactStats.bytes / 1024).toFixed(0)}KB`
        : '',
      `checkpoints=${checkpointStats.files} files ${(checkpointStats.bytes / 1024).toFixed(0)}KB`,
      legacyCheckpointStats.files > 0
        ? `legacy checkpoints=${legacyCheckpointStats.files} files ${(legacyCheckpointStats.bytes / 1024).toFixed(0)}KB`
        : '',
      invalidHarness > 0 ? `invalid harness sidecars=${invalidHarness}` : '',
    ]
      .filter(Boolean)
      .join('\n'),
  };
}

function summarizePromptCache(ctx: DoctorContext): DoctorCheck {
  const snapshot = ctx.store.getSnapshot();
  const history = snapshot.conversationHistory;
  const hasCacheMarked = history.some(m => m.role === 'system' && m.cacheControl);
  return {
    id: 'prompt-cache',
    status: hasCacheMarked ? 'ok' : 'warn',
    label: 'Prompt Cache',
    summary: hasCacheMarked
      ? 'Static system prefix marked for caching'
      : 'No cache-marked messages yet (starts on first turn)',
  };
}

function summarizeWarningDedup(): DoctorCheck {
  const state = getWarningState();
  if (state.size === 0) {
    return {
      id: 'warn-dedup',
      status: 'ok',
      label: 'Warning Dedup',
      summary: 'No warnings recorded',
    };
  }
  let suppressed = 0;
  for (const [, wc] of state) {
    if (wc.count > 1) suppressed += wc.count - 1;
  }
  const status = suppressed > 10 ? 'warn' : 'ok';
  return {
    id: 'warn-dedup',
    status,
    label: 'Warning Dedup',
    summary: `${state.size} unique warnings, ${suppressed} duplicates suppressed`,
    detail:
      suppressed > 0
        ? [...state.values()].map(wc => `[x${wc.count}] ${wc.message}`).join('\n')
        : undefined,
  };
}

function summarizeProviderConfig(ctx: DoctorContext): DoctorCheck {
  // v0.4: resolve the active model's provider from the registry, not the
  // retired top-level apiKey/apiBaseUrl fields, so custom providers show their
  // real endpoint instead of "unknown / default endpoint".
  const registry = ctx.config.modelRegistry;
  const selector = ctx.store.getSnapshot().currentModel;
  const activeModel = ctx.llm?.getModel() ?? selector;
  const profile =
    registry?.profiles.get(selector) ??
    registry?.enabledProfiles.find(item => item.id === activeModel || item.model === activeModel);
  const provider = profile ? registry?.providers.get(profile.provider) : undefined;
  const credential = resolveProviderCredential(provider?.apiKey ?? ctx.config.apiKey);
  const diagnostic = diagnoseProviderConfig({
    apiKey: credential.apiKey,
    baseUrl: ctx.config.apiBaseUrl || provider?.baseUrl,
    fallbackModel: ctx.config.fallbackModel,
    model: activeModel,
    provider: profile?.provider ?? provider?.id,
    ...(profile
      ? {
          effectiveLimits: {
            contextWindow: profile.resolvedContextWindow,
            maxOutputTokens: profile.resolvedMaxOutputTokens,
            source: `${profile.contextSource}/${profile.outputSource}`,
          },
        }
      : {}),
  });

  return {
    id: 'provider-config',
    status: diagnostic.status,
    label: 'Provider Config',
    summary: diagnostic.summary,
    detail: [...diagnostic.detail, ...(credential.error ? [credential.error] : [])].join('\n'),
  };
}

/**
 * v0.4.0 — detect injected proxy env that hijacks provider requests.
 * WorkBuddy/Conductor sessions inject HTTP(S)_PROXY; Node's fetch/undici honors
 * them by default, so a healthy provider appears to fail before TLS. Report a
 * warn with the remediation command, never echoing credentials in proxy URLs.
 */
function summarizeProxyEnvironment(): DoctorCheck {
  const names = [
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'ALL_PROXY',
    'http_proxy',
    'https_proxy',
    'all_proxy',
  ];
  const present = names.filter(name => {
    const value = process.env[name]?.trim() ?? '';
    return value.length > 0 && !/^(direct|none|off)$/i.test(value);
  });
  if (present.length === 0) {
    return {
      id: 'proxy-environment',
      status: 'ok',
      label: 'Proxy Environment',
      summary: 'No proxy environment variables set',
    };
  }
  return {
    id: 'proxy-environment',
    status: 'warn',
    label: 'Proxy Environment',
    summary: `${present.length} proxy variable(s) set — provider requests may be hijacked`,
    detail: [
      `set: ${present.join(', ')} (values redacted)`,
      'If provider requests fail before TLS (ECONNRESET / socket hang up), retry with:',
      '  env -u HTTP_PROXY -u HTTPS_PROXY -u ALL_PROXY -u http_proxy -u https_proxy -u all_proxy orion',
      'Or set NO_PROXY to include the provider host.',
    ].join('\n'),
  };
}

export function collectDoctorReport(ctx: DoctorContext): DoctorReport {
  const projectPath = resolveProjectPath(ctx.cwd);
  const snapshot = ctx.store.getSnapshot();
  const tools = snapshot.tools;
  const staticTools = tools.filter(tool => !tool.name.startsWith('mcp__')).length;
  const mcpTools = tools.length - staticTools;
  const configError = getConfigErrors(ctx.config)[0];

  const checks: DoctorCheck[] = [
    {
      id: 'config',
      status: configError ? 'fail' : 'ok',
      label: 'Config',
      summary: configError ?? `API key present, model ${ctx.config.model}`,
      detail: `config=${getGlobalConfigPath()}\nbaseUrl=${redactProviderSecrets(ctx.config.apiBaseUrl || '(default OpenAI-compatible endpoint)')}`,
    },
    {
      id: 'llm',
      status: ctx.llm && !configError ? 'ok' : 'fail',
      label: 'LLM',
      summary: ctx.llm ? `Initialized ${ctx.llm.getModel()}` : 'LLM service is not initialized',
    },
    summarizeProviderConfig(ctx),
    summarizeProxyEnvironment(),
    summarizeAutoCompact(ctx),
    {
      id: 'permissions',
      status: 'ok',
      label: 'Permissions',
      summary: 'All registered tools are enabled by default',
      detail: 'Built-in tool checks and workspace containment apply during execution.',
    },
    {
      id: 'tools',
      status: tools.length > 0 ? 'ok' : 'fail',
      label: 'Tools',
      summary: `${tools.length} available (${staticTools} built-in, ${mcpTools} MCP)`,
    },
    summarizeMcpStatus(),
    summarizeSkills(ctx),
    summarizeProjectInstructions(ctx),
    summarizeSessions(ctx, projectPath),
    summarizeGoalSidecars(projectPath),
    summarizeHarness(ctx),
    summarizeArtifacts(projectPath),
    summarizeStorageLayout(projectPath),
    summarizePromptCache(ctx),
    summarizeWarningDedup(),
    {
      id: 'context-size',
      status:
        snapshot.projectInstructionsContent.length > 120_000 ||
        snapshot.skillsContent.length > 120_000
          ? 'warn'
          : 'ok',
      label: 'Context Size',
      summary: `project rules ${snapshot.projectInstructionsContent.length} chars, skills index ${snapshot.skillsContent.length} chars, memory ${snapshot.memoryContent.length} chars`,
    },
  ];

  return {
    generatedAt: new Date().toISOString(),
    cwd: ctx.cwd,
    projectPath,
    configHome: getConfigHome(),
    checks,
    totals: countStatuses(checks),
  };
}

export function hasDoctorFailures(report: DoctorReport): boolean {
  return report.totals.fail > 0;
}

export function formatDoctorReport(report: DoctorReport): string {
  const lines: string[] = [
    'Orion Code Doctor',
    '─'.repeat(40),
    `Generated  ${report.generatedAt}`,
    `Project    ${report.projectPath}`,
    `CWD        ${report.cwd}`,
    `Config     ${report.configHome}`,
    '',
    `Summary    ${report.totals.ok} ok, ${report.totals.warn} warn, ${report.totals.fail} fail`,
    '',
  ];

  const statusIcon: Record<DoctorStatus, string> = {
    ok: '✓',
    warn: '!',
    fail: '✗',
  };

  for (const check of report.checks) {
    lines.push(`${statusIcon[check.status]} ${check.label}: ${check.summary}`);
    if (check.detail) {
      for (const line of check.detail.split('\n')) {
        lines.push(`  ${line}`);
      }
    }
  }

  return lines.join('\n');
}
