/**
 * IssueDataService — Central orchestrator for issue data
 *
 * Replaces the inline fetching in /api/issues with:
 * - Background polling per tracker on independent timers
 * - GitHub REST + ETags (304s are FREE, don't count against rate limit)
 * - Linear incremental fetching via updatedAt filter
 * - Rally TTL-based caching
 * - Change detection + event store push (via onIssuesChanged callback)
 * - Adaptive backoff on rate limit pressure
 * - Instant serve from cache (sub-100ms dashboard loads)
 */

import { Effect } from 'effect';
import { existsSync } from 'fs';
import { stat } from 'fs/promises';
import { join } from 'path';
import { mapGitHubStateToCanonical } from '../../../core/state-mapping.js';
import { CacheService, DEFAULT_TTLS, parseIntegerHeader } from './cache-service.js';
import { formatBackfilledIssue } from './issue-backfill-row.js';
import { resolveMissingIssue } from './issue-title-fallback.js';
import type { Issue as TrackerIssue } from '../../../lib/tracker/interface.js';
import { getGitHubConfig, getLinearApiKey, getRallyConfig, validateRallyConfig } from './tracker-config.js';
import { keepsIssueRow } from '../../../lib/tracker/foreign-github-issues.js';
import type { DerivedIssueState } from '@overdeck/contracts';
import { loadIssueStatesForProject } from '../../../lib/overdeck/derived-issue-state.js';
import { getBackendPanes } from './backend-inventory.js';
import { beginFullRead, NOT_A_FULL_READ } from './issue-states-known.js';
import { resolveProjectFromIssueSync } from '../../../lib/projects.js';
import { findPlan, readWorkspacePlan } from '../../../lib/xbrief/io.js';
import type { XBriefDocument } from '../../../lib/xbrief/types.js';
import { loadConfigSync } from '../../../lib/config-yaml.js';
import { withGitHubCaller } from '../../../lib/github-quota/caller-context.js';
import { createMeteredOctokit } from '../../../lib/github-quota/octokit-meter.js';
import { patRestPauseDelayMs, recordOctokitFailure, recordOctokitPage } from '../../../lib/github-quota/rest-meter.js';
import { displayStatusForCanonical, getCanonicalStatus, mapRallyStateToCanonical, shouldRefreshPlanningStateForIssue } from './issue-status-mapping.js';
export { displayStatusForCanonical, getCanonicalStatus, shouldRefreshPlanningStateForIssue } from './issue-status-mapping.js';
import { POLL_INTERVALS, computePollDelay, type PollIntervalReason } from './poll-cadence.js';

/**
 * Compute task progress counts from a cached plan document.
 * Exported for testing.
 */
export function computeTaskCounts(doc: XBriefDocument | null): { completed: number; total: number } | null {
  const items = doc?.plan?.items ?? [];
  if (items.length === 0) return null;
  return { completed: items.filter((i) => i.status === 'completed').length, total: items.length };
}

// Linear full refresh interval (safety net)
const LINEAR_FULL_REFRESH_MS = 5 * 60 * 1000; // 5 minutes

interface TrackerState {
  timer: ReturnType<typeof setTimeout> | null;
  currentInterval: number;
  lastFetchedIssues: any[];
  lastError: string | null;
  lastFetchedAt: string | null;
  /** Consecutive unchanged scheduled polls (PAN-4507); only GitHub advances it. */
  unchangedStreak: number;
  intervalReason: PollIntervalReason;
  nextPollAt: number | null;
  /** Bumped by resetPollCadence so an in-flight poll does not advance the streak. */
  cadenceGeneration: number;
}

interface GetIssuesCacheEntry {
  issues: any[];
  json: string | null;
}

/**
 * Cheap change detection for issue arrays.
 * Compares length + the most recent updatedAt timestamp instead of
 * serializing the entire array with JSON.stringify (which caused
 * 600-900ms event loop stalls on large issue sets).
 */
function issuesChanged(newIssues: any[], oldIssues: any[]): boolean {
  if (newIssues.length !== oldIssues.length) return true;
  if (newIssues.length === 0) return false;

  // Find the most recent updatedAt in each set
  let newMax = '';
  let oldMax = '';
  for (const issue of newIssues) {
    if (issue.updatedAt && issue.updatedAt > newMax) newMax = issue.updatedAt;
  }
  for (const issue of oldIssues) {
    if (issue.updatedAt && issue.updatedAt > oldMax) oldMax = issue.updatedAt;
  }
  return newMax !== oldMax;
}

/**
 * Compute planning-state for an issue via cheap filesystem checks.
 *
 * `isPlanningComplete()` resolves and parses the workspace's xBRIEF plan
 * file. Calling it for every issue on every getSnapshot — which happens once
 * per WS-RPC bootstrap and then every emitted snapshot — would do 870+ sync
 * disk reads per call and starve the dashboard event loop until WS clients
 * timeout. Cache by plan-file mtime so the read happens at most once per file
 * change.
 */
interface PlanningStateCacheEntry {
  result: {
    hasPlan: boolean;
    hasTasks: boolean;
    planningComplete: boolean;
    workspacePath: string;
    taskCounts: { completed: number; total: number } | null;
  };
  planMtimeMs: number; // -1 when no plan file existed at compute time
  continueMtimeMs: number; // -1 when no continue.json existed at compute time
}
const planningStateCache = new Map<string, PlanningStateCacheEntry>();

const planningStateRefreshInFlight = new Set<string>();
const PLANNING_REFRESH_CONCURRENCY = 4;
const PLANNING_FINISHED_STATUSES = new Set(['proposed', 'approved', 'pending', 'running', 'completed', 'blocked']);
const DAY_MS = 86_400_000;

function getCachedPlanningState(identifier: string): {
  hasPlan: boolean;
  hasTasks: boolean;
  planningComplete: boolean;
  workspacePath: string;
  taskCounts: { completed: number; total: number } | null;
} {
  try {
    const hit = planningStateCache.get(identifier)?.result;
    if (hit) return hit;
    const resolved = resolveProjectFromIssueSync(identifier);
    const projectPath = resolved?.projectPath ?? '';
    if (!projectPath) {
      return { hasPlan: false, hasTasks: false, planningComplete: false, workspacePath: '', taskCounts: null };
    }
    const workspacePath = join(projectPath, 'workspaces', `feature-${identifier.toLowerCase()}`);
    return { hasPlan: false, hasTasks: false, planningComplete: false, workspacePath, taskCounts: null };
  } catch {
    return { hasPlan: false, hasTasks: false, planningComplete: false, workspacePath: '', taskCounts: null };
  }
}

async function refreshPlanningState(identifier: string): Promise<boolean> {
  if (planningStateRefreshInFlight.has(identifier)) return false;
  planningStateRefreshInFlight.add(identifier);
  try {
    const resolved = resolveProjectFromIssueSync(identifier);
    const projectPath = resolved?.projectPath ?? '';
    if (!projectPath) return updatePlanningStateCache(identifier, {
      result: { hasPlan: false, hasTasks: false, planningComplete: false, workspacePath: '', taskCounts: null },
      planMtimeMs: -1,
      continueMtimeMs: -1,
    });

    const issueLower = identifier.toLowerCase();
    const workspacePath = join(projectPath, 'workspaces', `feature-${issueLower}`);
    if (!existsSync(workspacePath)) {
      return updatePlanningStateCache(identifier, {
        result: { hasPlan: false, hasTasks: false, planningComplete: false, workspacePath, taskCounts: null },
        planMtimeMs: -1,
        continueMtimeMs: -1,
      });
    }

    const planPath = await Effect.runPromise(findPlan(workspacePath));
    let planMtimeMs = -1;
    if (planPath) {
      try {
        planMtimeMs = (await stat(planPath)).mtimeMs;
      } catch {
        planMtimeMs = -1;
      }
    }

    const continuePath = join(workspacePath, '.pan', 'continue.json');
    let continueMtimeMs = -1;
    try {
      continueMtimeMs = (await stat(continuePath)).mtimeMs;
    } catch {
      continueMtimeMs = -1;
    }

    const cached = planningStateCache.get(identifier);
    if (cached && cached.planMtimeMs === planMtimeMs && cached.continueMtimeMs === continueMtimeMs && cached.result.workspacePath === workspacePath) {
      return false;
    }

    const doc = planPath ? await Effect.runPromise(readWorkspacePlan(workspacePath)) : null;
    const planningComplete = doc?.plan?.status ? PLANNING_FINISHED_STATUSES.has(doc.plan.status) : false;
    const taskCounts = computeTaskCounts(doc);
    return updatePlanningStateCache(identifier, {
      result: { hasPlan: planPath !== null, hasTasks: planningComplete, planningComplete, workspacePath, taskCounts },
      planMtimeMs,
      continueMtimeMs,
    });
  } catch {
    return updatePlanningStateCache(identifier, {
      result: { hasPlan: false, hasTasks: false, planningComplete: false, workspacePath: '', taskCounts: null },
      planMtimeMs: -1,
      continueMtimeMs: -1,
    });
  } finally {
    planningStateRefreshInFlight.delete(identifier);
  }
}

