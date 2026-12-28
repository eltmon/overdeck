/**
 * Sync twins (PAN-3958). Each `…Sync` function below has an async twin and exists only because
 * these callers run in synchronous contexts (sync functions, sync callbacks, or dependency slots typed
 * as sync) and cannot await:
 * - `clearAgentPausedSync` (async: `clearAgentPaused`): src/lib/cloister/feedback-target.ts:254. Its callers are
 *   async; it stays because its `onlyIf` compare-and-clear (#4045) must read and write state.json with no await in
 *   between, which the Effect variant cannot promise.
 * - `saveAgentStateSync` (async: `saveAgentState`): 13 sites in lib/agents/agent-state.ts,
 *   lib/agents/messaging.ts, lib/agents/spawn.ts, lib/agents/supervisor-channels.ts, lib/agents/termination.ts,
 *   lib/lifecycle/teardown-workspace.ts, lib/runtimes/claude-code.ts, lib/runtimes/kimi-code.ts.
 * Long lists name files under src/; `node scripts/audit-effect-boundary.mjs --json --usage` has the lines.
 * Do not add new synchronous callers; server-reachable code uses the async variants.
 */

import { existsSync, mkdirSync, writeFileSync } from 'fs';
import { readdir, writeFile as writeFileAsync, mkdir as mkdirAsync } from 'fs/promises';
import { join } from 'path';
import { Effect } from 'effect';
import { AGENTS_DIR, getOverdeckHome } from '../paths.js';
import { noteAgentStateChange } from './agent-state-changes.js';
import { FsError } from '../errors.js';
import { emitActivityEntry } from '../activity-logger.js';
import { logAgentLifecycle } from '../persistent-logger.js';
import { recordFeatureRegistryLifecycle } from '../registry/feature-registry-population.js';
import { normalizeAgentId } from './identity.js';
import { removeAgentStateDir } from './state-dir-removal.js';
import { registerPipelineTelemetryAgentReader } from '../telemetry/pipeline-agent-reader.js';
import { clearSessionResetMarker } from '../session-history.js';
import {
  registerActiveReviewArtifactContextReader,
  registerFeedbackAgentStateReader,
} from './agent-state-source.js';
import type { Role } from './role.js';
import type { PromptSender } from '../terminal-backends/types.js';
import {
  type AgentState,
  type AgentStopCause,
  getAgentDir,
  getAgentStateFilePath,
  getAgentState,
  listAgentStatesSync,
  cleanAgentState,
  isOperatorPause,
} from './agent-state-read.js';
import { isRallyId } from '../issue-id-pattern.js';

export type { Role } from './role.js';
// PAN-3917: AgentState/AgentStopCause and the pure reads (getAgentDir,
// getAgentStateFilePath, getAgentStateSync, listAgentStatesSync) moved to
// agent-state-read.ts (lint:circular fixup — see that file's header). This
// keeps every existing `from './agent-state.js'` import working unchanged.
export type { AgentState, AgentStopCause } from './agent-state-read.js';
export { getAgentDir, getAgentStateFilePath, getAgentState, isOperatorPause, listAgentStatesSync } from './agent-state-read.js';

export const SESSION_EXITED_BEFORE_KICKOFF = 'session-exited-before-kickoff';

const toAgentFsError = (operation: string, path: string, cause: unknown): FsError =>
  new FsError({ operation, path, cause });

/**
 * PAN-1985: wipe agent state directories for an issue, optionally scoped to
 * a role prefix. Used by the restart-fresh and review-restart paths to clean
 * state before respawning — the new agent then reads `.pan/continue.json`,
 * the xBRIEF, the beads, and the branch to pick up where the prior run left
 * off. Refuses to run against an empty or unsafe id.
 *
 * - `rolePrefix` omitted: wipes only the work agent dir (`agent-<id>`).
 *   Specialist dirs (review, test, ship, etc.) are left alone.
 * - `rolePrefix` set (e.g. 'review'): wipes the role parent dir
 *   (`agent-<id>-<prefix>`) AND any sub-roles (`agent-<id>-<prefix>-<anything>`),
 *   leaving the work agent dir alone.
 *
 * Refuses to operate on the root `AGENTS_DIR` itself or on paths that escape
 * it; the `validateAgentId` guard below enforces a conservative id grammar.
 */
