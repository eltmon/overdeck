import { exec, execFile } from 'node:child_process';
import { timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { Effect } from 'effect';
import { HttpServerRequest } from 'effect/unstable/http';
import { EFFORT_LEVELS, isEffortLevel, type AgentStatus, type EffortLevel } from '@overdeck/contracts';

import { jsonResponse } from '../../http-helpers.js';
import { getHeaderFromMap } from '../origin-validation.js';
import { resolveRequestCredential } from '../dashboard-auth.js';
import { agentTokenIdentity, NOT_SELF, tokenSpeaksFor } from '../self-or-internal.js';
import { getOverdeckHome } from '../../../../lib/paths.js';
import { normalizeModelOverride } from '../../../../lib/model-validation.js';
import { buildHostOverrideConfirmation } from '../../../../lib/agents/host-override.js';
import { claudeSessionTranscriptExists } from '../../../../lib/runtimes/storage/claude-code.js';
import { resolvePrimaryWorkspaceRepoDir } from '../../../../lib/project-repos.js';
import { readWorkspaceGitStatus } from '../../services/workspace-status-reader.js';
import {
  appendAgentLifecycleLog,
  launchPanCommandDetached,
  type DetachedPanCommandDependencies,
} from '../../../../lib/composer-commands/detached.js';
import {
  getAgentDir,
  getLatestSessionId,
  normalizeAgentId,
  type AgentRuntimeState,
  type AgentState,
} from '../../../../lib/agents.js';
import { resolveProjectFromIssueSync } from '../../../../lib/projects.js';
import { getGitHubConfig } from '../../services/tracker-config.js';
import { recordFeatureRegistryLifecycle } from '../../../../lib/registry/feature-registry-population.js';
import {
  getClaudeProjectDir,
  getAgentWorkspace,
  getAgentJsonlPath,
  getPendingQuestions,
  getAgentPendingQuestions,
} from '../../../../lib/agent-enrichment.js';
import type { WorkAgentLifecycleState, WorkAgentRecommendedAction } from '../../../../lib/work-agent-lifecycle.js';
import { hasCompletionMarkerForAgent } from '../../../../lib/agents/supervisor-channels.js';
import { emitActivityEntry } from '../../../../lib/activity-logger.js';
import { getResourceConfig, type HealthLeakedSpecialist, type SystemHealthSnapshot } from '../../services/system-health-service.js';
import { classifyMemoryPressure } from '../../../../lib/cloister/memory-governor.js';
import type { UnknownMemoryEvidence } from '../../services/unknown-memory-start.js';
import type { CpuPressureVerdict } from '../../../../lib/cloister/cpu-pressure.js';
import { capturePane } from '../../../../lib/tmux.js';
import type { RuntimeName } from '../../../../lib/runtimes/types.js';
import { FLYWHEEL_STARTED_BY, normalizeFlywheelRunId } from '../../../../lib/agents/provenance.js';
import { SPAWN_GUARDRAIL_WARNING_KINDS, type SpawnGuardrailWarningKind } from '../../../../lib/agents/spawn-guardrail-kinds.js';

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

type StartAgentPhase = 'stackHealthGate' | 'guardrails' | 'spawn';

/**
 * PAN-3022: resolve the model a work spawn should use before role/tier
 * resolution. A trimmed non-empty body model always wins (the operator's
 * explicit choice for this request); otherwise fall back to the work model
 * carried on a consent-bearing spawn's auto-start consent record, if any.
 * Pure and synchronous so callers can reuse it without an Effect context.
 */
export function resolveWorkSpawnRequestedModel(bodyModel: unknown, consentWorkModel: string | undefined): string | undefined {
  const trimmedBodyModel = typeof bodyModel === 'string' && bodyModel.trim() ? bodyModel.trim() : undefined;
  return trimmedBodyModel ?? consentWorkModel;
}

export function buildPanStartArgs(input: {
  issueId: string;
  /**
   * Explicit operator-chosen model only — either a body model or, on a
   * consent-bearing spawn, the model carried on the auto-start consent
   * (resolveWorkSpawnRequestedModel, PAN-3022). When omitted, no `--model` is
   * emitted and `pan start` resolves staffing itself (tier table / issue
   * override / role default). Forwarding a resolved default here made
   * `pan start` treat it as an explicit override — skipping tier resolution
   * and stamping it as the durable per-issue `record.workModel` (PAN-3857).
   */
  model?: string | null;
  harness?: RuntimeName | null;
  /** Explicit operator-chosen effort only — never a resolved default (PAN-4256, same rule as model above). */
  effort?: EffortLevel | null;
  allowHost?: boolean;
  offBook?: boolean;
  /** PAN-4683: a consent-bearing spawn whose planning request asked for a remote workspace. */
  location?: 'local' | 'remote';
}): string[] {
  return [
    'start',
    input.issueId,
    input.location === 'remote' ? '--remote' : '--local',
    ...(input.model ? ['--model', input.model] : []),
    ...(input.harness ? ['--harness', input.harness] : []),
    ...(input.effort ? ['--effort', input.effort] : []),
    ...(input.allowHost ? ['--host', '--yes'] : []),
    ...(input.offBook ? ['--off-book'] : []),
  ];
}

/**
 * Parses an explicit effort override from a request body. Blank/absent
 * values resolve to undefined so `pan start` falls back to role/tier
 * resolution; anything else must be a canonical effort level (PAN-4256).
 */
export function parseAgentEffortOverride(value: unknown): EffortLevel | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (!isEffortLevel(value)) {
    throw new Error(`Invalid effort "${value}"; expected one of ${EFFORT_LEVELS.join(', ')}`);
  }
  return value;
}