function updatePlanningStateCache(identifier: string, entry: PlanningStateCacheEntry): boolean {
  const prev = planningStateCache.get(identifier);
  const changed = !prev
    || prev.planMtimeMs !== entry.planMtimeMs
    || prev.continueMtimeMs !== entry.continueMtimeMs
    || JSON.stringify(prev.result) !== JSON.stringify(entry.result);
  planningStateCache.set(identifier, entry);
  return changed;
}

export class IssueDataService {
  private cache: CacheService;
  private loadConfig: typeof loadConfigSync;
  private trackers: Record<string, TrackerState> = {};
  private linearLastFullRefresh = 0;
  private started = false;
  private shadowStateModule: any = null;
  /** In-memory snapshot of shadow states, refreshed asynchronously. The hot
   * path (`getIssues`) reads from this map — no disk I/O on every request. */
  private shadowStatesCache: Map<string, any> = new Map();
  /**
   * PAN-3917 FR-6/FR-12: the derived pipeline state per issue, refreshed
   * asynchronously off the tracker poll. This is a read-through cache of a
   * computed value, never a stored status — nothing here is written back.
   */
  private derivedStatesCache: Record<string, DerivedIssueState> = {};
  private _onIssuesChanged: ((issues: unknown[]) => void) | null = null;
  private _onDerivedStatesChanged: ((changed: readonly DerivedIssueState[]) => void) | null = null;
  private planningSnapshotQueued = false;
  private planningRefreshQueue: string[] = [];
  private planningRefreshQueued = new Set<string>();
  private planningRefreshActive = 0;
  private derivedRefreshQueued = false;
  private derivedRefreshIssueIds = new Set<string>();
  private derivedRefreshFull = false; // PAN-7255: the queued run has every cached issue.
  // PAN-5224: a run never overwrites a later-started one.
  private derivedRefreshRun = 0;
  private derivedWrittenRun = new Map<string, number>();
  private getIssuesCache = new Map<string, GetIssuesCacheEntry>();
  /** Issues resolved on demand after aging out of the tracker sync window
   * (PAN-3659). Keyed by uppercase identifier; merged into computeIssues and
   * pruned when the windowed poll covers the issue again. */
  private backfilledIssues = new Map<string, any>();
  private backfillInFlight = new Map<string, Promise<void>>();

  /** Register a callback invoked whenever issue data changes (PAN-433). */
  onIssuesChanged(fn: (issues: unknown[]) => void): void {
    this._onIssuesChanged = fn;
  }

  constructor(cache: CacheService, options?: { loadConfig?: typeof loadConfigSync }) {
    this.cache = cache;
    this.loadConfig = options?.loadConfig ?? loadConfigSync;

    for (const tracker of ['github', 'linear', 'rally', 'jira'] as const) {
      this.trackers[tracker] = {
        timer: null,
        currentInterval: POLL_INTERVALS[tracker].default,
        lastFetchedIssues: [],
        lastError: null,
        lastFetchedAt: null,
        unchangedStreak: 0,
        intervalReason: 'default',
        nextPollAt: null,
        cadenceGeneration: 0,
      };
    }
  }

  /**
   * Start background polling. Returns immediately after loading cached data.
   * API fetches run in the background and push incremental updates.
   *
   * `skipPolling` (PAN-1817): load the SQLite cache and serve read-only, but
   * start NO recurring tracker fetches. Peer dashboards running inside workspace
   * containers (OVERDECK_DISABLE_DEACON=1) MUST use this — otherwise every
   * workspace container becomes an independent Linear/GitHub poller hammering
   * the single shared API key, which exhausted Linear's 2500/hr quota when
   * ~17 container pollers ran at once.
   */
  async start(options?: { skipPolling?: boolean }): Promise<void> {
    if (this.started) return;
    this.started = true;

    // Pre-load shadow state module
    await this.ensureShadowStateLoaded();

    // Load any cached data from SQLite so getIssues() works instantly
    this.loadCachedData();

    // Push snapshot immediately with stale cached data so read model has
    // something to work with before the background fetches complete.
    this.pushSnapshot();

    if (options?.skipPolling) {
      console.log('[IssueDataService] Tracker polling DISABLED (peer dashboard / OVERDECK_DISABLE_DEACON=1) — serving cached issues only, zero tracker API calls (PAN-1817)');
      return;
    }

    // Kick off all tracker fetches in the background — do NOT await.
    // Each poll calls pushUpdated() when done → incremental client updates.
    void Promise.allSettled([
      this.pollGitHub(),
      this.pollLinear(),
      this.pollRally(),
      this.pollJira(),
    ]).then(() => {
      // Final snapshot push after all initial fetches complete
      this.pushSnapshot();
      // Start recurring timers (after first fetch completes)
      this.scheduleNext('github');
      this.scheduleNext('linear');
      this.scheduleNext('rally');
      this.scheduleNext('jira');
    });
  }

  /**
   * Stop all polling timers.
   */
  stop(): void {
    this.started = false;
    for (const state of Object.values(this.trackers)) {
      if (state.timer) {
        clearTimeout(state.timer);
        state.timer = null;
      }
    }
  }

  /**
   * Clear all cached issue data and trigger a fresh re-fetch from all trackers.
   */
  async clearCacheAndRefresh(): Promise<void> {
    // Clear SQLite + L1 cache for all trackers
    for (const tracker of ['github', 'linear', 'rally', 'jira']) {
      this.cache.invalidate(tracker);
      this.trackers[tracker].lastFetchedIssues = [];
      this.trackers[tracker].lastFetchedAt = null;
      this.trackers[tracker].lastError = null;
    }
    console.log('[IssueDataService] Cache cleared — re-fetching all trackers');
    // Re-fetch all trackers
    await Promise.allSettled([
      this.pollGitHub(),
      this.pollLinear(),
      this.pollRally(),
      this.pollJira(),
    ]);
    this.pushSnapshot();
    for (const tracker of ['github', 'linear', 'rally', 'jira']) this.resetPollCadence(tracker);
  }

  /**
   * PAN-4507: return a tracker to its default cadence. Zeroes the unchanged streak and
   * re-arms the timer only when the armed poll is further away than the default
   * interval, so repeated resets never postpone a due poll. Never polls and never
   * touches the cache, so stored ETags keep conditional requests free.
   */
  resetPollCadence(tracker: string): void {
    const state = this.trackers[tracker];
    const intervals = POLL_INTERVALS[tracker as keyof typeof POLL_INTERVALS];
    if (!state || !intervals) return;
    state.unchangedStreak = 0;
    state.cadenceGeneration++;
    if (this.started && state.timer && state.nextPollAt !== null && state.nextPollAt - Date.now() > intervals.default) {
      clearTimeout(state.timer);
      state.timer = null;
      this.scheduleNext(tracker);
    }
  }

  /**
   * Look up which tracker an issue belongs to by its identifier.
   * Returns 'github' | 'linear' | 'rally' | 'jira' | null.
   */
  getIssueSource(identifier: string): 'github' | 'linear' | 'rally' | 'jira' | null {
    const id = identifier.toLowerCase();
    for (const [trackerName, state] of Object.entries(this.trackers)) {
      for (const issue of state.lastFetchedIssues) {
        if ((issue.identifier || '').toLowerCase() === id) {
          return trackerName as 'github' | 'linear' | 'rally' | 'jira';
        }
      }
    }
    return null;
  }

  /**
   * Get all issues from cache. Applies shadow state and filtering.
   * This is the hot path — must be fast.
   */
  getIssues(options?: { cycle?: string; includeCompleted?: boolean }): any[] {
    return this.getIssuesCacheEntry(options).issues;
  }

  getIssuesJson(options?: { cycle?: string; includeCompleted?: boolean }): string {
    const entry = this.getIssuesCacheEntry(options);
    if (entry.json === null) {
      entry.json = JSON.stringify(entry.issues);
    }
    return entry.json;
  }