export async function wipeAgentStateDirs(
  issueId: string,
  opts: { rolePrefix?: string } = {},
): Promise<{ removed: string[]; path: string }> {
  if (!issueId || (!isRallyId(issueId) && !/^[A-Za-z]+-\d+$/.test(issueId))) {
    throw new Error(`wipeAgentStateDirs: invalid issueId "${issueId}"`);
  }
  if (opts.rolePrefix !== undefined && !/^[a-z][a-z0-9-]*$/.test(opts.rolePrefix)) {
    throw new Error(`wipeAgentStateDirs: invalid rolePrefix "${opts.rolePrefix}"`);
  }
  const issueLower = issueId.toLowerCase();
  const dirPath = join(AGENTS_DIR, `agent-${issueLower}${opts.rolePrefix ? `-${opts.rolePrefix}` : ''}`);
  let entries: string[];
  try {
    entries = await readdir(AGENTS_DIR);
  } catch {
    return { removed: [], path: dirPath };
  }
  let targets: string[];
  if (opts.rolePrefix) {
    const base = `agent-${issueLower}-${opts.rolePrefix}`;
    targets = entries.filter((name) => name === base || name.startsWith(`${base}-`));
  } else {
    const work = `agent-${issueLower}`;
    targets = entries.filter((name) => name === work);
  }
  for (const name of targets) {
    try {
      await removeAgentStateDir(join(AGENTS_DIR, name));
    } catch { /* non-fatal — best-effort wipe */ }
  }
  return { removed: targets, path: dirPath };
}

export { isRole } from './role.js';

registerPipelineTelemetryAgentReader(getAgentState);
registerFeedbackAgentStateReader(listAgentStatesSync);
registerActiveReviewArtifactContextReader((issueId) => {
  const state = getAgentState(`agent-${issueId.toLowerCase()}-review`);
  if (!state?.reviewRunId) return null;
  return {
    runId: state.reviewRunId,
    ...(state.roleRunHead ? { roleRunHead: state.roleRunHead } : {}),
    ...(state.workspace ? { workspacePath: state.workspace } : {}),
  };
});

/**
 * PAN-6068: date the launch a `starting` write belongs to. A row entering
 * `starting` from another status, or a fresh state object with no launch time
 * (a new spawn over an old row), begins a launch now. A `starting` row
 * re-saved during the same launch keeps its time. A resume or restart of a
 * row that is already `starting` calls {@link beginAgentLaunch} instead.
 */
function stampLaunchStart(state: AgentState, oldStatus: AgentState['status'] | undefined): void {
  if (state.status !== 'starting') return;
  if (oldStatus === 'starting' && state.launchStartedAt) return;
  state.launchStartedAt = new Date().toISOString();
}

/** PAN-6068: mark a relaunch (resume, restart): `starting`, with this launch's own start time. */
export function beginAgentLaunch(state: AgentState): void {
  state.status = 'starting';
  state.launchStartedAt = new Date().toISOString();
}

function prepareAgentStateForSave(state: AgentState, oldStatus: AgentState['status'] | undefined): AgentState {
  stampLaunchStart(state, oldStatus);
  if (state.status === 'running' || state.status === 'starting') {
    delete state.stoppedAt;
  } else if (state.status === 'stopped' && !state.stoppedAt) {
    state.stoppedAt = new Date().toISOString();
  }
  return state;
}

export function writeAgentStateJson(state: AgentState): void {
  const stateFile = getAgentStateFilePath(state.id);
  mkdirSync(join(getOverdeckHome(), 'agents', state.id), { recursive: true });
  writeFileSync(stateFile, JSON.stringify(cleanAgentState(state), null, 2));
  noteAgentStateChange(state.id);
}

export function saveAgentStateSync(state: AgentState): void {
  // Detect status transition for audit trail
  const oldState = getAgentState(state.id);
  const oldStatus = oldState?.status;

  prepareAgentStateForSave(state, oldStatus);

  writeAgentStateJson(state);

  if (oldStatus && oldStatus !== state.status) {
    logAgentLifecycle(state.id, `status changed: ${oldStatus} → ${state.status} (saveAgentState)`);
  }
}

/**
 * Turn a spawn that died into a stopped agent with a reason (PAN-3917 W12).
 *
 * `pan start PAN-3705` died inside `launchAgentPane` — Herdr created the pane,
 * never detected the harness behind the PTY supervisor's own pty, and closed
 * it. The launch call had no try/catch, so nothing on the failure path ran and
 * the state file sat at `status: 'starting'` with no reason forever.
 * `stopAgent` — which the other failure paths do call — writes
 * `stopped`/`stoppedAt` but never a reason, so even those failures were mute.
 *
 * Reads fresh from disk so a stale in-memory state cannot clobber writes the
 * failure path already made. Call it LAST on every spawn failure path.
 *
 * PAN-6068: `onlyIf` makes the write conditional on the row read here, with no
 * await between that check and the write, so a caller that settles a launch
 * it observed earlier never stamps a newer launch `stopped`. Resolves true
 * only when the failure was written.
 */