export interface AgentRestartBody {
  model?: string;
  harness?: RuntimeName;
  effort?: EffortLevel;
  graceful: boolean;
  message?: string;
  force: boolean;
}

/**
 * Today's `/api/agents/:id/restart` body destructure plus model/effort
 * validation, consolidated so the route can replace both with one parse
 * call (PAN-4256).
 */
export function parseAgentRestartBody(body: unknown): { ok: true; value: AgentRestartBody } | { ok: false; error: string } {
  const { model, harness, graceful = true, message, force = false, effort } = body as {
    model?: string;
    harness?: RuntimeName;
    graceful?: boolean;
    message?: string;
    force?: boolean;
    effort?: unknown;
  };
  let restartModel: string | undefined;
  let restartEffort: EffortLevel | undefined;
  try {
    restartModel = normalizeModelOverride(model);
    restartEffort = parseAgentEffortOverride(effort);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  return { ok: true, value: { model: restartModel, harness, effort: restartEffort, graceful, message, force } };
}

/**
 * PAN-1985: detached-spawn helper for `pan <args>`, shared between the
 * standard work-spawn route and the restart-fresh route. The neutral launcher
 * owns process/log lifecycle; this route-compatible wrapper preserves the
 * original behavior by waiting for a successful child exit.
 */
const INTERNAL_STARTED_BY_TOKENS = new Set([
  'operator:cli:pan-start',
  'operator:cli:pan-plan',
  'planning-auto-handoff',
  'orphan-proposed-reconciler',
  'workspace-rebuild-recovery',
  'resume-agent',
  FLYWHEEL_STARTED_BY,
]);

export function resolveRequestedStartedBy(value: unknown, internalRequest = false): string {
  if (!internalRequest) return 'operator:dashboard';
  const token = typeof value === 'string' ? value.trim() : '';
  const flywheelRunId = token.startsWith('flywheel:') ? normalizeFlywheelRunId(token.slice('flywheel:'.length)) : undefined;
  if (flywheelRunId) return `flywheel:${flywheelRunId}`;
  if (!INTERNAL_STARTED_BY_TOKENS.has(token)) throw new Error('Invalid internal startedBy provenance token.');
  return token;
}

export async function isInternalAgentRequest(request: HttpServerRequest.HttpServerRequest): Promise<boolean> {
  const expected = await readInternalTokenForRequest();
  if (!expected) return false;
  const provided = getHeaderFromMap(request.headers as Record<string, string | string[] | undefined>, INTERNAL_TOKEN_HEADER);
  return constantTimeTokenEqual(provided, expected);
}

export async function spawnPanCommandDetached(input: {
  agentSessionName: string;
  issueId: string;
  role: string;
  workspacePath: string;
  args: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}, dependencies: DetachedPanCommandDependencies = {}): Promise<string> {
  const launch = await launchPanCommandDetached(input, dependencies);
  await launch.completion;
  return launch.activityId;
}
type StartAgentPhaseStatus = 'start' | 'success' | 'failure' | 'skipped';

function emitStartAgentPhase(
  issueId: string,
  phase: StartAgentPhase,
  status: StartAgentPhaseStatus,
  reason: string,
  details: Record<string, unknown> = {},
): void {
  const timestamp = new Date().toISOString();
  emitActivityEntry({
    source: 'start-agent',
    level: status === 'failure' ? 'error' : status === 'skipped' ? 'warn' : 'info',
    audience: 'diagnostic',
    message: `start-agent.phase=${phase}`,
    issueId: issueId.toUpperCase(),
    details: JSON.stringify({ issueId: issueId.toUpperCase(), timestamp, phase, status, reason, ...details }),
  });
}

const INTERNAL_TOKEN_HEADER = 'x-overdeck-internal-token';

function constantTimeTokenEqual(provided: string | undefined, expected: string): boolean {
  if (!provided) return false;
  const providedBuffer = Buffer.from(provided, 'utf8');
  const expectedBuffer = Buffer.from(expected, 'utf8');
  if (providedBuffer.length !== expectedBuffer.length) {
    return false;
  }
  return timingSafeEqual(providedBuffer, expectedBuffer);
}

async function readInternalTokenForRequest(): Promise<string | null> {
  try {
    const token = (await readFile(join(getOverdeckHome(), 'internal-token'), 'utf8')).trim();
    if (token.length > 0) return token;
  } catch {
    // no file: fall back to env
  }
  const fromEnv = process.env.OVERDECK_INTERNAL_TOKEN;
  return fromEnv && fromEnv.length > 0 ? fromEnv : null;
}

/**
 * The internal token, or (PAN-5754 D-16) an agent token speaking for `subjectAgentId` itself —
 * an isolated agent's hooks hold no internal token. `null` subject: internal token only.
 */
export async function validateAgentRuntimeEventAuth(
  request: HttpServerRequest.HttpServerRequest,
  subjectAgentId: string | null = null,
) {
  const expected = await readInternalTokenForRequest();
  const provided = getHeaderFromMap(request.headers as Record<string, string | string[] | undefined>, INTERNAL_TOKEN_HEADER);
  if (expected && constantTimeTokenEqual(provided, expected)) return { ok: true as const };

  const token = agentTokenIdentity(resolveRequestCredential(request));
  if (token !== null) {
    if (subjectAgentId !== null && tokenSpeaksFor(token, subjectAgentId)) return { ok: true as const };
    return { ok: false as const, response: jsonResponse({ success: false, ...NOT_SELF }, { status: 403 }) };
  }
  if (!expected) {
    return {
      ok: false as const,
      response: jsonResponse({ success: false, error: 'internal token not configured' }, { status: 503 }),
    };
  }
  return {
    ok: false as const,
    response: jsonResponse({ success: false, error: 'forbidden' }, { status: 403 }),
  };
}

function updateRegistryForAgentStart(issueId: string, workspacePath: string, agentId: string): void {
  void recordFeatureRegistryLifecycle({
    issueId,
    workspacePath,
    agentId,
    status: 'active',
  });
}


// ─── Shared IssueDataService singleton ───────────────────────────────────────

function getIssueDataService(): import('../../services/issue-data-service.js').IssueDataService {
  const { getSharedIssueService } = require('../../services/issue-service-singleton.js');
  return getSharedIssueService();
}

// ─── Cache ────────────────────────────────────────────────────────────────────

const AGENTS_CACHE_TTL_MS = 5000;
export const agentsCache: { data: unknown[] | null; timestamp: number; inFlight: Promise<unknown[]> | null } = {
  data: null,
  timestamp: 0,
  inFlight: null,
};

/** Invalidate the agents cache so the next request re-reads all agent state. */
export function invalidateAgentsCache(): void {
  agentsCache.data = null;
  agentsCache.timestamp = 0;
  agentsCache.inFlight = null;
}

// ─── Local helpers ────────────────────────────────────────────────────────────

// Read the request body as unknown JSON
const readJsonBody = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const text = yield* request.text;
  try {
    return text ? (JSON.parse(text) ?? {}) : {};
  } catch {
    return {};
  }
});