  private getIssuesCacheEntry(options?: { cycle?: string; includeCompleted?: boolean }): GetIssuesCacheEntry {
    const key = this.getIssuesCacheKey(options);
    const cached = this.getIssuesCache.get(key);
    if (cached) return cached;

    const issues = this.computeIssues(options);
    if (process.env.NODE_ENV !== 'production') {
      Object.freeze(issues);
    }
    const entry: GetIssuesCacheEntry = { issues, json: null };
    this.getIssuesCache.set(key, entry);
    return entry;
  }

  private getIssuesCacheKey(options?: { cycle?: string; includeCompleted?: boolean }): string {
    return `${options?.cycle ?? 'current'}|${options?.includeCompleted === true}`;
  }

  private invalidateGetIssuesCache(): void {
    this.getIssuesCache.clear();
  }

  private computeIssues(options?: { cycle?: string; includeCompleted?: boolean }): any[] {
    let allIssues = [
      ...this.trackers.github.lastFetchedIssues,
      ...this.trackers.linear.lastFetchedIssues,
      ...this.trackers.rally.lastFetchedIssues,
      ...this.trackers.jira.lastFetchedIssues,
    ];

    // Merge issues backfilled on demand (PAN-3659). Fetched rows win on
    // identifier collision; pruneBackfilledIssues removes the overlap on the
    // next pushUpdated, this only guards the in-between window.
    if (this.backfilledIssues.size > 0) {
      const fetchedKeys = new Set(
        allIssues.map((issue) => issue?.identifier?.toLowerCase()).filter(Boolean),
      );
      for (const row of this.backfilledIssues.values()) {
        if (!fetchedKeys.has(row.identifier.toLowerCase())) allIssues.push(row);
      }
    }

    // Merge shadow state from the in-memory cache. The cache is refreshed
    // asynchronously by `refreshShadowStatesCache()` — we never hit disk here,
    // keeping `getIssues()` (a hot path) off the event-loop-blocking path.
    try {
      allIssues = allIssues.map(issue => {
        const shadowState = this.shadowStatesCache.get(issue.identifier.toLowerCase());
        if (shadowState) {
          return {
            ...issue,
            shadowStatus: shadowState.shadowStatus,
            targetCanonicalState: shadowState.targetCanonicalState,
            shadowedAt: shadowState.shadowedAt,
            shadowTrackerStatus: shadowState.trackerStatus,
          };
        }
        return { ...issue, shadowStatus: null, targetCanonicalState: null };
      });
    } catch (e) {
      allIssues = allIssues.map(issue => ({ ...issue, shadowStatus: null }));
    }

    // Show all completed issues (label-based dismissal will be added later)

    // Apply cycle filter using canonical status mapping
    const cycle = options?.cycle ?? 'current';
    if (cycle === 'current') {
      // Current cycle: exclude Backlog and Canceled items, only show active cycle work
      allIssues = allIssues.filter(issue => {
        const canonical = getCanonicalStatus(issue.status);
        return canonical !== 'backlog' && canonical !== 'canceled';
      });
    } else if (cycle === 'backlog') {
      // Backlog view: only show Backlog items (including Triage, Unknown)
      allIssues = allIssues.filter(issue => {
        const canonical = getCanonicalStatus(issue.status, issue.stateType);
        return canonical === 'backlog';
      });
    } else if (cycle === 'canceled') {
      // Canceled view: only show Canceled items (Canceled, Duplicate, Won't Do)
      allIssues = allIssues.filter(issue => {
        const canonical = getCanonicalStatus(issue.status);
        return canonical === 'canceled';
      });
    }
    // cycle === 'all': no additional filtering, show everything

    // Augment with the derived pipeline state (PAN-3917 FR-6). `pipelineState`
    // replaces the six status fields; `attention`, `pr`, and `branch` come
    // along so a row can render without a second request.
    allIssues = allIssues.map(issue => {
      const canonical = getCanonicalStatus(issue.state ?? issue.canonicalStatus ?? issue.status, issue.stateType);
      const key = issue.identifier?.toUpperCase();
      const derived = key ? this.derivedStatesCache[key] : null;
      if (!derived) return issue;

      const enriched = {
        ...issue,
        pipelineState: derived.state,
        ...(derived.attention ? { attention: derived.attention } : {}),
        ...(derived.pr ? { pr: derived.pr } : {}),
        ...(derived.branch ? { branch: derived.branch } : {}),
      };
      // A merged PR on an issue the tracker has not closed yet is
      // "verifying on main" — the same projection the merge-status cache used
      // to make, now sourced from the forge.
      if (derived.state === 'merged' && canonical !== 'done' && canonical !== 'canceled') {
        return { ...enriched, status: 'Verifying', canonicalStatus: 'verifying_on_main', state: 'verifying_on_main' };
      }
      return enriched;
    });

    // Enrich with cached planning-state only. Refresh work is scheduled by tracker updates.
    allIssues = allIssues.map(issue => {
      const ps = getCachedPlanningState(issue.identifier);
      return {
        ...issue,
        hasPlan: ps.hasPlan,
        hasTasks: ps.hasTasks,
        planningComplete: ps.planningComplete,
        workspacePath: ps.workspacePath || undefined,
        taskCounts: ps.taskCounts,
      };
    });

    const updatedAtMs = new Map<any, number>();
    for (const issue of allIssues) {
      updatedAtMs.set(issue, Date.parse(issue.updatedAt) || 0);
    }
    allIssues.sort((a, b) => (updatedAtMs.get(b) ?? 0) - (updatedAtMs.get(a) ?? 0));

    return allIssues;
  }

  /**
   * Invalidate a tracker's cache and trigger immediate re-poll.
   * Called after mutations (move-status, label changes, etc.)
   */
  /**
   * Immediately patch a cached issue and push the update to all clients.
   * Use this after any state mutation so the dashboard reflects the change
   * instantly without waiting for the next poll cycle.
   *
   * @param identifier - Issue identifier (e.g. "MIN-734", "PAN-302")
   * @param patch - Fields to merge into the cached issue object
   */
  patchIssue(identifier: string, patch: Record<string, any>): void {
    const id = identifier.toLowerCase();
    if (keepsIssueRow(identifier)) {
      // PAN-7108: the tracker owns this ticket's status — never cache a status Overdeck meant to write.
      const { status, state: _state, stateType, canonicalStatus, targetCanonicalState, completedAt, labels, ...rest } = patch;
      patch = rest;
      if (Object.keys(patch).length === 0) {
        // CodeRabbit (thread 5039870480): the caller (close-out) still needs a
        // derived-state refresh even though every field it sent was stripped,
        // or cached ticket.closedOut facts go stale and Close Out stays offered.
        this.scheduleDerivedStateRefreshForIssues([{ identifier }]);
        return;
      }
    }
    for (const state of Object.values(this.trackers)) {
      const idx = state.lastFetchedIssues.findIndex(
        (i: any) => (i.identifier || '').toLowerCase() === id
      );
      if (idx !== -1) {
        state.lastFetchedIssues[idx] = { ...state.lastFetchedIssues[idx], ...patch };
        this.pushUpdated();
        return;
      }
    }
    // Issue not in cache yet (e.g. just created) — trigger a full refresh instead
    const source = patch.source || 'linear';
    this.invalidateTracker(source).catch(() => {});
  }

  async invalidateTracker(tracker: string): Promise<void> {
    this.cache.invalidate(tracker);

    // Force full refresh on next poll (not incremental) so new issues
    // added to the cycle externally are discovered immediately
    if (tracker === 'linear') {
      this.linearLastFullRefresh = 0;
    }

    // Cancel current timer and fetch immediately
    const state = this.trackers[tracker];
    if (state?.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }

    switch (tracker) {
      case 'github': await this.pollGitHub(); break;
      case 'linear': await this.pollLinear(); break;
      case 'rally': await this.pollRally(); break;
      case 'jira': await this.pollJira(); break;
    }

    this.pushSnapshot();
    if (state) state.unchangedStreak = 0;
    this.scheduleNext(tracker);
  }