export async function markSpawnFailed(
  agentId: string,
  reason: string,
  opts: { onlyIf?: (current: AgentState) => boolean } = {},
): Promise<boolean> {
  try {
    const current = getAgentState(agentId);
    if (!current) return false;
    if (opts.onlyIf && !opts.onlyIf(current)) return false;
    current.id ||= agentId;
    current.status = 'stopped';
    current.stoppedAt = new Date().toISOString();
    current.lastFailureAt = current.stoppedAt;
    current.lastFailureReason = reason;
    saveAgentStateSync(current);
    return true;
  } catch (err) {
    console.warn(`[${agentId}] could not record spawn failure: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

/**
 * Persist observed harness activity through the agent-state write door without
 * re-running lifecycle side effects such as harness/model record mirroring.
 */
export function recordAgentActivity(
  agentId: string,
  activity: { at?: string; costSoFar?: number },
): boolean {
  const state = getAgentState(agentId);
  if (!state) return false;

  state.lastActivity = activity.at ?? new Date().toISOString();
  if (activity.costSoFar !== undefined && Number.isFinite(activity.costSoFar)) {
    state.costSoFar = activity.costSoFar;
  }
  writeAgentStateJson(state);
  return true;
}

export const saveAgentState = (state: AgentState): Effect.Effect<void, FsError> => {
  const dir = getAgentDir(state.id);
  const stateFile = getAgentStateFilePath(state.id);

  return Effect.gen(function* () {
    yield* Effect.tryPromise({
      try: () => mkdirAsync(dir, { recursive: true }),
      catch: (cause) => toAgentFsError('mkdir', dir, cause),
    });

    const oldState = yield* Effect.try({
      try: () => getAgentState(state.id),
      catch: (cause) => toAgentFsError('read', `agents-db:${state.id}`, cause),
    });
    const oldStatus = oldState?.status;

    stampLaunchStart(state, oldStatus);
    if (state.status === 'running' || state.status === 'starting') {
      delete state.stoppedAt;
    } else if (state.status === 'stopped' && !state.stoppedAt) {
      state.stoppedAt = new Date().toISOString();
    }

    yield* Effect.tryPromise({
      try: () => writeFileAsync(stateFile, JSON.stringify(cleanAgentState(state), null, 2)),
      catch: (cause) => toAgentFsError('write', stateFile, cause),
    });
    noteAgentStateChange(state.id);
    recordFeatureRegistryAgentState(state);

    if (oldStatus && oldStatus !== state.status) {
      logAgentLifecycle(state.id, `status changed: ${oldStatus} → ${state.status} (saveAgentStateProgram)`);
    }
  });
};

function recordFeatureRegistryAgentState(state: AgentState): void {
  const status = state.status === 'starting' || state.status === 'running' ? 'active' : 'deferred';
  void recordFeatureRegistryLifecycle({
    issueId: state.issueId,
    workspacePath: state.workspace,
    agentId: state.id,
    status,
  });
}

function clearFailureTrackingFields(state: AgentState): void {
  state.consecutiveFailures = 0;
  delete state.firstFailureInRunAt;
  delete state.lastFailureAt;
  delete state.lastFailureReason;
  delete state.lastFailureNextRetryAt;
}

/**
 * Marker prefix used by the flywheel orchestrator when pausing an agent solely
 * to free a governor work slot. Pauses for this reason must never leave the
 * agent troubled (PAN-1812).
 */
export const GOVERNOR_SLOT_PAUSE_REASON_PREFIX = '[governor-slot]';

function isGovernorSlotPauseReason(reason: string | undefined): boolean {
  return reason !== undefined && reason.startsWith(GOVERNOR_SLOT_PAUSE_REASON_PREFIX);
}

/** Sets the persistent manual pause gate used before stopping or suppressing resume. */
function applyAgentPaused(state: AgentState, reason?: string, stoppedByPause = false, byOperator = false): void {
  if (!state.paused) {
    state.pausedAt = new Date().toISOString();
  }
  state.paused = true;
  if (stoppedByPause) {
    state.stoppedByPause = true;
  }
  if (byOperator) {
    // PAN-3911: an operator pause supersedes a scheduler yield. Left in place,
    // the yield flag would let the scheduler resume the agent the operator
    // just paused.
    state.pausedBy = 'operator';
    delete state.yieldedByScheduler;
    delete state.yieldedAt;
  }
  if (reason === undefined) {
    delete state.pausedReason;
  } else {
    state.pausedReason = reason;
  }

  // PAN-1812: a governor slot pause is a resource-hygiene action, not a fault.
  // Clear any existing troubled gate so the agent remains resumable when a slot
  // frees.
  if (isGovernorSlotPauseReason(reason)) {
    delete state.troubled;
    delete state.troubledAt;
  }
}

/**
 * Sets the persistent manual pause gate used before stopping or suppressing
 * resume; resolves the saved state, or null when the agent has no state.
 * `byOperator` marks an operator pause (`pan pause`, the dashboard Pause
 * button); only those count as an issue pause (PAN-3911).
 */
export const setAgentPaused = (
  agentId: string,
  reason?: string,
  stoppedByPause = false,
  byOperator = false,
): Effect.Effect<AgentState | null, FsError> =>
  Effect.gen(function* () {
    const state = yield* Effect.try({
      try: () => getAgentState(agentId),
      catch: (cause) => toAgentFsError('read', `agents-db:${agentId}`, cause),
    });
    if (!state) return null;

    applyAgentPaused(state, reason, stoppedByPause, byOperator);
    yield* saveAgentState(state);
    return state;
  });

/**
 * PAN-3911: record, next to the issue pause, which review and test agents the
 * pause stopped, so `pan unpause` knows to re-request the review. Only written
 * while the agent is still paused; resolves false otherwise.
 */
export const recordPauseStoppedAgents = (
  agentId: string,
  stoppedAgentIds: readonly string[],
): Effect.Effect<boolean, FsError> =>
  Effect.gen(function* () {
    const state = yield* Effect.try({
      try: () => getAgentState(agentId),
      catch: (cause) => toAgentFsError('read', `agents-db:${agentId}`, cause),
    });
    if (!state || state.paused !== true) return false;
    state.pauseStoppedAgents = [...new Set([...(state.pauseStoppedAgents ?? []), ...stoppedAgentIds])];
    yield* saveAgentState(state);
    return true;
  });

/**
 * PAN-3911: drop the operator-stop gate from an agent row. Unpause runs it on
 * the review and test agents the issue pause stopped, so none of them is left
 * behind a per-agent gate that nothing else clears. Resolves true when the
 * row carried the flag.
 */
export const clearAgentStoppedByUser = (agentId: string): Effect.Effect<boolean, FsError> =>
  Effect.gen(function* () {
    const state = yield* Effect.try({
      try: () => getAgentState(agentId),
      catch: (cause) => toAgentFsError('read', `agents-db:${agentId}`, cause),
    });
    if (!state || state.stoppedByUser !== true) return false;
    delete state.stoppedByUser;
    yield* saveAgentState(state);
    return true;
  });

/**
 * PAN-2507: pause an agent as a scheduler YIELD (distinct from an operator
 * pause). Reuses the pause write path so every no-resume gate protects the
 * yielded agent, and stamps the yield attribution used for oldest-first resume.
 */
function applyAgentYielded(state: AgentState, reason: string): void {
  applyAgentPaused(state, reason, true);
  state.yieldedByScheduler = true;
  state.yieldedAt = new Date().toISOString();
}

/** PAN-2507: set the yield gate (pause + scheduler attribution) in one write. */
export function setAgentYielded(agentId: string, reason: string): boolean {
  const state = getAgentState(agentId);
  if (!state) return false;
  applyAgentYielded(state, reason);
  saveAgentStateSync(state);
  return true;
}

/**
 * PAN-2507: clear a scheduler yield ahead of a resume — drops the pause + yield
 * attribution (so `resumeAgent`'s pause gate passes) and stamps
 * `lastYieldResumeAt` to arm the re-yield cooldown, in a single write.
 */
export function clearYieldForResume(agentId: string): boolean {
  const state = getAgentState(agentId);
  if (!state) return false;
  applyAgentUnpaused(state);
  state.lastYieldResumeAt = new Date().toISOString();
  saveAgentStateSync(state);
  return true;
}

function applyAgentUnpaused(state: AgentState): void {
  if (state.stoppedByPause === true) {
    delete state.stoppedByUser;
  }
  delete state.stoppedByPause;
  delete state.paused;
  delete state.pausedReason;
  delete state.pausedAt;
  delete state.pausedBy;
  delete state.pauseStoppedAgents;
  // PAN-2507 (FR-5): clearing a pause also clears the scheduler-yield
  // attribution, so an operator `pan unpause` on a yielded agent self-clears
  // the yield. `lastYieldResumeAt` is deliberately preserved — it is a
  // re-yield cooldown tracker, not a pause field.
  delete state.yieldedByScheduler;
  delete state.yieldedAt;
}

function isAgentPauseClear(state: AgentState): boolean {
  return !state.paused && state.pausedReason === undefined && state.pausedAt === undefined
    && state.yieldedByScheduler === undefined && state.yieldedAt === undefined
    && state.pausedBy === undefined && state.pauseStoppedAgents === undefined;
}

/**
 * Clears the persistent manual pause gate without spawning the agent.
 *
 * `onlyIf` makes it a compare-and-clear: the pause is lifted only when the
 * predicate accepts the state read here, immediately before the write, and
 * false is returned otherwise. That is as close as the pause gets to atomic:
 * state.json is a plain read-modify-write with no lock, so a writer in another
 * process can still land between this read and the write.
 */
export function clearAgentPausedSync(agentId: string, onlyIf?: (state: AgentState) => boolean): boolean {
  const state = getAgentState(agentId);
  if (!state) return false;
  if (isAgentPauseClear(state)) return true;
  if (onlyIf && !onlyIf(state)) return false;

  applyAgentUnpaused(state);
  saveAgentStateSync(state);
  return true;
}

/** Clears the persistent manual pause gate without spawning the agent; resolves the state (unchanged when already clear), or null when the agent has no state. */
export const clearAgentPaused = (agentId: string): Effect.Effect<AgentState | null, FsError> =>
  Effect.gen(function* () {
    const state = yield* Effect.try({
      try: () => getAgentState(agentId),
      catch: (cause) => toAgentFsError('read', `agents-db:${agentId}`, cause),
    });
    if (!state) return null;
    if (isAgentPauseClear(state)) return state;

    applyAgentUnpaused(state);
    yield* saveAgentState(state);
    return state;
  });

/** Marks an agent as troubled after repeated resume failures. */
export function markAgentTroubled(agentId: string): boolean {
  const state = getAgentState(agentId);
  if (!state) return false;

  if (!state.troubled) {
    state.troubledAt = new Date().toISOString();
  }
  state.troubled = true;
  saveAgentStateSync(state);
  return true;
}

function isAgentTroubledClear(state: AgentState): boolean {
  return !state.troubled && state.troubledAt === undefined && (state.consecutiveFailures ?? 0) === 0 && state.firstFailureInRunAt === undefined && state.lastFailureAt === undefined && state.lastFailureReason === undefined && state.lastFailureNextRetryAt === undefined;
}

function applyAgentUntroubled(state: AgentState): void {
  delete state.troubled;
  delete state.troubledAt;
  clearFailureTrackingFields(state);
}

/** Clears the troubled gate and its accumulated failure state; resolves the state (unchanged when already clear), or null when the agent has no state. */
export const clearAgentTroubled = (agentId: string): Effect.Effect<AgentState | null, FsError> =>
  Effect.gen(function* () {
    const state = yield* Effect.try({
      try: () => getAgentState(agentId),
      catch: (cause) => toAgentFsError('read', `agents-db:${agentId}`, cause),
    });
    if (!state) return null;
    if (isAgentTroubledClear(state)) return state;

    applyAgentUntroubled(state);
    yield* saveAgentState(state);
    return state;
  });

/**
 * Clear operator-gate residue (stoppedByUser, paused, troubled) on STOPPED
 * agent rows whose issueId is in `issueIds` — used by close-out and the
 * terminal-issue residue patrol so a terminal issue's preserved agent rows
 * stop reappearing in the operator-gate parked orbit (PAN-3727). Running/
 * starting agents and scheduler yields are never touched: a yield is a live
 * scheduling decision, not operator residue, and a live agent's gates are not
 * this issue's to clear.
 *
 * Batched (one `listAgentStatesSync()` scan for every issueId in the
 * set) so the recurring residue patrol does not perform one full agent-table
 * scan per terminal issue (review finding, PAN-3727) — cost scales with the
 * agent table once per patrol run, not with the number of terminal issues.
 */
export function clearAgentOperatorGatesForIssues(issueIds: ReadonlySet<string>): Map<string, string[]> {
  const mutated = new Map<string, string[]>();
  if (issueIds.size === 0) return mutated;

  for (const state of listAgentStatesSync()) {
    if (state.status !== 'stopped') continue;
    const normalized = state.issueId?.toUpperCase();
    if (!normalized || !issueIds.has(normalized)) continue;

    let changed = false;
    if (state.stoppedByUser) {
      delete state.stoppedByUser;
      changed = true;
    }
    if (state.paused === true && state.yieldedByScheduler !== true) {
      applyAgentUnpaused(state);
      changed = true;
    }
    if (state.troubled === true) {
      applyAgentUntroubled(state);
      changed = true;
    }
    if (changed) {
      saveAgentStateSync(state);
      const ids = mutated.get(normalized) ?? [];
      ids.push(state.id);
      mutated.set(normalized, ids);
    }
  }
  return mutated;
}

/** Single-issue convenience wrapper over {@link clearAgentOperatorGatesForIssues}. */
export function clearAgentOperatorGatesForIssue(issueId: string): string[] {
  const normalized = issueId.toUpperCase();
  return clearAgentOperatorGatesForIssues(new Set([normalized])).get(normalized) ?? [];
}

/**
 * Failure-escalation constants. PAN-3917: the per-project `autoResume` config
 * override went with the deleted auto-resume escalation; the failure/backoff
 * bookkeeping below stays because `troubled` still gates resume and codex-auth.
 */
const TROUBLED_WINDOW_MS = 10 * 60 * 1000;
const MAX_CONSECUTIVE_FAILURES = 3;
const FAILURE_BACKOFF_SECONDS = [5, 30, 120];

function applyAgentFailure(state: AgentState, reason: string): void {
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const firstFailureMs = Date.parse(state.firstFailureInRunAt ?? '');
  const hasValidFirstFailure = Number.isFinite(firstFailureMs);
  const windowElapsed = hasValidFirstFailure
    && nowMs - firstFailureMs > TROUBLED_WINDOW_MS;

  if (windowElapsed || !hasValidFirstFailure) {
    state.consecutiveFailures = 1;
    state.firstFailureInRunAt = now;
  } else {
    state.consecutiveFailures = (state.consecutiveFailures ?? 0) + 1;
  }

  const backoffSeconds = FAILURE_BACKOFF_SECONDS[
    Math.min(state.consecutiveFailures - 1, FAILURE_BACKOFF_SECONDS.length - 1)
  ] ?? 120;
  state.lastFailureAt = now;
  state.lastFailureReason = reason;
  state.lastFailureNextRetryAt = new Date(nowMs + backoffSeconds * 1000).toISOString();

  const firstFailureInRunMs = Date.parse(state.firstFailureInRunAt ?? '');
  const shouldMarkTroubled = state.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES
    && Number.isFinite(firstFailureInRunMs)
    && nowMs - firstFailureInRunMs <= TROUBLED_WINDOW_MS;

  if (shouldMarkTroubled) {
    if (!state.troubled) {
      state.troubledAt = now;
    }
    state.troubled = true;
  }
}

export const recordAgentFailure = (agentId: string, reason: string): Effect.Effect<AgentState | null, FsError> =>
  Effect.gen(function* () {
    const state = yield* Effect.try({
      try: () => getAgentState(agentId),
      catch: (cause) => toAgentFsError('read', `agents-db:${agentId}`, cause),
    });
    if (!state) return null;

    applyAgentFailure(state, reason);
    yield* saveAgentState(state);
    return state;
  });

/** Resets failure tracking after an agent reaches running state. */
export function resetAgentFailureCount(agentId: string): boolean {
  const state = getAgentState(agentId);
  if (!state) return false;
  if ((state.consecutiveFailures ?? 0) === 0 && state.firstFailureInRunAt === undefined && state.lastFailureAt === undefined && state.lastFailureReason === undefined && state.lastFailureNextRetryAt === undefined) return true;

  clearFailureTrackingFields(state);
  saveAgentStateSync(state);
  return true;
}

/** Reports whether callers should block start, resume, auto-resume, or message delivery on the manual pause gate. */
export function isAgentPaused(agentId: string): boolean {
  return getAgentState(agentId)?.paused === true;
}

/**
 * The agent whose pause is the issue pause (PAN-3911): the issue's work agent,
 * `agent-<issue>`. A swarm slot (`agent-<issue>-slot-N`) is also role `work`,
 * but pausing one pauses that slot, not the issue.
 */
export function issuePauseAgentId(issueId: string): string {
  return `agent-${issueId.trim().toLowerCase()}`;
}

/** What `getIssuePause` found. `unknown`: the work agent's state could not be read. */
export type IssuePause =
  | { status: 'unpaused' }
  | {
    status: 'paused';
    agentId: string;
    pausedAt?: string;
    pausedReason?: string;
    /** Review and test agents this pause stopped (`pauseStoppedAgents`). */
    stoppedAgents: string[];
  }
  | { status: 'unknown'; agentId: string; reason: string };

/**
 * The issue-level pause gate (PAN-3911). An operator pause of the issue's work
 * agent (`issuePauseAgentId`) holds the issue: stalled-review recovery does not
 * re-dispatch its reviewers, and a message does not resume a reviewer the
 * pause stopped. Other dispatchers do not read it. A machine pause (memory
 * shed, post-merge, migration, escalation) or a scheduler yield is not an
 * issue pause: only an operator pause (`isOperatorPause`) is.
 *
 * Never throws. A state file that exists but cannot be read or parsed (a
 * crash-truncated write, EACCES) is `unknown`, never `unpaused`, and callers
 * hold on it.
 */
export function getIssuePause(issueId: string): IssuePause {
  const agentId = issuePauseAgentId(issueId);
  let state: AgentState | null;
  try {
    if (!existsSync(getAgentStateFilePath(agentId))) return { status: 'unpaused' };
    state = getAgentState(agentId);
  } catch (err) {
    return { status: 'unknown', agentId, reason: err instanceof Error ? err.message : String(err) };
  }
  if (!state) return { status: 'unknown', agentId, reason: 'state.json is unparsable' };
  if (!isOperatorPause(state)) return { status: 'unpaused' };
  return {
    status: 'paused',
    agentId,
    pausedAt: state.pausedAt,
    pausedReason: state.pausedReason,
    stoppedAgents: state.pauseStoppedAgents ?? [],
  };
}

/** Reports whether callers should block start, resume, auto-resume, or message delivery on the troubled gate. */
export function isAgentTroubled(agentId: string): boolean {
  return getAgentState(agentId)?.troubled === true;
}

export async function recordStartupSessionExit(state: AgentState, issueId: string, source: Role | 'work-agent'): Promise<never> {
  await Effect.runPromise(recordAgentFailure(state.id, SESSION_EXITED_BEFORE_KICKOFF));
  const failedState = getAgentState(state.id);
  if (failedState) {
    failedState.status = 'stopped';
    failedState.stoppedAt = new Date().toISOString();
    failedState.kickoffDelivered = false;
    failedState.lastFailureReason = SESSION_EXITED_BEFORE_KICKOFF;
    await Effect.runPromise(saveAgentState(failedState));
  }
  state.status = 'stopped';
  state.stoppedAt = new Date().toISOString();
  state.kickoffDelivered = false;
  state.lastFailureReason = SESSION_EXITED_BEFORE_KICKOFF;
  emitActivityEntry({
    source,
    level: 'error',
    audience: 'feed',
    message: `${state.id}: session exited before kickoff could be delivered`,
    issueId,
  });
  throw new Error(`Agent ${state.id} exited before kickoff could be delivered`);
}

export type ResumeGateBlock =
  | { gate: 'paused'; reason: string; pausedReason?: string; yieldedByScheduler?: boolean }
  | { gate: 'troubled'; reason: string; troubledAt?: string }
  | { gate: 'stopped-by-user'; reason: string }
  | { gate: 'failure-backoff'; reason: string; consecutiveFailures: number };

export type ResumeIntent = 'autonomous' | 'operator-start' | 'message-delivery' | 'merge-preparation';

/** PAN-2668: messageAgent options — owesRework marks the message as pipeline
 *  feedback requiring rework (failed verification/review), which may re-drive
 *  a stopped-by-user agent that has a completed handoff. */
export interface MessageAgentRedriveOptions {
  owesRework?: boolean;
  /** PR #3870 review (PAN-3846): a confirmed delivery clears feedback_delivery_needs_you only with this intent. */
  feedbackRedelivery?: boolean;
  /**
   * Idempotency key threaded to the delivery door (PAN-2997). Keyed live
   * deliveries are deduplicated by the crash-independent delivery component
   * (supervisor key set / tmux session option), so a dashboard crash and
   * recovery can never inject the same keyed message twice.
   */
  dedupKey?: string;
  /**
   * PAN-4292: interrupt the running turn and send now (Claude Code send-now
   * chord). Refused, with nothing delivered or mailed, for a harness without
   * send-now steer, a remote agent, a keyed send, and a paused, suspended or
   * stopped agent (there is no running turn to interrupt).
   */
  steer?: boolean;
  /**
   * PAN-6286: who is sending, when it is not this process. Checked before anything happens to the
   * target (no resume, no mail), and again by the delivery door.
   */
  sender?: PromptSender;
}

export interface ResumeGateContext {
  hasCompletedHandoff?: boolean;
  owesRework?: boolean;
}

export type ResumeGateDecision =
  | { decision: 'proceed'; clearStoppedByUser?: true; clearYield?: true; overrideFailureBackoff?: true; warning?: string }
  | { decision: 'block'; reason: string; needsYou?: true }
  | { decision: 'queue-message'; reason: string };

/** Pure classification only. Call decideResumeGate before acting on the classified gate. */
export function getAgentResumeGateBlockReason(
  state: Pick<AgentState, 'paused' | 'pausedReason' | 'yieldedByScheduler' | 'troubled' | 'troubledAt' | 'stoppedByUser' | 'consecutiveFailures'>,
): ResumeGateBlock | undefined {
  if (state.paused === true) {
    return {
      gate: 'paused',
      reason: state.pausedReason ? `agent is paused (${state.pausedReason})` : 'agent is paused',
      pausedReason: state.pausedReason,
      yieldedByScheduler: state.yieldedByScheduler,
    };
  }
  if (state.troubled === true) {
    const failures = state.consecutiveFailures ?? 0;
    return {
      gate: 'troubled',
      reason: `agent is troubled (${failures} failure${failures === 1 ? '' : 's'})`,
      troubledAt: state.troubledAt,
    };
  }
  if (state.stoppedByUser === true) return { gate: 'stopped-by-user', reason: 'agent was stopped by the operator' };
  const failures = state.consecutiveFailures ?? 0;
  if (failures > 0) return {
    gate: 'failure-backoff',
    reason: `agent is in failure backoff (${failures} failure${failures === 1 ? '' : 's'})`,
    consecutiveFailures: failures,
  };
  return undefined;
}

/** Intent-aware policy over a classified gate. This function never mutates agent state. */
export function decideResumeGate(
  block: ResumeGateBlock | undefined,
  intent: ResumeIntent,
  context: ResumeGateContext = {},
): ResumeGateDecision {
  if (!block) return { decision: 'proceed' };
  if (intent === 'message-delivery') {
    // PAN-2668: pipeline feedback that owes rework is a re-drive, not a casual
    // message. The same completed-handoff exception as the autonomous intent
    // applies — otherwise verification/review feedback for an operator-stopped
    // agent is silently mailed to a queue nothing will ever drain.
    if (block.gate === 'stopped-by-user' && context.hasCompletedHandoff === true && context.owesRework === true) {
      return { decision: 'proceed', clearStoppedByUser: true };
    }
    return { decision: 'queue-message', reason: block.reason };
  }

  // PAN-3120: clicking MERGE is an explicit operator action on this issue, and
  // the polyrepo/rebase path NEEDS the work agent. A scheduler yield is a
  // resource pause the system chose on its own (self-clearing by design), so it
  // must never be what stops a merge the operator asked for. An operator's own
  // pause, or a troubled agent, still blocks — those are decisions/faults a
  // human should see rather than have silently overridden.
  if (intent === 'merge-preparation') {
    if (block.gate === 'paused') {
      if (block.yieldedByScheduler === true) return { decision: 'proceed', clearYield: true };
      return { decision: 'block', reason: `${block.reason}; run pan unpause before merging`, needsYou: true };
    }
    if (block.gate === 'troubled') {
      return { decision: 'block', reason: `${block.reason}; run pan untroubled after investigating the crash`, needsYou: true };
    }
    if (block.gate === 'stopped-by-user') return { decision: 'proceed', clearStoppedByUser: true };
    return { decision: 'proceed', overrideFailureBackoff: true, warning: `Merge preparation overrides ${block.reason}` };
  }

  if (intent === 'operator-start') {
    if (block.gate === 'paused') return { decision: 'block', reason: `${block.reason}; run pan unpause first` };
    if (block.gate === 'troubled') return { decision: 'block', reason: `${block.reason}; run pan untroubled first` };
    if (block.gate === 'stopped-by-user') return { decision: 'proceed', clearStoppedByUser: true };
    return {
      decision: 'proceed',
      overrideFailureBackoff: true,
      warning: `Operator start overrides ${block.reason}`,
    };
  }

  if (block.gate === 'stopped-by-user') {
    if (context.hasCompletedHandoff === true && context.owesRework === true) {
      return { decision: 'proceed', clearStoppedByUser: true };
    }
    return { decision: 'block', reason: block.reason, needsYou: true };
  }
  return { decision: 'block', reason: block.reason };
}

function assertAgentCanTransitionToRunning(state: AgentState): void {
  const decision = decideResumeGate(getAgentResumeGateBlockReason(state), 'operator-start');
  if (decision.decision === 'block') {
    throw new Error(`Cannot run ${state.id}: ${decision.reason}. Clear the gate before resuming.`);
  }
}

export function markAgentRunning(state: AgentState, options?: { preserveFailureTracking?: boolean }): void {
  assertAgentCanTransitionToRunning(state);
  // Clear before any mutation so a throw here leaves state.status untouched.
  clearSessionResetMarker(state.id);
  const oldStatus = state.status;
  state.status = 'running';
  // Codex activity comes from app-server notifications or rollout JSONL. A
  // synthetic spawn timestamp becomes permanently stale in the TUI fallback.
  if (state.harness !== 'codex') state.lastActivity = new Date().toISOString();
  if (options?.preserveFailureTracking !== true) {
    clearFailureTrackingFields(state);
  }
  delete state.stoppedAt;
  // Clear user-stop intent so a later crash/orphan can be auto-resumed. Without
  // this the flag is sticky across the stop→resume→crash sequence and autoResume
  // would permanently skip the agent on any subsequent orphan recovery.
  delete state.stoppedByUser;
  logAgentLifecycle(state.id, `status changed: ${oldStatus} → running (markAgentRunning)`);
}

function markAgentStopped(state: AgentState, cause: AgentStopCause): void {
  const oldStatus = state.status;
  state.status = 'stopped';
  state.stoppedAt = new Date().toISOString();
  if (cause === 'operator') {
    state.stoppedByUser = true;
  } else {
    // PAN-3324: a crash, OOM kill, or machinery-initiated stop is not operator
    // intent. Recording it as one engages the operator-stop gate, which turns a
    // transient resource event into a permanent stall no patrol can recover.
    delete state.stoppedByUser;
  }
  logAgentLifecycle(state.id, `status changed: ${oldStatus} → stopped (markAgentStopped, cause=${cause})`);
}

export function markAgentStoppedState(state: AgentState, cause: AgentStopCause = 'system'): AgentState {
  if (!state.id) {
    state.id = normalizeAgentId(state.issueId);
  }
  markAgentStopped(state, cause);
  return state;
}

export function markAgentRunningState(state: AgentState): AgentState {
  if (!state.id) {
    state.id = normalizeAgentId(state.issueId);
  }
  markAgentRunning(state);
  return state;
}

/** Test-only internals. Do not import outside of test files. */
export const __testInternals = { markAgentRunning, markAgentStopped };