function toAgentStatusPayload(status: AgentState['status'] | undefined): AgentStatus {
  return status === 'starting' || status === 'running' || status === 'stopped' || status === 'error'
    ? status
    : 'unknown';
}

function buildAgentControlEventPayload(state: AgentState, previousStatus: AgentStatus | undefined, hasLiveTmuxSession: boolean) {
  return {
    agentId: state.id,
    issueId: state.issueId,
    status: toAgentStatusPayload(state.status),
    previousStatus,
    hasLivePane: hasLiveTmuxSession,
    // Deprecated alias of `hasLivePane` (#4105).
    hasLiveTmuxSession,
    stoppedByUser: state.stoppedByUser === true,
    paused: state.paused === true,
    pausedReason: state.pausedReason ?? null,
    pausedAt: state.pausedAt ?? null,
    troubled: state.troubled === true,
    troubledAt: state.troubledAt ?? null,
    consecutiveFailures: state.consecutiveFailures ?? 0,
    firstFailureInRunAt: state.firstFailureInRunAt ?? null,
    lastFailureAt: state.lastFailureAt ?? null,
    lastFailureReason: state.lastFailureReason ?? null,
    lastFailureNextRetryAt: state.lastFailureNextRetryAt ?? null,
  };
}

function buildAgentGateFailureSnapshot(state: Partial<AgentState>) {
  return {
    stoppedByUser: state.stoppedByUser === true,
    paused: state.paused === true,
    pausedReason: state.pausedReason ?? null,
    pausedAt: state.pausedAt ?? null,
    troubled: state.troubled === true,
    troubledAt: state.troubledAt ?? null,
    consecutiveFailures: state.consecutiveFailures ?? 0,
    firstFailureInRunAt: state.firstFailureInRunAt ?? null,
    lastFailureAt: state.lastFailureAt ?? null,
    lastFailureReason: state.lastFailureReason ?? null,
    lastFailureNextRetryAt: state.lastFailureNextRetryAt ?? null,
  };
}