  /**
   * Get diagnostics for /api/cache-status endpoint.
   */
  getDiagnostics(): Record<string, any> {
    const result: Record<string, any> = {};
    for (const [tracker, state] of Object.entries(this.trackers)) {
      const limit = this.cache.getRateLimit(tracker);
      const intervals = POLL_INTERVALS[tracker as keyof typeof POLL_INTERVALS];
      const backoffMs = intervals ? this.cache.getBackoffMs(tracker, intervals.default) : 0;
      const suspendMs = this.cache.getSuspensionMs(tracker);
      result[tracker] = {
        remaining: limit?.remaining ?? null,
        total: limit?.total ?? null,
        backoffMs,
        suspendedUntil: suspendMs > 0 ? new Date(Date.now() + suspendMs).toISOString() : null,
        rateLimited: suspendMs > 0,
        pollInterval: state.currentInterval,
        pollIntervalReason: state.intervalReason,
        unchangedStreak: state.unchangedStreak,
        nextPollAt: state.nextPollAt === null ? null : new Date(state.nextPollAt).toISOString(),
        lastFetched: state.lastFetchedAt,
        lastError: state.lastError,
        issueCount: state.lastFetchedIssues.length,
      };
    }
    return result;
  }

  // ---------------------------------------------------------------
  // Private: polling methods
  // ---------------------------------------------------------------

  private scheduleNext(tracker: string): void {
    const state = this.trackers[tracker];
    if (!this.started || !state) return;

    // Compute effective interval with backoff
    const intervals = POLL_INTERVALS[tracker as keyof typeof POLL_INTERVALS];
    if (!intervals) return;

    // At most one armed timer per tracker.
    if (state.timer) clearTimeout(state.timer);
    let delayMs: number;
    try {
      // PAN-4507: unchanged backoff vs rate-limit backoff, then suspension (waits for the
      // rate-limit reset, past intervals.max) and the PAN-4264 PAT REST pause.
      const next = computePollDelay({
        intervals,
        unchangedStreak: state.unchangedStreak,
        rateBackoffMs: this.cache.getBackoffMs(tracker, intervals.default),
        suspendMs: this.cache.getSuspensionMs(tracker),
        quotaPauseMs: tracker === 'github' ? patRestPauseDelayMs() : 0,
      });
      delayMs = next.delayMs;
      state.intervalReason = next.reason;
      if (next.reason === 'rate-limit-suspended') {
        console.warn(`[IssueDataService] ${tracker} tracker suspended until rate-limit reset; next poll in ${delayMs}ms`);
      }
    } catch (err: any) {
      console.error(`[IssueDataService] Cache read failed for ${tracker}; falling back to default interval:`, err.message);
      delayMs = intervals.default;
      state.intervalReason = 'default';
      const pauseMs = tracker === 'github' ? patRestPauseDelayMs() : 0;
      if (pauseMs > delayMs) {
        delayMs = pauseMs;
        state.intervalReason = 'quota-pause';
      }
    }
    state.currentInterval = delayMs;
    state.nextPollAt = Date.now() + delayMs;

    state.timer = setTimeout(async () => {
      state.timer = null;
      state.nextPollAt = null;
      const generation = state.cadenceGeneration;
      try {
        switch (tracker) {
          case 'github': {
            // Only scheduled polls move the streak; a skipped poll (null) or a throw leaves it.
            const changed = await this.pollGitHub();
            if (changed === true) state.unchangedStreak = 0;
            else if (changed === false && state.cadenceGeneration === generation) state.unchangedStreak++;
            break;
          }
          case 'linear': await this.pollLinear(); break;
          case 'rally': await this.pollRally(); break;
          case 'jira': await this.pollJira(); break;
        }
      } catch (err: any) {
        console.error(`[IssueDataService] Error polling ${tracker}:`, err.message);
        state.lastError = err.message;
      }
      this.scheduleNext(tracker);
    }, delayMs);
  }

  private async ensureShadowStateLoaded(): Promise<void> {
    if (this.shadowStateModule) return;
    try {
      this.shadowStateModule = await import('../../../lib/shadow-state.js');
      await this.refreshShadowStatesCache();
    } catch {
      // Shadow state not available — issues will work without it
    }
  }

  /**
   * Populate the in-memory shadow-state cache by reading all shadow files
   * off the event loop (via fs/promises). Call after any write that may
   * have changed shadow state for any issue.
   */
  async refreshShadowStatesCache(): Promise<void> {
    if (!this.shadowStateModule) return;
    try {
      const states: Array<{ issueId: string; [k: string]: any }> =
        await this.shadowStateModule.listShadowedIssues();
      const next = new Map<string, any>();
      for (const state of states) {
        next.set(state.issueId.toLowerCase(), state);
      }
      this.shadowStatesCache = next;
    } catch {
      // Non-fatal — keep the previous cache
    }
  }

  private loadCachedData(): void {
    // Build a lookup of repo → prefix from current config for re-stamping stale identifiers
    const repoPrefixMap = new Map<string, string>();
    try {
      const ghConfig = getGitHubConfig();
      if (ghConfig) {
        for (const { owner, repo, prefix } of ghConfig.repos) {
          repoPrefixMap.set(`${owner}/${repo}`, prefix || repo.toUpperCase());
        }
      }
    } catch { /* ignore */ }

    for (const tracker of ['github', 'linear', 'rally', 'jira']) {
      const cached = this.cache.getStale(tracker, 'issues');
      if (cached?.data) {
        // Sanitize stale Rally cache: rawTrackerState may be an object from pre-PAN-201 data
        if (tracker === 'rally') {
          let sanitizedCount = 0;
          cached.data = cached.data.map((issue: any) => {
            if (typeof issue.rawTrackerState === 'object' && issue.rawTrackerState !== null) {
              sanitizedCount++;
              return {
                ...issue,
                rawTrackerState: issue.rawTrackerState.Name || issue.rawTrackerState._refObjectName || 'Defined',
              };
            }
            return issue;
          });
          if (sanitizedCount > 0) {
            console.warn(`[IssueDataService] Rally cache: sanitized ${sanitizedCount} issues with object rawTrackerState (PAN-201)`);
          }
        }
        // Re-stamp GitHub identifiers in case prefix config changed since cache was written
        if (tracker === 'github') {
          cached.data = cached.data.map((issue: any) => {
            const repoKey = issue.sourceRepo;
            const prefix = repoKey ? repoPrefixMap.get(repoKey) : undefined;
            if (prefix) {
              // Extract issue number from id (github-owner-repo-NUMBER) or identifier (PREFIX-NUMBER)
              const issueNum = issue.id?.match(/-(\d+)$/)?.[1] || issue.identifier?.match(/-(\d+)$/)?.[1];
              if (issueNum) {
                const expectedId = `${prefix}-${issueNum}`;
                if (issue.identifier !== expectedId) {
                  return { ...issue, identifier: expectedId };
                }
              }
            }
            return issue;
          });
        }
        this.trackers[tracker].lastFetchedIssues = cached.data;
        this.trackers[tracker].lastFetchedAt = cached.lastFetchedAt;
      }
    }
    const cachedIssues = this.getCachedTrackerIssues();
    this.schedulePlanningRefreshForIssues(cachedIssues);
    this.scheduleDerivedStateRefreshForIssues(cachedIssues, cachedIssues.length > 0);
  }

  private pushSnapshot(): void {
    this.invalidateGetIssuesCache();
    this._onIssuesChanged?.(this.getIssues());
  }

  private pushUpdated(): void {
    this.invalidateGetIssuesCache();
    this.pruneBackfilledIssues();
    const cachedIssues = this.getCachedTrackerIssues();
    this.schedulePlanningRefreshForIssues(cachedIssues);
    this.scheduleDerivedStateRefreshForIssues([...cachedIssues, ...this.backfilledIssues.values()], cachedIssues.length > 0); // PAN-5310: backfilled rows too; alone they are no full read (PAN-7255)
    this._onIssuesChanged?.(this.getIssues());
  }

  /**
   * PAN-3659: ensure an issue that aged out of the tracker sync window still
   * appears in getIssues(). The GitHub poll only fetches closed issues
   * updated within `closedWindowDays`, so an issue closed longer ago vanishes
   * from the read model and the issue view falls back to "Issue details"
   * instead of the title. This resolves the issue once through the tracker's
   * getIssue door (memoized in issue-title-fallback), adapts it to the
   * dashboard shape, and holds it in a bucket that survives windowed polls
   * until the poll covers the issue again. Fire-and-forget safe: concurrent
   * and repeat calls share one in-flight resolution.
   */
  async backfillIssue(issueId: string): Promise<void> {
    const key = issueId.trim().toUpperCase();
    if (!key) return;
    // PAN-6923: only a poll clears this, not an earlier backfilled row — an
    // open row a poll never covered can still close, and rereadOpen notices.
    if (this.hasPolledIssue(key)) return;

    let pending = this.backfillInFlight.get(key);
    if (!pending) {
      pending = (async () => {
        const issue = await resolveMissingIssue(key, { rereadOpen: true });
        if (!issue || this.hasPolledIssue(key)) return;
        // An unchanged reread keeps the row's identity; no snapshot to push.
        if (this.backfilledIssues.get(key)?.updatedAt === issue.updatedAt) return;
        this.backfilledIssues.set(key, formatBackfilledIssue(issue, key));
        this.pushUpdated();
      })()
        .catch(() => { /* resolution failures are memoized downstream */ })
        .finally(() => this.backfillInFlight.delete(key));
      this.backfillInFlight.set(key, pending);
    }
    return pending;
  }

  /** PAN-6887: show an issue Overdeck just created before any poll returns it. */
  addCreatedIssue(issue: TrackerIssue, issueId: string): void {
    const key = issueId.trim().toUpperCase();
    if (!key || this.hasIssueByIdentifier(key)) return;
    this.backfilledIssues.set(key, formatBackfilledIssue(issue, key));
    this.pushUpdated();
  }

  /** PAN-6923: the poll part alone, so `backfillIssue` can ask it without the earlier-backfilled-row half. */
  private hasPolledIssue(uppercaseIdentifier: string): boolean {
    const lower = uppercaseIdentifier.toLowerCase();
    for (const tracker of ['github', 'linear', 'rally', 'jira'] as const) {
      if (this.trackers[tracker]?.lastFetchedIssues.some(
        (issue: any) => issue?.identifier?.toLowerCase() === lower,
      )) {
        return true;
      }
    }
    return false;
  }

  private hasIssueByIdentifier(uppercaseIdentifier: string): boolean {
    return this.hasPolledIssue(uppercaseIdentifier) || this.backfilledIssues.has(uppercaseIdentifier);
  }

  /** Drop backfilled rows the windowed poll now covers again. */
  private pruneBackfilledIssues(): void {
    if (this.backfilledIssues.size === 0) return;
    const fetched = new Set<string>();
    for (const tracker of ['github', 'linear', 'rally', 'jira'] as const) {
      for (const issue of this.trackers[tracker]?.lastFetchedIssues ?? []) {
        const identifier = issue?.identifier?.toLowerCase();
        if (identifier) fetched.add(identifier);
      }
    }
    for (const key of [...this.backfilledIssues.keys()]) {
      if (fetched.has(key.toLowerCase())) this.backfilledIssues.delete(key);
    }
  }

  getCachedTrackerIssues(): any[] {
    return [
      ...this.trackers.github.lastFetchedIssues,
      ...this.trackers.linear.lastFetchedIssues,
      ...this.trackers.rally.lastFetchedIssues,
      ...this.trackers.jira.lastFetchedIssues,
    ];
  }

  private schedulePlanningRefreshForIssues(issues: any[]): void {
    for (const issue of issues) {
      const identifier = typeof issue?.identifier === 'string' ? issue.identifier : '';
      if (!shouldRefreshPlanningStateForIssue(issue)) continue;
      if (!identifier || this.planningRefreshQueued.has(identifier) || planningStateRefreshInFlight.has(identifier)) continue;
      this.planningRefreshQueued.add(identifier);
      this.planningRefreshQueue.push(identifier);
    }
    this.drainPlanningRefreshQueue();
  }

  private drainPlanningRefreshQueue(): void {
    while (this.planningRefreshActive < PLANNING_REFRESH_CONCURRENCY && this.planningRefreshQueue.length > 0) {
      const identifier = this.planningRefreshQueue.shift()!;
      this.planningRefreshQueued.delete(identifier);
      this.planningRefreshActive++;
      void refreshPlanningState(identifier).then((changed) => {
        if (changed) this.queuePlanningSnapshot();
      }).finally(() => {
        this.planningRefreshActive--;
        this.drainPlanningRefreshQueue();
      });
    }
  }

  private queuePlanningSnapshot(): void {
    if (this.planningSnapshotQueued) return;
    this.planningSnapshotQueued = true;
    setTimeout(() => {
      this.planningSnapshotQueued = false;
      if (this.started) this.pushSnapshot();
    }, 50);
  }

  /**
   * Refresh the derived pipeline state for the issues a tracker poll touched.
   * Grouped by project so each repo costs one cached forge listing and one
   * backend-inventory read, never one `gh` invocation per issue.
   */
  scheduleDerivedStateRefreshForIssues(issues: any[], allCached = false): void {
    this.derivedRefreshFull ||= allCached;
    for (const issue of issues) {
      const identifier = typeof issue?.identifier === 'string' ? issue.identifier : '';
      if (identifier) this.derivedRefreshIssueIds.add(identifier);
    }
    if (this.derivedRefreshQueued || this.derivedRefreshIssueIds.size === 0) return;
    this.derivedRefreshQueued = true;
    setImmediate(() => {
      this.derivedRefreshQueued = false;
      const issueIds = [...this.derivedRefreshIssueIds];
      this.derivedRefreshIssueIds.clear();
      const full = this.derivedRefreshFull;
      this.derivedRefreshFull = false;
      void this.refreshDerivedStates(issueIds, full);
    });
  }

  private async refreshDerivedStates(issueIds: readonly string[], full = false): Promise<void> {
    const run = ++this.derivedRefreshRun; // PAN-5224: a run never overwrites a later-started one
    const byProject = new Map<string, string[]>();
    const keyOf = new Map<string, string>();
    const issues: Record<string, { open: boolean; labels: readonly string[] } | null> = {};
    for (const raw of issueIds) {
      const issueId = raw.toUpperCase();
      const project = resolveProjectFromIssueSync(issueId);
      if (!project) continue;
      byProject.set(project.projectPath, [...(byProject.get(project.projectPath) ?? []), issueId]);
      keyOf.set(project.projectPath, project.projectKey);
      issues[issueId] = this.getTrackerIssue(issueId);
    }

    let changed = false;
    const read = full ? beginFullRead(keyOf.values()) : NOT_A_FULL_READ;
    for (const [projectPath, ids] of byProject) {
      const changedStates: DerivedIssueState[] = [];
      const key = keyOf.get(projectPath)!;
      read.started(key);
      try {
        const states = await loadIssueStatesForProject(projectPath, ids, { issues, panes: await getBackendPanes(), perIssuePrIds: new Set(this.backfilledIssues.keys()) });
        for (const [issueId, state] of states) {
          if ((this.derivedWrittenRun.get(issueId) ?? 0) > run) continue;
          this.derivedWrittenRun.set(issueId, run);
          const previous = this.derivedStatesCache[issueId];
          this.derivedStatesCache[issueId] = state;
          if (previous && JSON.stringify(previous) === JSON.stringify(state)) continue;
          changedStates.push(state);
          changed = true;
        }
        if (changedStates.length > 0) this._onDerivedStatesChanged?.(changedStates);
        read.known(key);
      } catch {
        // A forge or git read failed for this project — keep the previous
        // answer rather than blanking every row.
        read.failed(key);
      }
    }
    if (changed && this.started) this.pushSnapshot();
  }

  /** The cached tracker row the FR-6 derivation reads; null = no tracker has it (unknown, never "open"). */
  getTrackerIssue(identifier: string): { open: boolean; labels: readonly string[]; title?: string; status?: string } | null {
    const issue = this.findIssueByIdentifier(identifier.toUpperCase());
    if (!issue) return null;
    const canonical = getCanonicalStatus(issue.state ?? issue.canonicalStatus ?? issue.status, issue.stateType);
    const raw: any[] = Array.isArray(issue.labels) ? issue.labels : [];
    // PAN-7108: the tracker's own status name — rawTrackerState for Jira/Rally,
    // the Linear state name otherwise. statusIsSynthesized (CodeRabbit thread
    // 5039870488) marks a backfilled row whose status is Overdeck's own label,
    // not the tracker's — omit it rather than report it as tracker-reported.
    const status = issue.rawTrackerState ?? (issue.statusIsSynthesized ? undefined : issue.status);
    return {
      open: canonical !== 'done' && canonical !== 'canceled',
      labels: raw.map((l) => (typeof l === 'string' ? l : l?.name)).filter(Boolean),
      ...(typeof issue.title === 'string' && issue.title ? { title: issue.title } : {}),
      ...(typeof status === 'string' && status ? { status } : {}),
    };
  }

  /** The cached tracker row for an identifier, across every tracker. */
  private findIssueByIdentifier(uppercaseIdentifier: string): any | null {
    for (const state of Object.values(this.trackers)) {
      const found = state.lastFetchedIssues.find(
        (issue: any) => (issue?.identifier ?? '').toUpperCase() === uppercaseIdentifier,
      );
      if (found) return found;
    }
    return this.backfilledIssues.get(uppercaseIdentifier) ?? null;
  }