function buildStoppedAgentLifecycle(
  agentOrIssueId: string,
  state: Partial<AgentState>,
  runtimeData: Partial<AgentRuntimeState>,
): WorkAgentLifecycleState {
  const agentId = normalizeAgentId(agentOrIssueId);
  const hasAgentState = true;
  const hasLiveTmuxSession = false;
  // claudeSessionId only covers claude-code agents — codex agents keep their
  // resumable thread in codex-thread-id, which getLatestSessionId resolves
  // (PAN-1988). Without the fallback the listing reports canResumeSession=false
  // for every stopped codex agent and the UI never offers Resume.
  const sessionId = getLatestSessionId(agentId) ?? runtimeData.claudeSessionId ?? null;
  const hasSavedSession = !!sessionId;
  const hasWorkspace = typeof state.workspace === 'string' && state.workspace.length > 0;
  const hasResumableTranscript = !sessionId
    || (!!state.harness && state.harness !== 'claude-code')
    || !state.workspace
    || claudeSessionTranscriptExists(state.workspace, sessionId);
  const agentStatus = state.status || 'unknown';
  const runtime = runtimeData.state || 'uninitialized';
  const isCompleted = runtimeData.resolution === 'completed';
  const isStopped = agentStatus === 'stopped' || agentStatus === 'error' || isCompleted || runtime === 'stopped' || runtime === 'idle' || runtime === 'suspended';
  const isRunning = false;
  const isCrashed = agentStatus === 'running' && !hasLiveTmuxSession;
  const isRunningButStuck = false;
  const hasResumableBackingState = hasAgentState && hasWorkspace;
  const handedOff = typeof state.id === 'string' && state.id.length > 0
    ? hasCompletionMarkerForAgent(state as AgentState)
    : false;
  // Handed-off no longer blocks resume (operator decision 2026-09-21,
  // supersedes the PAN-3334 read-door exclusion): this listing mirrors the
  // canonical doors in src/lib/work-agent-lifecycle.ts, which now gate resume
  // only on a saved, resumable session.
  const isOrphaned = !hasLiveTmuxSession && (
    (hasSavedSession && !hasResumableBackingState)
    || (hasAgentState && !hasWorkspace)
  );
  const requiresSessionResetBeforeFreshStart = hasSavedSession && hasResumableTranscript && hasResumableBackingState && (isStopped || isCrashed);

  let recommendedAction: WorkAgentRecommendedAction = 'start';
  let reason: string | undefined;

  if (isOrphaned) {
    recommendedAction = 'start';
    reason = hasSavedSession
      ? `Agent ${agentId} has stale/orphaned session metadata without a resumable workspace-backed agent state. Start Agent should create a fresh session.`
      : `Agent ${agentId} is an orphaned placeholder/stale record. Start Agent should create a fresh session.`;
  } else if (handedOff) {
    // Mirror getWorkAgentLifecycleState: a handed-off agent's saved session
    // stays resumable so the operator can keep talking to it.
    const warmResumable = hasSavedSession && hasResumableTranscript && hasResumableBackingState && (isStopped || isCrashed);
    recommendedAction = warmResumable ? 'resume' : 'none';
    reason = warmResumable
      ? `Agent ${agentId} finished and handed off its work (completion marker on disk). Use 'pan resume ${agentOrIssueId}' to continue its saved session, or 'pan start ${agentOrIssueId} --fresh' to start over.`
      : `Agent ${agentId} finished and handed off its work (completion marker on disk) and has no resumable saved session. Start over with 'pan start ${agentOrIssueId} --fresh'.`;
  } else if (requiresSessionResetBeforeFreshStart) {
    recommendedAction = 'resume';
    reason = `Agent ${agentId} has a resumable Claude session. Use 'pan resume ${agentOrIssueId}' to continue it, or run 'pan reset-session ${agentOrIssueId}' before starting a new session.`;
  } else if (hasSavedSession && !hasResumableTranscript && hasResumableBackingState && (isStopped || isCrashed)) {
    recommendedAction = 'start';
    reason = `Agent ${agentId} has a saved Claude session id but its transcript is missing on disk (jsonl-missing). Start Agent will create a fresh session in the existing workspace.`;
  } else if (hasAgentState && !hasSavedSession && isStopped) {
    recommendedAction = 'start';
    reason = `Agent ${agentId} is stopped and has no saved Claude session. Start Agent will create a fresh session in the existing workspace.`;
  }

  return {
    agentId,
    hasAgentState,
    hasLivePane: hasLiveTmuxSession,
    hasLiveTmuxSession,
    hasSavedSession,
    hasResumableTranscript,
    hasWorkspace,
    isOrphaned,
    isRunning,
    isRunningButStuck,
    isStopped,
    isCompleted,
    isCrashed,
    handedOff,
    runtimeState: runtime,
    agentStatus,
    canStartFresh: !requiresSessionResetBeforeFreshStart || isOrphaned,
    canResumeSession: hasSavedSession && hasResumableTranscript && hasResumableBackingState && (isStopped || isCrashed),
    canRestartWithContext: hasAgentState && hasWorkspace,
    canResetSession: hasSavedSession && hasResumableTranscript && hasResumableBackingState,
    requiresSessionResetBeforeFreshStart,
    recommendedAction,
    reason,
  };
}