  /** The derived pipeline state for one issue, or null before the first refresh. */
  getDerivedState(identifier: string): DerivedIssueState | null {
    return this.derivedStatesCache[identifier.toUpperCase()] ?? null;
  }

  /** Every derived pipeline state computed so far. Seeds the dashboard snapshot. */
  listDerivedStates(): DerivedIssueState[] {
    return Object.values(this.derivedStatesCache);
  }

  /** Called with the rows whose derived state actually changed (PAN-3917 FR-6). */
  onDerivedStatesChanged(fn: (changed: readonly DerivedIssueState[]) => void): void {
    this._onDerivedStatesChanged = fn;
  }

  private pushMeta(): void {
    // Diagnostics are served via GET /api/issues/diagnostics — no push needed
  }

  // ---------------------------------------------------------------
  // GitHub polling — uses Octokit REST + ETags (304 = FREE)
  // ---------------------------------------------------------------

  /** Resolves to whether the issue list changed, or null when the poll was skipped. */
  private async pollGitHub(): Promise<boolean | null> {
    // PAN-4264: the issue poller is non-essential — skip GitHub during a PAT REST pause.
    if (patRestPauseDelayMs() > 0) return null;
    return withGitHubCaller('issue-poller', () => this.pollGitHubRepos());
  }

  private async pollGitHubRepos(): Promise<boolean | null> {
    const config = getGitHubConfig();
    if (!config) {
      this.trackers.github.lastFetchedIssues = [];
      return null;
    }

    const allIssues: any[] = [];
    const octokit = createMeteredOctokit({ auth: config.token }, null); // PAN-6698: no hooks; each page is metered below

    for (const { owner, repo, prefix } of config.repos) {
      try {
        // Fetch open issues with ETag support
        const openIssues = await this.fetchGitHubRepoIssues(
          octokit, owner, repo, 'open', prefix || repo.toUpperCase().replace(/-CLI$/, '').replace(/-/g, ''),
          `github:open:${owner}/${repo}`
        );

        // Fetch recently closed issues
        const closedIssues = await this.fetchGitHubRepoIssues(
          octokit, owner, repo, 'closed', prefix || repo.toUpperCase().replace(/-CLI$/, '').replace(/-/g, ''),
          `github:closed:${owner}/${repo}`
        );

        allIssues.push(...openIssues, ...closedIssues);
      } catch (error: any) {
        console.error(`[IssueDataService] Error fetching GitHub issues for ${owner}/${repo}:`, error.message);
        this.trackers.github.lastError = error.message;
      }
    }

    // Check if data actually changed (cheap length + updatedAt check)
    const oldData = this.trackers.github.lastFetchedIssues;
    const changed = issuesChanged(allIssues, oldData);

    this.trackers.github.lastFetchedIssues = allIssues;
    this.trackers.github.lastFetchedAt = new Date().toISOString();
    this.trackers.github.lastError = null;

    // Persist to cache
    this.cache.set('github', 'issues', allIssues, { ttlSeconds: DEFAULT_TTLS.github });

    if (changed) {
      console.log(`[IssueDataService] GitHub: ${allIssues.length} issues (changed)`);
      this.pushUpdated();
      this.pushMeta();
    }
    return changed;
  }

  private async fetchGitHubRepoIssues(
    octokit: ReturnType<typeof createMeteredOctokit>,
    owner: string,
    repo: string,
    state: 'open' | 'closed',
    issuePrefix: string,
    cacheKey: string,
  ): Promise<any[]> {
    // Get stored ETag for conditional request
    const cachedEtag = this.cache.getEtag('github', cacheKey);

    const requestParams: any = {
      owner,
      repo,
      state,
      per_page: 100,
      sort: 'updated' as const,
      direction: 'desc' as const,
    };

    // Only send If-None-Match when we have a cached ETag
    if (cachedEtag) {
      requestParams.headers = { 'If-None-Match': cachedEtag };
    }

    // Fetch recently updated closed issues; SQLite L2 cache keeps older closed
    // issues visible within TTL across restarts while the windowed fetch runs.
    if (state === 'closed') {
      requestParams.per_page = 100;
      const windowDays = this.loadConfig().config.issues.closedWindowDays;
      requestParams.since = new Date(Date.now() - windowDays * DAY_MS).toISOString();
    }

    try {
      // Use paginate to fetch ALL pages (not just the first 100)
      let newEtag: string | undefined;
      const allData = await octokit.paginate(octokit.issues.listForRepo, requestParams, (response) => {
        void recordOctokitPage('issue-poller', response.headers, 'core');
        // Extract rate limit from each response
        const remaining = parseInt(response.headers['x-ratelimit-remaining'] as string);
        const total = parseInt(response.headers['x-ratelimit-limit'] as string);
        const resetAt = new Date(parseInt(response.headers['x-ratelimit-reset'] as string) * 1000).toISOString();

        if (!isNaN(remaining) && !isNaN(total)) {
          this.cache.updateRateLimit('github', { remaining, total, resetAt });
        }

        // Store ETag from first page (used for conditional requests on next poll)
        if (!newEtag && response.headers.etag) {
          newEtag = response.headers.etag as string;
        }

        return response.data;
      });

      // Filter out PRs (they have pull_request key)
      const issues = allData.filter((issue: any) => !issue.pull_request);

      // Format issues to match dashboard schema
      const formatted = issues.map((issue: any) => {
        const labelNames = issue.labels?.map((l: any) => typeof l === 'string' ? l : l.name) || [];
        const canonicalStatus = mapGitHubStateToCanonical(issue.state || '', labelNames);
        const identifier = `${issuePrefix}-${issue.number}`;

        const firstAssignee = issue.assignees?.[0] || issue.assignee;

        return {
          id: `github-${owner}-${repo}-${issue.number}`,
          identifier,
          title: issue.title,
          description: issue.body || '',
          author: issue.user?.login || '',
          status: canonicalStatus === 'todo' ? 'Todo' :
                  canonicalStatus === 'in_progress' ? 'In Progress' :
                  canonicalStatus === 'in_review' ? 'In Review' :
                  canonicalStatus === 'verifying_on_main' ? 'Verifying' :
                  canonicalStatus === 'done' ? 'Done' :
                  canonicalStatus === 'backlog' ? 'Backlog' : 'Todo',
          canonicalStatus,
          state: canonicalStatus,
          priority: labelNames.some((l: string) => l.includes('priority') && l.includes('high')) ? 2 :
                    labelNames.some((l: string) => l.includes('priority') && l.includes('urgent')) ? 1 :
                    labelNames.some((l: string) => l.includes('priority') && l.includes('low')) ? 4 : 3,
          assignee: firstAssignee ? {
            name: firstAssignee.login,
            email: `${firstAssignee.login}@github`,
          } : undefined,
          labels: labelNames,
          ...(issue.sub_issues_summary?.total > 0 ? { subIssues: { total: issue.sub_issues_summary.total, completed: issue.sub_issues_summary.completed } } : {}),
          url: issue.html_url,
          createdAt: issue.created_at,
          updatedAt: issue.updated_at,
          completedAt: issue.closed_at,
          project: {
            id: `github-${owner}-${repo}`,
            name: `${owner}/${repo}`,
            color: '#333',
            icon: 'github',
          },
          source: 'github',
          sourceRepo: `${owner}/${repo}`,
        };
      });

      // Cache with ETag
      this.cache.set('github', cacheKey, formatted, {
        etag: newEtag,
        ttlSeconds: DEFAULT_TTLS.github,
      });

      return formatted;
    } catch (err: any) {
      // 304 Not Modified — return cached data (this is FREE, no rate limit cost)
      if (err.status === 304) {
        const cached = this.cache.getStale('github', cacheKey);
        if (!cached?.data) return [];
        // Re-stamp identifiers in case the prefix changed since the cache was written
        return cached.data.map((issue: any) => {
          const issueNum = issue.id?.match(/-(\d+)$/)?.[1] || issue.identifier?.match(/-(\d+)$/)?.[1];
          if (issueNum) {
            const expectedId = `${issuePrefix}-${issueNum}`;
            return issue.identifier === expectedId ? issue : { ...issue, identifier: expectedId };
          }
          return issue;
        });
      }
      await recordOctokitFailure('issue-poller', err, 'core');
      throw err;
    }
  }

  // ---------------------------------------------------------------
  // Linear polling — TTL + incremental updatedAt
  // ---------------------------------------------------------------

  private async pollLinear(): Promise<void> {
    const apiKey = getLinearApiKey();
    if (!apiKey) {
      this.trackers.linear.lastFetchedIssues = [];
      return;
    }

    const now = Date.now();
    const needsFullRefresh = now - this.linearLastFullRefresh > LINEAR_FULL_REFRESH_MS;

    // Get the most recent updatedAt from cached issues for incremental fetch
    let sinceUpdatedAt: string | null = null;
    if (!needsFullRefresh && this.trackers.linear.lastFetchedIssues.length > 0) {
      const maxUpdated = this.trackers.linear.lastFetchedIssues.reduce((max: string, issue: any) => {
        return issue.updatedAt > max ? issue.updatedAt : max;
      }, '');
      if (maxUpdated) sinceUpdatedAt = maxUpdated;
    }

    try {
      const fetchedIssues = await this.fetchLinearIssues(apiKey, sinceUpdatedAt);

      let allIssues: any[];
      if (sinceUpdatedAt && fetchedIssues.length > 0) {
        // Incremental: merge new/updated issues into existing list
        const existingMap = new Map(
          this.trackers.linear.lastFetchedIssues.map((i: any) => [i.identifier, i])
        );
        for (const issue of fetchedIssues) {
          existingMap.set(issue.identifier, issue);
        }
        allIssues = Array.from(existingMap.values());
      } else if (needsFullRefresh || sinceUpdatedAt === null) {
        // Full refresh
        allIssues = fetchedIssues;
        this.linearLastFullRefresh = now;
      } else {
        // No new data from incremental fetch
        allIssues = this.trackers.linear.lastFetchedIssues;
      }

      const oldData = this.trackers.linear.lastFetchedIssues;
      const changed = issuesChanged(allIssues, oldData);

      this.trackers.linear.lastFetchedIssues = allIssues;
      this.trackers.linear.lastFetchedAt = new Date().toISOString();
      this.trackers.linear.lastError = null;

      this.cache.set('linear', 'issues', allIssues, { ttlSeconds: DEFAULT_TTLS.linear });

      if (changed) {
        console.log(`[IssueDataService] Linear: ${allIssues.length} issues (changed)`);
        this.pushUpdated();
        this.pushMeta();
      }
    } catch (err: any) {
      console.error('[IssueDataService] Linear poll error:', err.message);
      this.trackers.linear.lastError = err.message;
    }
  }

  private normalizeLinearResetAt(resetValue: number | null): string | null {
    if (resetValue === null) return null;
    // Linear sends reset as Unix milliseconds, but other trackers use Unix seconds.
    // Defensive normalization: values below 1e12 are seconds, otherwise milliseconds.
    const epochMs = resetValue < 1_000_000_000_000 ? resetValue * 1000 : resetValue;
    return new Date(epochMs).toISOString();
  }

  private recordLinearExhaustion(response: Response, nowMs: number): void {
    const existing = this.cache.getRateLimit('linear');
    const total =
      parseIntegerHeader(response.headers, 'x-ratelimit-requests-limit') ??
      parseIntegerHeader(response.headers, 'x-ratelimit-limit') ??
      existing?.total ??
      2500;

    let resetAt = this.normalizeLinearResetAt(
      parseIntegerHeader(response.headers, 'x-ratelimit-requests-reset') ??
        parseIntegerHeader(response.headers, 'x-ratelimit-reset')
    );
    if (!resetAt) {
      const retryAfter = parseIntegerHeader(response.headers, 'retry-after');
      if (retryAfter !== null) {
        resetAt = new Date(nowMs + retryAfter * 1000).toISOString();
      } else {
        resetAt = new Date(nowMs + 3_600_000).toISOString();
      }
    }

    this.cache.updateRateLimit('linear', { remaining: 0, total, resetAt });
  }

  private async fetchLinearIssues(apiKey: string, sinceUpdatedAt: string | null): Promise<any[]> {
    const allIssues: any[] = [];
    let hasMore = true;
    let cursor: string | null | undefined;

    // Build filter conditions
    const filterConditions: string[] = [];
    // Scope to active cycle only — completed/canceled filtering is handled
    // by getIssues() post-filter, NOT here. The GraphQL query must fetch
    // completed issues so that: (1) the "Include completed" toggle works,
    // (2) incremental updates correctly reflect state transitions, and
    // (3) internal getIssues() callers can look up recently-completed issues.
    filterConditions.push('cycle: { isActive: { eq: true } }');

    // Incremental: only issues updated after sinceUpdatedAt
    if (sinceUpdatedAt) {
      filterConditions.push(`updatedAt: { gt: "${sinceUpdatedAt}" }`);
    }

    let filterClause = '';
    if (filterConditions.length === 1) {
      filterClause = `filter: { ${filterConditions[0]} }`;
    } else if (filterConditions.length > 1) {
      filterClause = `filter: { and: [${filterConditions.map(c => `{ ${c} }`).join(', ')}] }`;
    }

    while (hasMore) {
      const query = `
        query GetIssues($after: String) {
          issues(first: 100, after: $after, ${filterClause ? filterClause + ', ' : ''}orderBy: updatedAt) {
            pageInfo {
              hasNextPage
              endCursor
            }
            nodes {
              id
              identifier
              title
              description
              priority
              url
              createdAt
              updatedAt
              completedAt
              state {
                name
                type
              }
              assignee {
                name
                email
              }
              labels {
                nodes {
                  name
                }
              }
              project {
                id
                name
                color
                icon
              }
              team {
                id
                name
                color
                icon
              }
              cycle {
                id
                name
                number
              }
            }
          }
        }
      `;

      const response = await fetch('https://api.linear.app/graphql', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': apiKey,
        },
        body: JSON.stringify({ query, variables: { after: cursor } }),
      });

      // Parse Linear rate-limit headers before reading the body or throwing on errors.
      // Linear uses x-ratelimit-requests-*; fall back to the bare x-ratelimit-* names.
      const rlRemaining =
        parseIntegerHeader(response.headers, 'x-ratelimit-requests-remaining') ??
        parseIntegerHeader(response.headers, 'x-ratelimit-remaining');
      const rlTotal =
        parseIntegerHeader(response.headers, 'x-ratelimit-requests-limit') ??
        parseIntegerHeader(response.headers, 'x-ratelimit-limit');
      const rlReset =
        this.normalizeLinearResetAt(
          parseIntegerHeader(response.headers, 'x-ratelimit-requests-reset') ??
            parseIntegerHeader(response.headers, 'x-ratelimit-reset')
        );
      if (rlRemaining !== null && rlTotal !== null && rlReset !== null) {
        this.cache.updateRateLimit('linear', { remaining: rlRemaining, total: rlTotal, resetAt: rlReset });
      }

      // Detect quota exhaustion on HTTP 429 before attempting to parse the body.
      if (response.status === 429) {
        this.recordLinearExhaustion(response, Date.now());
        let bodyText = '';
        try { bodyText = await response.text(); } catch { /* ignore unreadable body */ }
        let message = `Linear API error: HTTP 429`;
        try {
          const body = JSON.parse(bodyText);
          if (body?.errors?.[0]?.message) message = body.errors[0].message;
        } catch { /* ignore non-JSON body */ }
        throw new Error(message);
      }

      const json = await response.json() as {
        errors?: Array<{ message?: string }>;
        data?: {
          issues?: {
            nodes: any[];
            pageInfo: { hasNextPage: boolean; endCursor: string | null };
          };
        };
      };

      if (json.errors) {
        const message = json.errors[0]?.message || 'Linear GraphQL error';
        if (/rate limit|ratelimited/i.test(message)) {
          this.recordLinearExhaustion(response, Date.now());
        }
        throw new Error(message);
      }

      const issues = json.data?.issues;
      if (!issues) break;

      allIssues.push(...issues.nodes);
      hasMore = issues.pageInfo.hasNextPage;
      cursor = issues.pageInfo.endCursor;