async function readRemoteAgentState(agentId: string): Promise<Record<string, unknown>> {
  const remoteStateFile = join(homedir(), '.overdeck', 'agents', agentId, 'remote-state.json');
  // PAN-6480: a missing file rejects the read; no sync stat on the event loop.
  try {
    return JSON.parse(await readFile(remoteStateFile, 'utf-8')) as Record<string, unknown>;
  } catch {
    return {};
  }
}

async function captureAgentOutputBeforeKill(agentId: string): Promise<void> {
  const output = await capturePane(agentId, 5000).catch(() => '');
  if (!output) return;

  const agentDir = getAgentDir(agentId);
  await mkdir(agentDir, { recursive: true });
  await writeFile(join(agentDir, 'output.log'), output);
}

function getProjectPath(linearProjectId?: string, issuePrefix?: string): string {
  if (issuePrefix) {
    const issueId = `${issuePrefix}-1`;
    const resolved = resolveProjectFromIssueSync(issueId);
    if (resolved) return resolved.projectPath;
    const config = getGitHubConfig();
    if (config) {
      for (const { owner, repo, prefix } of config.repos) {
        const repoPrefix = prefix || repo.toUpperCase().replace(/-CLI$/, '').replace(/-/g, '');
        if (repoPrefix.toUpperCase() === issuePrefix.toUpperCase()) {
          const possiblePaths = [
            join(homedir(), 'Projects', repo),
            join(homedir(), 'Projects', repo.replace(/-cli$/, '')),
            join(homedir(), 'Projects', owner, repo),
          ];
          for (const path of possiblePaths) {
            if (existsSync(path)) return path;
          }
        }
      }
    }
  }
  return join(homedir(), 'Projects');
}

async function getWorkspaceLocation(issueId: string): Promise<'local' | 'remote' | undefined> {
  try {
    const workspacesDir = join(homedir(), '.overdeck', 'workspaces');
    const variations = [issueId.toLowerCase(), issueId.toUpperCase(), issueId];
    for (const v of variations) {
      const yamlPath = join(workspacesDir, `${v}.yaml`);
      if (existsSync(yamlPath)) {
        const content = await readFile(yamlPath, 'utf-8');
        if (content.includes('location: remote')) return 'remote';
        return 'local';
      }
    }
  } catch {}
  return undefined;
}

async function getGitStatusAsync(issueId: string, workspacePath: string): Promise<{ branch: string; uncommittedFiles: number; latestCommit: string } | null> {
  if (!existsSync(workspacePath)) return null;
  // PAN-6174: two execFile git calls, shared with the workspace detail route for 10 s.
  const status = await readWorkspaceGitStatus(resolvePrimaryWorkspaceRepoDir(issueId, workspacePath));
  if (!status || !status.branch) return null;
  const { latestCommit } = status;
  return {
    branch: status.branch,
    uncommittedFiles: status.uncommittedFiles,
    latestCommit: latestCommit.slice(0, 60) + (latestCommit.length > 60 ? '...' : ''),
  };
}

// PAN-3977 / PAN-4710: the kinds and the unattended acknowledgement live in a
// leaf module so deacon-lite's deferred hand-off retry sends the same one.
export {
  AUTOMATIC_SPAWN_GUARDRAIL_ACKNOWLEDGEMENT,
  SPAWN_GUARDRAIL_WARNING_KINDS,
  type SpawnGuardrailWarningKind,
} from '../../../../lib/agents/spawn-guardrail-kinds.js';

interface SpawnGuardrailAdvisory {
  severity: 'warning' | 'critical';
  code: 'memory_pressure' | 'memory_unknown' | 'agent_capacity' | 'leaked_specialists' | 'cpu_pressure' | 'health_snapshot_unavailable';
  /** Set on acknowledgeable (warning-severity) advisories only. */
  kind?: SpawnGuardrailWarningKind;
  /** PAN-7076: shown with the start, which goes ahead without an acknowledgement. */
  informational?: true;
  message: string;
}

/**
 * The acknowledgement a start request carries. `guardrailAcknowledged: true`
 * is the operator's confirm dialog and covers every warning.
 * `guardrailAcknowledgedWarnings` names the kinds an unattended caller
 * accepts; unknown names are dropped, so a typo fails closed.
 */
export interface SpawnGuardrailAcknowledgement {
  all: boolean;
  kinds: SpawnGuardrailWarningKind[];
}

export function parseSpawnGuardrailAcknowledgement(body: unknown): SpawnGuardrailAcknowledgement {
  const record = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const requested = Array.isArray(record['guardrailAcknowledgedWarnings'])
    ? record['guardrailAcknowledgedWarnings']
    : [];
  return {
    all: record['guardrailAcknowledged'] === true,
    kinds: SPAWN_GUARDRAIL_WARNING_KINDS.filter((kind) => requested.includes(kind)),
  };
}

/** Warnings in `decision` that `acknowledgement` does not cover. */
export function unacknowledgedSpawnGuardrailWarnings(
  decision: SpawnGuardrailDecision,
  acknowledgement: SpawnGuardrailAcknowledgement,
): SpawnGuardrailAdvisory[] {
  if (acknowledgement.all) return [];
  return decision.warnings.filter((warning) => !warning.informational && (!warning.kind || !acknowledgement.kinds.includes(warning.kind)));
}

export interface SpawnGuardrailDecision {
  blocked: boolean;
  requiresAcknowledgement: boolean;
  status: number;
  error?: string;
  hint?: string;
  warnings: SpawnGuardrailAdvisory[];
  health: Pick<SystemHealthSnapshot, 'severity' | 'summary' | 'reasons' | 'leakedSpecialists' | 'freshness'>;
}

function formatLeakedSpecialistSummary(leaked: HealthLeakedSpecialist[]): string {
  return leaked
    .slice(0, 3)
    .map((item) => `${item.name} (${item.currentIssue})`)
    .join(', ');
}