      if (allIssues.length > 1000) break;
    }

    // Build project lookup for deduplication
    const projectByName = new Map<string, { id: string; name: string; color?: string; icon?: string }>();
    for (const issue of allIssues) {
      if (issue.project && !projectByName.has(issue.project.name)) {
        projectByName.set(issue.project.name, {
          id: issue.project.id,
          name: issue.project.name,
          color: issue.project.color,
          icon: issue.project.icon,
        });
      }
    }

    // Format to dashboard schema
    return allIssues.map((issue: any) => {
      let project;
      if (issue.project) {
        project = {
          id: issue.project.id,
          name: issue.project.name,
          color: issue.project.color,
          icon: issue.project.icon,
        };
      } else if (issue.team) {
        const existing = projectByName.get(issue.team.name);
        project = existing || {
          id: issue.team.id,
          name: issue.team.name,
          color: issue.team.color,
          icon: issue.team.icon,
        };
      }

      return {
        id: issue.id,
        identifier: issue.identifier,
        title: issue.title,
        description: issue.description,
        status: issue.state?.name || 'Backlog',
        stateType: issue.state?.type,
        priority: issue.priority,
        assignee: issue.assignee ? { name: issue.assignee.name, email: issue.assignee.email } : undefined,
        labels: issue.labels?.nodes?.map((l: any) => l.name) || [],
        url: issue.url,
        createdAt: issue.createdAt,
        updatedAt: issue.updatedAt,
        completedAt: issue.completedAt,
        project,
        cycle: issue.cycle ? {
          id: issue.cycle.id,
          name: issue.cycle.name,
          number: issue.cycle.number,
        } : undefined,
        source: 'linear',
      };
    });
  }

  // ---------------------------------------------------------------
  // Rally polling — TTL-based caching, per-project config support
  // ---------------------------------------------------------------

  /**
   * Format a raw Rally issue into the dashboard schema.
   */
  private formatRallyIssue(issue: any, projectInfo: { id: string; name: string; color: string; icon: string }): any {
    const canonicalStatus = mapRallyStateToCanonical(issue.state);
    const identifier = issue.ref || issue.id || 'unknown';
    if (typeof issue.rawState === 'object' && issue.rawState !== null) {
      console.warn(`[IssueDataService] Rally ${identifier}: rawState is object, normalizing (PAN-201)`);
    }
    return {
      id: `rally-${issue.id || identifier}`,
      identifier,
      title: issue.title || '',
      description: issue.description || '',
      status: canonicalStatus === 'todo' ? 'Todo' :
              canonicalStatus === 'in_progress' ? 'In Progress' :
              canonicalStatus === 'done' ? 'Done' : 'Todo',
      priority: issue.priority ?? 3,
      assignee: issue.assignee ? {
        name: issue.assignee,
        email: `${issue.assignee.replace(/\s+/g, '.').toLowerCase()}@rally`,
      } : undefined,
      labels: Array.isArray(issue.labels) ? issue.labels.filter((l: any) => typeof l === 'string') : [],
      url: issue.url || '',
      createdAt: issue.createdAt,
      updatedAt: issue.updatedAt,
      parentRef: issue.parentRef,
      artifactType: issue.artifactType,
      rawTrackerState: typeof issue.rawState === 'object' && issue.rawState !== null
        ? (issue.rawState.Name || issue.rawState._refObjectName || 'Defined')
        : issue.rawState,
      project: projectInfo,
      source: 'rally',
    };
  }

  /**
   * Compute derived feature status from child stories.
   * If ANY child is in progress, the feature is derived as 'in_progress'.
   * If ALL children are done, the feature is derived as 'closed'.
   * Attaches child counts for progress display.
   */
  private computeDerivedFeatureStatus(issues: any[]): any[] {
    // Build children-by-parent map (key: parent identifier, value: child issues)
    const childrenByParent = new Map<string, any[]>();
    for (const issue of issues) {
      if (issue.parentRef) {
        const existing = childrenByParent.get(issue.parentRef) || [];
        existing.push(issue);
        childrenByParent.set(issue.parentRef, existing);
      }
    }

    // For each Feature, compute derived status
    return issues.map(issue => {
      const isFeature = issue.artifactType?.includes('PortfolioItem');
      if (!isFeature) return issue;

      const children = childrenByParent.get(issue.identifier) || [];
      if (children.length === 0) return issue;

      const completedChildCount = children.filter(
        (c: any) => c.status === 'Done'
      ).length;
      const inProgressChildCount = children.filter(
        (c: any) => c.status === 'In Progress'
      ).length;
      const totalChildCount = children.length;

      let derivedStatus: string | undefined;
      if (completedChildCount === totalChildCount) {
        derivedStatus = 'closed';
      } else if (inProgressChildCount > 0) {
        derivedStatus = 'in_progress';
      }

      return {
        ...issue,
        derivedStatus,
        totalChildCount,
        completedChildCount,
        inProgressChildCount,
      };
    });
  }

  private async pollRally(): Promise<void> {
    const globalConfig = getRallyConfig();
    if (!globalConfig) {
      this.trackers.rally.lastFetchedIssues = [];
      return;
    }

    // Validate config on first poll and log warnings
    if (!this.trackers.rally.lastFetchedAt) {
      const validation = validateRallyConfig(globalConfig);
      if (validation.warnings.length > 0) {
        console.warn('[Rally] Configuration warnings:', validation.warnings.join('; '));
      }
    }

    // Only fetch if cache is stale
    if (!this.cache.isStale('rally', 'issues') && this.trackers.rally.lastFetchedIssues.length > 0) {
      return;
    }

    try {
      const { RallyTracker } = await import('../../../lib/tracker/rally.js');
      const { findProjectsByRallyProject } = await import('../../../lib/tracker/tracker-projects.js');

      const rallyProjects = findProjectsByRallyProject();
      let allFormatted: any[] = [];

      if (rallyProjects.length > 0) {
        // Per-project mode: create separate tracker per Rally project OID
        const projectQueries = rallyProjects.map(async ({ key, config: projConfig }) => {
          try {
            const tracker = new RallyTracker({
              apiKey: globalConfig.apiKey,
              server: globalConfig.server,
              workspace: globalConfig.workspace,
              project: projConfig.rally_project,
            });

            const issues = await Effect.runPromise(tracker.listIssues({
              includeClosed: false,
              limit: 100,
            }));

            const projectInfo = {
              id: `rally-${key}`,
              name: projConfig.name,
              color: '#00C7B1',
              icon: 'rally',
            };

            return issues.map((issue: any) => this.formatRallyIssue(issue, projectInfo));
          } catch (err: any) {
            console.error(`[IssueDataService] Rally poll error for project ${key}:`, err.message);
            return [];
          }
        });

        const results = await Promise.all(projectQueries);
        allFormatted = results.flat();
      } else {
        // Fallback: use global RALLY_PROJECT env (backward compat)
        const tracker = new RallyTracker({
          apiKey: globalConfig.apiKey,
          server: globalConfig.server,
          workspace: globalConfig.workspace,
          project: globalConfig.project,
        });

        const issues = await Effect.runPromise(tracker.listIssues({
          includeClosed: false,
          limit: 100,
        }));

        const projectInfo = {
          id: 'rally-project',
          name: 'Rally',
          color: '#00C7B1',
          icon: 'rally',
        };

        allFormatted = issues.map((issue: any) => this.formatRallyIssue(issue, projectInfo));
      }

      // Compute derived feature status from child stories
      allFormatted = this.computeDerivedFeatureStatus(allFormatted);

      const oldData = this.trackers.rally.lastFetchedIssues;
      const changed = issuesChanged(allFormatted, oldData);

      this.trackers.rally.lastFetchedIssues = allFormatted;
      this.trackers.rally.lastFetchedAt = new Date().toISOString();
      this.trackers.rally.lastError = null;

      this.cache.set('rally', 'issues', allFormatted, { ttlSeconds: DEFAULT_TTLS.rally });

      if (changed) {
        console.log(`[IssueDataService] Rally: ${allFormatted.length} issues (changed)`);
        this.pushUpdated();
        this.pushMeta();
      }
    } catch (err: any) {
      const errorMsg = err.message?.includes('Could not parse')
        ? `${err.message} - Check Rally workspace/project configuration. Enable DEBUG=rally for query details.`
        : err.message;
      console.error('[IssueDataService] Rally poll error:', errorMsg);
      this.trackers.rally.lastError = errorMsg;
    }
  }

  /** Poll every `tracker: jira` project on the Rally cadence (PAN-5152). */
  private async pollJira(): Promise<void> {
    if (!this.cache.isStale('jira', 'issues') && this.trackers.jira.lastFetchedIssues.length > 0) return;
    const { fetchJiraDashboardIssues } = await import('./jira-issue-poller.js');
    const rows = await fetchJiraDashboardIssues();
    const changed = issuesChanged(rows, this.trackers.jira.lastFetchedIssues);
    this.trackers.jira.lastFetchedIssues = rows;
    this.trackers.jira.lastFetchedAt = new Date().toISOString();
    this.trackers.jira.lastError = null;
    this.cache.set('jira', 'issues', rows, { ttlSeconds: DEFAULT_TTLS.jira });
    if (changed) {
      this.pushUpdated();
      this.pushMeta();
    }
  }
}