function resolveAgentCountEnv(varName: string, fallback: number): number {
  const raw = process.env[varName];
  if (raw == null || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? Math.max(1, Math.floor(parsed)) : fallback;
}

export interface AgentStartGateDecision {
  success: false;
  blocked: true;
  skipped: true;
  error: string;
  hint: string;
  agentId: string;
  paused: boolean;
  troubled: boolean;
}

export function evaluateAgentStartGate(
  agentId: string,
  state: Pick<AgentState, 'paused' | 'pausedReason' | 'troubled' | 'consecutiveFailures'> | null | undefined,
): AgentStartGateDecision | null {
  if (state?.paused === true) {
    const reason = state.pausedReason ? ` (${state.pausedReason})` : '';
    return {
      success: false,
      blocked: true,
      skipped: true,
      error: `Agent ${agentId} is paused${reason}.`,
      hint: `Run pan unpause ${agentId} before starting it from the dashboard.`,
      agentId,
      paused: true,
      troubled: state.troubled === true,
    };
  }

  if (state?.troubled === true) {
    const failures = state.consecutiveFailures ?? 0;
    return {
      success: false,
      blocked: true,
      skipped: true,
      error: `Agent ${agentId} is troubled (${failures} failure${failures === 1 ? '' : 's'}).`,
      hint: `Investigate the crash cause, then run pan untroubled ${agentId} before starting it from the dashboard.`,
      agentId,
      paused: false,
      troubled: true,
    };
  }

  return null;
}

export function hasActiveAgentGateOrRetry(
  state: Pick<AgentState, 'paused' | 'troubled' | 'lastFailureNextRetryAt'>,
  nowMs: number = Date.now(),
): boolean {
  if (state.paused === true || state.troubled === true) return true;
  if (!state.lastFailureNextRetryAt) return false;
  const retryAtMs = Date.parse(state.lastFailureNextRetryAt);
  return Number.isFinite(retryAtMs) && retryAtMs > nowMs;
}

/**
 * `cpu` is the stateless CPU pressure verdict (PAN-4311), computed by the
 * caller so this stays pure; null adds no CPU warning.
 * `unknownMemory` (PAN-7076) is what a Mac could still say when the sample had no
 * available memory; null keeps the refusal for an unmeasured signal.
 */
export function evaluateSpawnGuardrails(
  health: SystemHealthSnapshot,
  cpu: CpuPressureVerdict | null = null,
  unknownMemory: UnknownMemoryEvidence | null = null,
): SpawnGuardrailDecision {
  const warnings: SpawnGuardrailAdvisory[] = [];
  const unavailableDecision = (message: string): SpawnGuardrailDecision => {
    warnings.push({
      severity: 'critical',
      code: 'health_snapshot_unavailable',
      message,
    });
    return {
      blocked: true,
      requiresAcknowledgement: false,
      status: 503,
      error: message,
      hint: 'Wait for a fresh system health assessment before starting this agent.',
      warnings,
      health: {
        severity: health.severity,
        summary: health.summary,
        reasons: health.reasons,
        leakedSpecialists: health.leakedSpecialists,
        freshness: health.freshness,
      },
    };
  };
  if (health.freshness.status !== 'fresh') {
    return unavailableDecision(health.freshness.status === 'stale'
      ? `System health evidence is stale: ${health.freshness.reason.message}`
      : 'System health is still measuring; fresh admission evidence is not available yet.');
  }

  // PAN-6177: a signal the last sample could not measure refuses like a stale snapshot.
  const workAgentCount = health.admission.admittedWorkAgentCount;
  const memoryUnmeasured = health.admission.availableMemoryBytes === null && unknownMemory === null;
  if (memoryUnmeasured || workAgentCount === null) {
    const unmeasured = [
      ...(memoryUnmeasured ? ['available memory'] : []),
      ...(workAgentCount === null ? ['the work-agent count'] : []),
    ];
    return unavailableDecision(`System health could not measure ${unmeasured.join(' or ')} in the last sample.`);
  }

  // PAN-7076: null only on a Mac whose vm_stat gave no usable reading.
  const availableBytes = health.admission.availableMemoryBytes === null
    ? unknownMemory?.availableBytes ?? null
    : health.summary.availableMemoryBytes;
  const availableGb = Math.round(((availableBytes ?? 0) / (1024 ** 3)) * 10) / 10;
  const leakedSpecialists = health.leakedSpecialists;
  const resourceConfig = getResourceConfig();
  const hardWorkAgentLimit = resolveAgentCountEnv('PAN_AGENT_BLOCK_COUNT', resourceConfig.agentBlockCount);
  const warnWorkAgentLimit = resolveAgentCountEnv('PAN_AGENT_WARN_COUNT', resourceConfig.agentWarnCount);

  const memoryBand = availableBytes === null ? null : classifyMemoryPressure(availableBytes, {
    warningBytes: health.thresholds.memoryAvailableWarningBytes,
    criticalBytes: health.thresholds.memoryAvailableCriticalBytes,
  });
  if (memoryBand === 'hard') {
    warnings.push({
      severity: 'critical',
      code: 'memory_pressure',
      message: `Available RAM is critically low (${availableGb} GB).`,
    });
  } else if (memoryBand === 'soft') {
    warnings.push({
      severity: 'warning',
      code: 'memory_pressure',
      kind: 'memory_tight',
      message: `Available RAM is tight (${availableGb} GB).`,
    });
  } else if (availableBytes === null) {
    const level = unknownMemory?.pressureLevel ?? null;
    warnings.push(level === 'warn' || level === 'critical'
      ? {
          severity: 'critical',
          code: 'memory_pressure',
          message: `macOS reports ${level === 'critical' ? 'critical' : 'high'} memory pressure, and available memory could not be read.`,
        }
      : {
          severity: 'warning',
          code: 'memory_unknown',
          informational: true,
          message: level === 'normal'
            ? 'Available memory could not be read. macOS reports normal memory pressure, so the agent can start.'
            : 'Available memory and macOS memory pressure could not be read, so Overdeck cannot tell whether this Mac has room for another agent.',
        });
  }

  if (workAgentCount >= hardWorkAgentLimit) {
    warnings.push({
      severity: 'warning',
      code: 'agent_capacity',
      kind: 'agent_count_ceiling',
      message: `Work agent count is at the configured ceiling (${workAgentCount}/${hardWorkAgentLimit}).`,
    });
  } else if (workAgentCount >= warnWorkAgentLimit) {
    warnings.push({
      severity: 'warning',
      code: 'agent_capacity',
      kind: 'agent_count_high',
      message: `Work agent count is high (${workAgentCount}/${hardWorkAgentLimit}).`,
    });
  }

  if (leakedSpecialists.length > 0) {
    const leakedCritical = memoryBand === 'hard';
    warnings.push({
      severity: leakedCritical ? 'critical' : 'warning',
      code: 'leaked_specialists',
      ...(leakedCritical ? {} : { kind: 'leaked_specialists' as const }),
      message: `Leaked specialist sessions detected: ${formatLeakedSpecialistSummary(leakedSpecialists)}${leakedSpecialists.length > 3 ? `, +${leakedSpecialists.length - 3} more` : ''}.`,
    });
  }

  if (cpu?.saturated) {
    warnings.push({
      severity: 'warning',
      code: 'cpu_pressure',
      kind: 'cpu_saturated',
      message: `CPU is saturated (${cpu.signal} ${cpu.reading} ≥ ${cpu.threshold}).`,
    });
  }

  const blockingWarnings = warnings.filter((warning) => warning.severity === 'critical');
  if (blockingWarnings.length > 0) {
    const hasLeakedSpecialists = leakedSpecialists.length > 0;
    return {
      blocked: true,
      requiresAcknowledgement: false,
      status: 429,
      error: blockingWarnings[0]?.message ?? 'System health is blocking new agent spawns.',
      hint: hasLeakedSpecialists
        ? 'Clean up leaked specialist sessions first, then retry the spawn.'
        : 'Reduce memory pressure or active work-agent count before retrying.',
      warnings,
      health: {
        severity: health.severity,
        summary: health.summary,
        reasons: health.reasons,
        leakedSpecialists: health.leakedSpecialists,
        freshness: health.freshness,
      },
    };
  }

  const requiresAcknowledgement = warnings.some((warning) => !warning.informational);
  return {
    blocked: false,
    requiresAcknowledgement,
    status: requiresAcknowledgement ? 409 : 200,
    hint: requiresAcknowledgement ? 'Acknowledge the system health warnings before starting this agent.' : undefined,
    warnings,
    health: {
      severity: health.severity,
      summary: health.summary,
      reasons: health.reasons,
      leakedSpecialists: health.leakedSpecialists,
      freshness: health.freshness,
    },
  };
}

function flyExecCmd(vmName: string, command: string): string {
  const appName = vmName.replace(/\/.*$/, ''); // simplified: use vmName as app name
  return `fly ssh console -a ${appName} -C ${JSON.stringify(command)}`;
}

export {
  execAsync,
  execFileAsync,
  constantTimeTokenEqual,
  emitStartAgentPhase,
  appendAgentLifecycleLog,
  updateRegistryForAgentStart,
  getIssueDataService,
  AGENTS_CACHE_TTL_MS,
  readJsonBody,
  toAgentStatusPayload,
  buildAgentControlEventPayload,
  buildAgentGateFailureSnapshot,
  buildStoppedAgentLifecycle,
  readRemoteAgentState,
  captureAgentOutputBeforeKill,
  buildHostOverrideConfirmation,
  getProjectPath,
  getWorkspaceLocation,
  getGitStatusAsync,
  resolveAgentCountEnv,
  formatLeakedSpecialistSummary,
  getClaudeProjectDir,
  getAgentWorkspace,
  getAgentJsonlPath,
  getPendingQuestions,
  getAgentPendingQuestions,
  flyExecCmd,
};
