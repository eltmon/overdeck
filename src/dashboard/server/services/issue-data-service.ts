/**
 * IssueDataService — Central orchestrator for issue data
 *
 * Replaces the inline fetching in /api/issues with:
 * - Background polling per tracker on independent timers
 * - GitHub REST: in full once, then only what changed, with ETags (304s are free)
 * - Linear incremental fetching via updatedAt filter
 * - Rally TTL-based caching
 * - Change detection + event store push (via onIssuesChanged callback)
 * - Adaptive backoff on rate limit pressure
 * - Instant serve from cache (sub-100ms dashboard loads)
 */

import { Effect } from 'effect';
import { CacheService, DEFAULT_TTLS, parseIntegerHeader } from './cache-service.js';
import { formatBackfilledIssue } from './issue-backfill-row.js';
import { getCachedPlanningState, planningStateRefreshInFlight, refreshPlanningState } from './issue-planning-state.js';
export { computeTaskCounts } from './issue-planning-state.js';
import { resolveMissingIssue, resolveMissingIssues } from './issue-title-fallback.js';
import type { Issue as TrackerIssue } from '../../../lib/tracker/interface.js';
import { getGitHubConfig, getLinearApiKey, getRallyConfig, validateRallyConfig } from './tracker-config.js';
import { keepsIssueRow } from '../../../lib/tracker/foreign-github-issues.js';
import type { CheckedFact, DerivedIssueState } from '@overdeck/contracts';
import type { KnownIssueState } from '../../../lib/cloister/issue-state-index.js';
import { loadIssueStatesForProject } from '../../../lib/overdeck/derived-issue-state.js';
import { getBackendPanes } from './backend-inventory.js';
import { addCloseOut } from './close-out-state.js';
import { addIssueStart } from './issue-start.js';
import { addIssueTimes } from './issue-times.js';
import { beginFullRead, NOT_A_FULL_READ } from './issue-states-known.js';
import { resolveProjectFromIssueSync } from '../../../lib/projects.js';
import { loadConfigSync } from '../../../lib/config-yaml.js';
import { isRepositoryDeferred } from '../../../lib/github-state/deferred.js';
import { gitHubLocalState, gitHubLocalStateForDisplay } from '../../../lib/github-state/local-state.js';
import { isLowData } from '../../../lib/network/data-mode.js';
import { asOwnWork, isDeliberate, networkCall, withDeliberateLane, withNetworkLane, type NetworkLane } from '../../../lib/network/network-call.js';
import { isLinearResting } from '../../../lib/projects/resting.js';
import { askAgainAt, lowDataRefusalUntil, noAnswerBackoffMs, ownRefusalUntil, trackerGaveNoAnswer } from '../../../lib/tracker/missing-answer.js';
import { settleWithin, withRequestLimit } from '../../../lib/time-limit.js';
import { withGitHubCaller } from '../../../lib/github-quota/caller-context.js';
import { createMeteredOctokit } from '../../../lib/github-quota/octokit-meter.js';
import { patRestPauseDelayMs } from '../../../lib/github-quota/rest-meter.js';
import { displayStatusForCanonical, getCanonicalStatus, shouldRefreshPlanningStateForIssue } from './issue-status-mapping.js';
export { displayStatusForCanonical, getCanonicalStatus, shouldRefreshPlanningStateForIssue } from './issue-status-mapping.js';
import { fetchRallyDashboardIssues } from './rally-issue-poller.js';
import { computeDerivedFeatureStatus } from './rally-issue-rows.js';
import { FAILED_POLL_BACKOFF, POLL_INTERVALS, computePollDelay, type PollIntervalReason, type PollIntervals } from './poll-cadence.js';
import { KeptPolls, type KeptTracker } from './kept-polls.js';
import { rowsDiffer, withEventTicket } from './github-issue-changes.js';
import { GitHubIssueLists, withIssuePrefix, type GitHubRepository } from './github-issue-lists.js';
import { TicketReadProgress } from './tickets-being-read.js';
import { ticketTurnsOfThisServer } from './ticket-turns.js';
import { gitHubIssueRow, type GitHubRestIssue } from './github-issue-row.js';
import { issueCheckDueAt, type EventIssue } from '../../../lib/github-state/issue-events.js';
import { OLD_POLLS_KEY } from './kept-issue-rows.js';
import { onOlderPullRequests } from '../../../lib/overdeck/pr-listing-local.js';
import { readStoredMergedPrs } from '../../../lib/overdeck/stored-merged-prs.js';
import { GitHubIssueSchedule, MIN_REPOSITORY_GAP_MS, type ForceRead } from './github-issue-schedule.js';

// Linear full refresh interval (safety net)
const LINEAR_FULL_REFRESH_MS = 60 * 60 * 1000; // 1 hour
const LINEAR_REQUEST_LIMIT_MS = 30_000;
/** Longest wait for the local GitHub state before the issues are read without it. */
const LOCAL_STATE_WAIT_MS = 15_000;
/** A burst of webhooks is one look at the schedule. */
const SOON_MS = 2_000;
const PLANNING_REFRESH_CONCURRENCY = 4;
/** In `cache.db`, beside the issues of Rally and Jira. */
const LEFT_OUT_KEY = 'left-out';
const DAY_MS = 86_400_000;

interface TrackerState {
  timer: ReturnType<typeof setTimeout> | null;
  currentInterval: number;
  lastFetchedIssues: any[];
  lastError: string | null;
  lastFetchedAt: string | null;
  /** Rally and Jira: the projects that the last polls left out, because they rest, and when each was last read (PAN-7684). */
  leftOut: Record<string, string | null>;
  /** Consecutive unchanged scheduled polls (PAN-4507); GitHub has its own schedule and leaves it at 0. */
  unchangedStreak: number;
  intervalReason: PollIntervalReason;
  nextPollAt: number | null;
  /** Bumped by resetPollCadence so an in-flight poll does not advance the streak. */
  cadenceGeneration: number;
  /** Polls in a row that failed, and the time before which none is made (PAN-7396). */
  failures: number;
  holdUntil: number;
  /** Low-data mode refused the last poll, so it was not made (PAN-7440). */
  refused: boolean;
}

type TrackerName = keyof typeof POLL_INTERVALS;
const TRACKERS: readonly TrackerName[] = ['github', 'linear', 'rally', 'jira'];

interface PollOptions {
  /** Read now, although the schedule or the age of the rows does not ask for it. */
  force?: ForceRead;
  /** Do not send the stored ETags. */
  fresh?: boolean;
  /** Let the local GitHub state catch up first: `missing` only when it does not know a repository. */
  localState?: 'missing' | 'refresh';
  lane?: NetworkLane;
  /** GitHub: only these, when they were never read, although they wait or are asleep. `isAsked`: a person asked for them. */
  only?: { repositories: readonly string[]; isAsked: boolean };
}

/** GitHub's "this repository's issues last changed at", as confirmed since the start. */
const gitHubIssuesChangedAt = (repository: string) => gitHubLocalState()?.issuesChangedAt(repository) ?? null;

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

const GITHUB_POLLS_KEY = 'issue-list-polls';
const EVENT_PUSH_MS = 500;
const GITHUB_CURSORS_KEY = 'issue-cursors';

const issuePrefixOf = (repo: string, prefix?: string): string => prefix || repo.toUpperCase().replace(/-CLI$/, '').replace(/-/g, '');

export class IssueDataService {
  private cache: CacheService;
  private loadConfig: typeof loadConfigSync;
  private trackers: Record<string, TrackerState> = {};
  private linearLastFullRefresh = 0;
  private readonly keptPolls: KeptPolls;
  /** PAN-7396: the issues of a repository are read once in full, then by change. */
  private eventPush: ReturnType<typeof setTimeout> | null = null;
  private readonly gitHubLists: GitHubIssueLists;
  private readonly ticketTurns = ticketTurnsOfThisServer((repository) => this.githubSchedule.failuresOf(repository));
  private readonly githubSchedule = new GitHubIssueSchedule(issueCheckDueAt, (repository) => (this.ticketTurns.waits(repository) ? this.ticketTurns.nextLookAt() : null));
  private githubPolls: Promise<unknown> = Promise.resolve();
  private watchedGitHubState: object | null = null;
  private unwatchOlderPullRequests: (() => void) | null = null;
  private unwatchGitHubState: (() => void) | null = null;
  private started = false;
  private isCacheLoaded = false;
  /** PAN-7396: until the first poll is over, a missing row says only that nobody asked yet. */
  private firstPollOver = false;
  private endFirstPoll!: () => void;
  private readonly firstPoll = new Promise<void>((resolve) => {
    this.endFirstPoll = () => { this.firstPollOver = true; resolve(); };
  });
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

  /** Which lists of tickets are not read to their end (PAN-7690). */
  readonly ticketReads = new TicketReadProgress(() => this.gitHubLists.beingRead((getGitHubConfig()?.repos ?? [])
    .map(({ owner, repo, prefix }) => ({ owner, repo, issuePrefix: issuePrefixOf(repo, prefix) }))));
  private readonly coldLists = (): string[] => this.ticketReads.repositories().filter((repository) => this.githubSchedule.isCold(repository));

  /** Register a callback invoked whenever issue data changes (PAN-433). */
  onIssuesChanged(fn: (issues: unknown[]) => void): void {
    this._onIssuesChanged = fn;
  }

  constructor(cache: CacheService, options?: { loadConfig?: typeof loadConfigSync }) {
    this.cache = cache;
    this.keptPolls = new KeptPolls(cache);
    this.loadConfig = options?.loadConfig ?? loadConfigSync;
    this.gitHubLists = new GitHubIssueLists({
      rows: { list: (...args) => cache.issueRows.list(...args), save: (...args) => cache.issueRows.save(...args) },
      windowDays: () => this.loadConfig().config.issues.closedWindowDays,
      saveCursors: (cursors) => cache.set('github', GITHUB_CURSORS_KEY, cursors),
      onRateLimit: (limit) => cache.updateRateLimit('github', limit),
    });

    for (const tracker of ['github', 'linear', 'rally', 'jira'] as const) {
      this.trackers[tracker] = {
        timer: null,
        currentInterval: POLL_INTERVALS[tracker].default,
        lastFetchedIssues: [],
        lastError: null,
        lastFetchedAt: null,
        leftOut: {},
        unchangedStreak: 0,
        intervalReason: 'default',
        nextPollAt: null,
        cadenceGeneration: 0,
        failures: 0,
        holdUntil: 0,
        refused: false,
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
    this.gitHubLists.started(Date.now());
    // PAN-7425: what was "not known yet" can be said now.
    this.unwatchOlderPullRequests ??= onOlderPullRequests(() => this.pushUpdated());

    // Pre-load shadow state module
    await this.ensureShadowStateLoaded();

    // Load any cached data from SQLite so getIssues() works instantly
    this.loadCachedData();

    // Push snapshot immediately with stale cached data so read model has
    // something to work with before the background fetches complete.
    this.pushSnapshot();
    this.ticketReads.tell();

    if (options?.skipPolling) {
      console.log('[IssueDataService] Tracker polling DISABLED (peer dashboard / OVERDECK_DISABLE_DEACON=1) — serving cached issues only, zero tracker API calls (PAN-1817)');
      this.endFirstPoll();
      return;
    }

    const waiting = await Promise.all(TRACKERS.map((tracker) => tracker !== 'github' && this.resumePolls(tracker)));
    if (!this.started) return;
    const due = TRACKERS.filter((_, index) => !waiting[index]);

    // Kick off all due tracker fetches in the background — do NOT await.
    // Each poll calls pushUpdated() when done → incremental client updates.
    void Promise.allSettled(due.map((tracker) => this.poll(tracker, tracker === 'github' ? { localState: 'missing' } : {}))).then(() => {
      this.endFirstPoll();
      // Final snapshot push after all initial fetches complete
      this.pushSnapshot();
      // Start recurring timers (after first fetch completes)
      for (const tracker of due) this.scheduleNext(tracker);
    });
  }

  /** PAN-7440: goes on with the wait of the life before. False when the tracker is to be polled now. */
  private async resumePolls(tracker: KeptTracker): Promise<boolean> {
    const { wait, fullReadAt } = await this.keptPolls.restore(tracker);
    if (tracker === 'linear') this.linearLastFullRefresh = fullReadAt;
    if (!wait || !this.started) return false;
    this.trackers[tracker].unchangedStreak = wait.unchangedStreak;
    this.armPoll(tracker, wait.delayMs);
    return true;
  }

  /**
   * Stop all polling timers.
   */
  stop(): void {
    this.started = false;
    if (this.eventPush) clearTimeout(this.eventPush);
    this.eventPush = null;
    this.unwatchGitHubState?.();
    this.unwatchGitHubState = this.watchedGitHubState = null;
    this.unwatchOlderPullRequests?.();
    this.unwatchOlderPullRequests = null;
    for (const state of Object.values(this.trackers)) {
      if (state.timer) {
        clearTimeout(state.timer);
        state.timer = null;
      }
    }
  }

  /**
   * Read every tracker again in full, without ETags. The issues known now stay
   * until an answer replaces them (PAN-7396).
   */
  async clearCacheAndRefresh(): Promise<void> {
    console.log('[IssueDataService] Re-fetching all trackers in full');
    await Promise.allSettled(TRACKERS.map((tracker) => this.pollNow(tracker, { force: 'all', fresh: true, lane: 'foreground' })));
    this.pushSnapshot();
    for (const tracker of TRACKERS) this.resetPollCadence(tracker);
  }

  /**
   * PAN-4507: return a tracker to its default cadence. Zeroes the unchanged streak and
   * re-arms the timer only when the armed poll is further away than the default
   * interval, so repeated resets never postpone a due poll. Never polls and never
   * touches the cache, so stored ETags keep conditional requests free.
   * `repository` (PAN-7396): a webhook says the issues of this GitHub repository changed.
   */
  resetPollCadence(tracker: string, repository?: string): void {
    const state = this.trackers[tracker];
    const intervals = POLL_INTERVALS[tracker as TrackerName];
    if (!state || !intervals) return;
    state.unchangedStreak = 0;
    state.cadenceGeneration++;
    if (repository) this.githubSchedule.noteChanged(repository);
    if (this.started && state.timer && state.nextPollAt !== null && (repository || state.nextPollAt - Date.now() > intervals.default)) this.scheduleNext(tracker);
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

  /**
   * Read a tracker's issues again soon. The rows and ETags known now stay until
   * an answer replaces them, so a refresh without a network loses nothing
   * (PAN-7396).
   *
   * - `issueId`: only this issue changed. Trackers it does not belong to are left alone.
   * - `operator`: a person asked. Goes out although the tracker did not answer lately.
   * - `drop`: the known rows may no longer be shown, whatever the answer.
   */
  async invalidateTracker(tracker: string, options: { issueId?: string; operator?: boolean; drop?: boolean } = {}): Promise<void> {
    const state = this.trackers[tracker];
    if (!state) return;
    if (options.issueId) {
      const source = this.getIssueSource(options.issueId);
      if (source !== null && source !== tracker) return;
      const repository = this.findIssueByIdentifier(options.issueId.toUpperCase())?.sourceRepo;
      if (tracker === 'github' && repository) this.githubSchedule.noteChanged(repository);
    }
    if (options.drop) {
      this.cache.invalidate(tracker);
      state.lastFetchedIssues = [];
      state.lastFetchedAt = null;
      state.leftOut = {};
    }
    const wanted = options.operator || options.drop || options.issueId === undefined;
    // Without the local state, one changed issue does not make every GitHub repository worth a request.
    await this.pollNow(tracker as TrackerName, {
      localState: 'refresh',
      ...(tracker !== 'github' || options.operator ? { force: 'unknown' } : {}),
      ...(options.operator ? { lane: 'foreground' } : {}),
    }, wanted);
    this.pushSnapshot();
  }

  /** PAN-7682: a project opened: its lists that were never read are read now, to their end, as a person's when one asked. */
  async readCold(repositories: readonly string[]): Promise<void> {
    const names = new Set(repositories.map((name) => name.toLowerCase()));
    // Before the cache is loaded every list would look unread. The first poll comes then anyway.
    const only = !this.isCacheLoaded ? [] : this.gitHubRepositories().filter((name) => names.has(name.toLowerCase()) && this.githubSchedule.isCold(name));
    if (only.length === 0) return;
    const isAsked = isDeliberate();
    // The timer that is armed here keeps its context, and later polls are nobody's.
    await asOwnWork(async () => {
      await this.poll('github', { only: { repositories: only, isAsked } });
      if (this.trackers.github.timer) this.scheduleNext('github');
    });
  }

  /** Poll outside the schedule, then schedule from here. */
  private async pollNow(tracker: TrackerName, options: PollOptions, evenWhenHeld = true): Promise<void> {
    const state = this.trackers[tracker];
    if (evenWhenHeld || state.holdUntil <= Date.now()) {
      if (state.timer) clearTimeout(state.timer);
      state.timer = null;
      // Force a full refresh (not incremental) so issues added to the cycle externally are discovered immediately.
      if (tracker === 'linear') this.keptPolls.keepLinearFullRead(this.linearLastFullRefresh = 0);
      await this.poll(tracker, options);
    }
    state.unchangedStreak = 0;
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
        lastFetched: (tracker === 'github' ? this.gitHubIssuesAsOf() : null) ?? state.lastFetchedAt,
        lastError: state.lastError,
        issueCount: state.lastFetchedIssues.length,
      };
    }
    return result;
  }

  // ---------------------------------------------------------------
  // Private: polling methods
  // ---------------------------------------------------------------

  /** One poll of one tracker: whether its issues changed, or null when it was skipped or failed. */
  private poll(tracker: TrackerName, options: PollOptions = {}): Promise<boolean | null> {
    return withNetworkLane(options.lane ?? 'background', async () => {
      switch (tracker) {
        case 'github': return this.pollGitHub(options);
        case 'linear': return this.pollLinear();
        case 'rally': return this.pollRally(options);
        case 'jira': return this.pollJira(options);
      }
    });
  }

  /** PAN-7396: the issues known now stay, with their age; the next poll waits longer each time. */
  private notePollFailure(tracker: TrackerName, error: unknown): void {
    const state = this.trackers[tracker];
    const until = askAgainAt(error);
    state.lastError = error instanceof Error ? error.message : String((error as { message?: unknown })?.message ?? error);
    state.failures += 1;
    state.refused = lowDataRefusalUntil(error) !== null;
    // A door that names the time of its next try sent nothing: asking it again is cheap.
    const limits = until === null ? FAILED_POLL_BACKOFF : { ...FAILED_POLL_BACKOFF, maxMs: 300_000 };
    state.holdUntil = Math.max(until ?? 0, Date.now() + noAnswerBackoffMs(state.failures, limits));
  }

  private notePollSuccess(tracker: TrackerName): void {
    Object.assign(this.trackers[tracker], { lastError: null, failures: 0, holdUntil: 0, refused: false });
  }

  private gitHubRepositories(): string[] {
    return (getGitHubConfig()?.repos ?? []).map(({ owner, repo }) => `${owner}/${repo}`);
  }

  private gitHubIssuesAsOf(): string | null {
    const asOf = this.githubSchedule.asOf(this.gitHubRepositories(), gitHubIssuesChangedAt);
    return asOf === null ? null : new Date(asOf).toISOString();
  }

  /**
   * When the issues were last known to be right, and why they are not read now (PAN-7680). `of` is a repository for
   * GitHub, and else the key of a project, which the polls leave out while it rests.
   */
  issuesChecked(tracker: TrackerName, of?: string): CheckedFact {
    const { lastFetchedAt, leftOut, failures, refused, lastError } = this.trackers[tracker];
    const repository = tracker === 'github' ? of : undefined;
    const readAt = of !== undefined && of in leftOut ? leftOut[of] : lastFetchedAt;
    // The tracker's own failure says nothing about a repository whose rows wait for no read.
    const waits = repository === undefined || this.githubSchedule.due([repository], gitHubIssuesChangedAt, { now: 0, lowData: false, force: 'unknown' }).length > 0;
    const reason = (repository && this.githubSchedule.failureOf(repository)) || (failures > 0 && !refused && waits ? lastError ?? 'The last read failed' : null);
    const at = repository ? this.githubSchedule.asOf([repository], gitHubIssuesChangedAt) : readAt && Date.parse(readAt);
    return { at: at || null, failure: reason ? { reason, since: null } : null };
  }

  /** The local GitHub state may be registered after this service started, so this is looked at again with each schedule. */
  private watchGitHubState(): void {
    const local = gitHubLocalStateForDisplay();
    if (local === this.watchedGitHubState) return;
    this.unwatchGitHubState?.();
    this.watchedGitHubState = local;
    this.unwatchGitHubState = local?.onChange(() => {
      // GitHub answered, so an outage is over.
      const state = this.trackers.github;
      state.holdUntil = state.failures = 0;
      if (state.timer) this.scheduleNext('github');
    }) ?? null;
  }

  private scheduleNext(tracker: string): void {
    const state = this.trackers[tracker];
    if (!this.started || !state) return;

    // Compute effective interval with backoff
    let intervals: PollIntervals = POLL_INTERVALS[tracker as TrackerName];
    if (!intervals) return;
    let backoffBaseMs = intervals.default;
    if (tracker === 'github') {
      this.watchGitHubState();
      const repositories = this.gitHubRepositories();
      this.ticketTurns.tell(this.coldLists());
      const dueInMs = Math.min(this.githubSchedule.nextDueAt(repositories, gitHubIssuesChangedAt, isLowData()), this.gitHubLists.checkDueAt(repositories, isLowData())) - Date.now();
      backoffBaseMs = MIN_REPOSITORY_GAP_MS;
      intervals = { ...intervals, min: SOON_MS, default: Math.min(Math.max(dueInMs, SOON_MS), intervals.default) };
    }

    let delayMs: number;
    try {
      // PAN-4507: unchanged backoff vs rate-limit backoff, then suspension (waits for the
      // rate-limit reset, past intervals.max) and the PAN-4264 PAT REST pause.
      const next = computePollDelay({
        intervals,
        unchangedStreak: state.unchangedStreak,
        rateBackoffMs: this.cache.getBackoffMs(tracker, backoffBaseMs),
        suspendMs: this.cache.getSuspensionMs(tracker),
        quotaPauseMs: tracker === 'github' ? patRestPauseDelayMs() : 0,
        failureMs: state.holdUntil - Date.now(),
      });
      delayMs = next.delayMs;
      state.intervalReason = next.reason === 'default' && delayMs < POLL_INTERVALS[tracker as TrackerName].default ? 'repository-due' : next.reason;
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
    this.armPoll(tracker as TrackerName, delayMs);
    this.keptPolls.keepNextPoll(tracker, { nextPollAt: state.refused ? null : state.nextPollAt, unchangedStreak: state.unchangedStreak });
  }

  private armPoll(tracker: TrackerName, delayMs: number): void {
    const state = this.trackers[tracker];
    // At most one armed timer per tracker.
    if (state.timer) clearTimeout(state.timer);
    state.currentInterval = delayMs;
    state.nextPollAt = Date.now() + delayMs;

    state.timer = setTimeout(async () => {
      state.timer = null;
      state.nextPollAt = null;
      const generation = state.cadenceGeneration;
      try {
        // Only scheduled polls move the streak; a skipped or failed poll (null) or a throw leaves it.
        const changed = await this.poll(tracker);
        if (changed === true) state.unchangedStreak = 0;
        else if (changed === false && tracker !== 'github' && state.cadenceGeneration === generation) state.unchangedStreak++;
      } catch (err: any) {
        console.error(`[IssueDataService] Error polling ${tracker}:`, err.message);
        this.notePollFailure(tracker, err);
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
    for (const tracker of ['github', 'linear', 'rally', 'jira']) {
      const cached = this.cache.getStale(tracker, 'issues');
      if (tracker === 'github') this.loadGitHubCache(cached);
      else if (cached?.data) {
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
        this.trackers[tracker].lastFetchedIssues = cached.data;
        this.trackers[tracker].lastFetchedAt = cached.lastFetchedAt;
        this.trackers[tracker].leftOut = this.cache.getStale(tracker, LEFT_OUT_KEY)?.data ?? {};
      }
    }
    this.isCacheLoaded = true;
    const cachedIssues = this.getCachedTrackerIssues();
    this.schedulePlanningRefreshForIssues(cachedIssues);
    this.scheduleDerivedStateRefreshForIssues(cachedIssues, cachedIssues.length > 0);
  }

  /**
   * PAN-7396: the rows of each repository from its own last good read. The
   * combined list of an older version could lack the repositories that were
   * unreachable when it was written, so it only fills in for them.
   */
  private loadGitHubCache(combined: { data: any; lastFetchedAt: string } | null): void {
    const state = this.trackers.github;
    let repos: Array<{ owner: string; repo: string; prefix?: string }> = [];
    try { repos = getGitHubConfig()?.repos ?? []; } catch { /* no config yet: the combined list as it is */ }
    const combinedRows: any[] = Array.isArray(combined?.data) ? combined.data : [];
    state.lastFetchedAt = combined?.lastFetchedAt ?? null;
    if (repos.length === 0) {
      state.lastFetchedIssues = combinedRows;
      return;
    }
    this.gitHubLists.restore(this.cache.getStale('github', GITHUB_CURSORS_KEY)?.data);
    const readAt: Record<string, { polledAt: number; changedAt: null }> = {};
    state.lastFetchedIssues = repos.flatMap(({ owner, repo, prefix }) => {
      const repository = `${owner}/${repo}`;
      const open = this.cache.issueRows.list(repository, 'open');
      const closed = this.cache.issueRows.list(repository, 'closed');
      // Rows of a read that was cut off are no read to the end: only a poll time that was saved says that there was one.
      if (open && closed && !this.gitHubLists.isCutOff(repository)) readAt[repository] = { polledAt: Math.min(Date.parse(open.lastFetchedAt), Date.parse(closed.lastFetchedAt)), changedAt: null };
      const rows: any[] = open || closed ? [...open?.data ?? [], ...closed?.data ?? []] : combinedRows.filter((row) => row.sourceRepo === repository);
      return withIssuePrefix(rows, issuePrefixOf(repo, prefix));
    });
    this.githubSchedule.restore(readAt);
    this.githubSchedule.restore((this.cache.getStale('github', OLD_POLLS_KEY) ?? this.cache.getStale('github', GITHUB_POLLS_KEY))?.data);
    for (const { owner, repo } of repos) if (this.gitHubLists.isCutOff(`${owner}/${repo}`)) this.githubSchedule.noteChanged(`${owner}/${repo}`);
    state.lastFetchedAt = this.gitHubIssuesAsOf() ?? state.lastFetchedAt;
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
        const row = this.backfilledIssues.get(key);
        if (row?.updatedAt === issue.updatedAt && !row.descriptionOmitted) return;
        this.backfilledIssues.set(key, formatBackfilledIssue(issue, key));
        this.pushUpdated();
      })()
        .catch(() => { /* resolution failures are memoized downstream */ })
        .finally(() => this.backfillInFlight.delete(key));
      this.backfillInFlight.set(key, pending);
    }
    return pending;
  }

  /** Whether the polls started at boot have all ended, well or not. */
  hasPolledOnce(): boolean {
    return this.firstPollOver;
  }

  /**
   * PAN-7396: `backfillIssue` for many issues, in as few requests as the
   * trackers allow. Background work waits for the first poll, which returns
   * most of them; a person's question (`foreground`) does not.
   */
  async backfillIssues(issueIds: readonly string[], options: { lane?: NetworkLane } = {}): Promise<void> {
    const lane = options.lane ?? 'background';
    if (lane !== 'foreground') await this.firstPoll;
    const polled = new Set(this.getCachedTrackerIssues().map((issue) => String(issue?.identifier ?? '').toUpperCase()));
    const wanted = issueIds.map((id) => id.trim().toUpperCase()).filter((id) => id && !polled.has(id));
    if (wanted.length === 0) return;
    let changed = false;
    for (const [key, issue] of await resolveMissingIssues(wanted, { rereadOpen: true, lane })) {
      if (this.backfilledIssues.get(key)?.updatedAt === issue.updatedAt || this.hasPolledIssue(key)) continue;
      // A batch leaves the body out; `GET /api/issues/:id` reads it when the issue is opened.
      this.backfilledIssues.set(key, { ...formatBackfilledIssue(issue, key), ...(issue.description ? {} : { descriptionOmitted: true }) });
      changed = true;
    }
    if (changed) this.pushUpdated();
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
        const states = addIssueStart(await addIssueTimes(await addCloseOut(await loadIssueStatesForProject(projectPath, ids, { issues, panes: await getBackendPanes(), perIssuePrIds: new Set(this.backfilledIssues.keys()), readStoredMergedPrs }), issues), key));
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

  /**
   * PAN-7396: open or closed as the rows held now say, without waiting for a
   * tracker. An issue that no poll returns (closed long ago) is unknown at first,
   * and is read in a batch in the background for the next question, unless the
   * caller must not cause a request to a tracker (`heldOnly`, PAN-7462).
   */
  issueStates(issueIds: readonly string[], { heldOnly = false }: { heldOnly?: boolean } = {}): Map<string, KnownIssueState> {
    const wanted = new Set(issueIds.map((id) => id.trim().toUpperCase()));
    const states = new Map<string, KnownIssueState>([...wanted].map((id) => [id, 'unknown']));
    const polled = new Set<string>();
    const note = (row: any, id: string) => {
      const canonical = getCanonicalStatus(row.state ?? row.canonicalStatus ?? row.status, row.stateType);
      states.set(id, canonical === 'done' || canonical === 'canceled' ? 'closed' : 'open');
    };
    for (const id of wanted) if (this.backfilledIssues.has(id)) note(this.backfilledIssues.get(id), id);
    for (const row of this.getCachedTrackerIssues()) {
      const id = String(row?.identifier ?? '').toUpperCase();
      if (!wanted.has(id)) continue;
      polled.add(id);
      note(row, id);
    }
    if (!heldOnly && polled.size < wanted.size && this.started) void this.backfillIssues([...wanted].filter((id) => !polled.has(id))).catch(() => {});
    return states;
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

  /** The tracker's `updatedAt` of a held issue, also of an old one that no poll returns (PAN-7749); null when none is held. */
  issueChangedAt(identifier: string): string | null {
    return this.findIssueByIdentifier(identifier.toUpperCase())?.updatedAt || null;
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

  /** Resolves to whether the issue list changed, or null when the poll was skipped or failed. One poll at a time. */
  private pollGitHub(options: PollOptions = {}): Promise<boolean | null> {
    const poll = this.githubPolls.then(async () => {
      const local = gitHubLocalState();
      if (local && (options.localState === 'refresh' || (options.localState === 'missing' && this.gitHubRepositories().some((repository) => local.issuesChangedAt(repository) === null && !isRepositoryDeferred(repository))))) {
        await settleWithin(local.refresh(), LOCAL_STATE_WAIT_MS, () => new Error('the local GitHub state did not answer')).catch(() => {});
      }
      // PAN-4264: the issue poller is non-essential — skip GitHub during a PAT REST pause.
      if (patRestPauseDelayMs() > 0) return null;
      return withGitHubCaller('issue-poller', () => this.pollGitHubRepos(options));
    });
    this.githubPolls = poll.catch(() => {});
    return poll;
  }

  /**
   * PAN-7574: the ticket of an `issues` or `issue_comment` event goes into the rows at once, after the poll that runs.
   * False: this service cannot take it, so the repository is to be read.
   */
  takeIssueEvent(repository: string | undefined, issue: EventIssue): boolean {
    const config = getGitHubConfig()?.repos.find(({ owner, repo }) => `${owner}/${repo}`.toLowerCase() === repository?.toLowerCase());
    if (!config || !gitHubLocalState()) return false;
    const name = `${config.owner}/${config.repo}`;
    const taking = this.githubPolls.then(() => {
      const open = this.cache.issueRows.list(name, 'open')?.data;
      const closed = this.cache.issueRows.list(name, 'closed')?.data;
      if (!open || !closed) return this.githubSchedule.noteChanged(name);
      const prefix = issuePrefixOf(config.repo, config.prefix);
      const windowStart = new Date(Date.now() - this.loadConfig().config.issues.closedWindowDays * DAY_MS).toISOString();
      const rows = withEventTicket({ open: withIssuePrefix(open, prefix), closed: withIssuePrefix(closed, prefix) }, gitHubIssueRow(issue as unknown as GitHubRestIssue, config.owner, config.repo, prefix), issue, windowStart);
      if (rows === 'known') return;
      if (rows === 'unclear') return this.resetPollCadence('github', name);
      this.cache.issueRows.save(name, { open: { rows: rows.open }, closed: { rows: rows.closed } });
      const state = this.trackers.github;
      state.lastFetchedIssues = [...state.lastFetchedIssues.filter((other) => other.sourceRepo !== name), ...rows.open, ...rows.closed];
      this.invalidateGetIssuesCache();
      // Many events can come in one second, and showing them concerns the whole list.
      this.eventPush ??= setTimeout(() => {
        this.eventPush = null;
        this.pushUpdated();
      }, EVENT_PUSH_MS);
      if (this.started && state.timer) this.scheduleNext('github');
    });
    this.githubPolls = taking.catch((error: unknown) => {
      console.warn(`[IssueDataService] ${name}: could not take over an event:`, error instanceof Error ? error.message : String(error));
      this.githubSchedule.noteChanged(name);
    });
    return true;
  }

  /** PAN-7656: an event said that a ticket was deleted or moved to another repository. False: this service cannot say so, and the repository is to be read. */
  dropGitHubIssue(repository: string | undefined, number: number): boolean {
    const config = getGitHubConfig()?.repos.find(({ owner, repo }) => `${owner}/${repo}`.toLowerCase() === repository?.toLowerCase());
    if (!config) return false;
    const { owner, repo } = config;
    const target = { owner, repo, issuePrefix: issuePrefixOf(repo, config.prefix) };
    // After the poll that runs, which may have the ticket in its answer.
    this.githubPolls = this.githubPolls.then(() => {
      if (this.gitHubLists.drop(target, number) && this.showGitHubRows(target)) this.pushUpdated();
    }).catch((error: unknown) => {
      console.warn(`[IssueDataService] ${owner}/${repo}: could not take out #${number}:`, error instanceof Error ? error.message : String(error));
    });
    return true;
  }

  /** PAN-7396: reads only the repositories the schedule names; the others keep their rows. */
  private async pollGitHubRepos(options: PollOptions = {}): Promise<boolean | null> {
    const state = this.trackers.github;
    const config = getGitHubConfig();
    if (!config) {
      state.lastFetchedIssues = [];
      return null;
    }

    const repos = new Map(config.repos.map((repo) => [`${repo.owner}/${repo.repo}`, repo]));
    const named = new Map([...repos].map(([name, { owner, repo, prefix }]) => [name, { owner, repo, issuePrefix: issuePrefixOf(repo, prefix) }]));
    if (!options.only) await this.ticketTurns.look(this.coldLists());
    const due = options.only
      ? options.only.repositories.filter((name) => repos.has(name) && this.githubSchedule.isCold(name))
      : this.githubSchedule.due([...repos.keys()], gitHubIssuesChangedAt, { now: Date.now(), lowData: isLowData(), force: options.force });
    const isCheckDue = !options.only && this.gitHubLists.checkDueAt([...repos.keys()], isLowData()) <= Date.now();
    const kept = state.lastFetchedIssues.filter((row) => repos.has(row.sourceRepo));
    let changed = kept.length !== state.lastFetchedIssues.length;
    if (changed) state.lastFetchedIssues = kept;
    if (due.length === 0 && !changed && !isCheckDue) return false;

    const octokit = createMeteredOctokit({ auth: config.token }, null); // PAN-6698: no hooks; each page is metered below
    let failed = false;
    let read = 0;
    let postponed = 0;
    for (const { repository, isOfRest } of this.ticketTurns.inOrder(due, options.only !== undefined || options.force === 'all')) {
      const asked = named.get(repository)!;
      const answer = gitHubIssuesChangedAt(repository);
      const attempt = this.githubSchedule.beginRead(repository, answer);
      // A known change is part of keeping the state current, so low-data mode lets it through.
      const lane = options.lane ?? (answer === null ? 'background' : 'pulse');
      try {
        // PAN-7682: one of the rest is never what somebody asked for, so that it takes places, and the next one waits for room.
        const readList = (mayGoOn?: () => boolean) => this.gitHubLists.read(octokit, asked, options.fresh, mayGoOn);
        const isWhole = isOfRest ? await asOwnWork(() => withNetworkLane('background', () => readList(this.ticketTurns.mayGoOn)))
          : options.only?.isAsked ? await withDeliberateLane(() => readList())
            : await withNetworkLane(lane, () => readList());
        if (isWhole) attempt.done(Date.now());
        else attempt.unanswered();
        read += 1;
      } catch (error: any) {
        // Our own refusal of this one read says nothing about GitHub: the others may be read (PAN-7396).
        const refusedUntil = ownRefusalUntil(error);
        if (refusedUntil !== null) {
          attempt.postponed(refusedUntil);
          postponed += 1;
          continue;
        }
        console.error(`[IssueDataService] Error fetching GitHub issues for ${repository}:`, error.message);
        failed = true;
        // No answer, or a rate limit: the other repositories would fare no better.
        if (trackerGaveNoAnswer(error) || patRestPauseDelayMs() > 0) {
          attempt.unanswered();
          this.notePollFailure('github', error);
          break;
        }
        attempt.failed(Date.now(), error.message);
        state.lastError = error.message;
      } finally {
        // The mark of the repository did not move, so nothing else would bring the rest of the read (PAN-7659).
        if (this.gitHubLists.isCutOff(repository)) this.githubSchedule.noteChanged(repository);
        // Also the pieces that came before a failure.
        changed = this.showGitHubRows(asked) || changed;
        this.ticketTurns.tell(this.coldLists());
        this.ticketReads.tell();
      }
    }
    if (isCheckDue && !failed) {
      for (const name of await this.gitHubLists.check(octokit, named, Date.now(), isLowData())) this.githubSchedule.noteChanged(name);
      for (const repository of named.values()) changed = this.showGitHubRows(repository) || changed;
    }
    if (!failed && (read > 0 || postponed === 0)) this.notePollSuccess('github');
    state.lastFetchedAt = this.gitHubIssuesAsOf() ?? state.lastFetchedAt;
    this.cache.set('github', GITHUB_POLLS_KEY, this.githubSchedule.save());

    this.cache.issueRows.dropOldEntries([...repos.keys()]);

    if (changed) {
      console.log(`[IssueDataService] GitHub: ${state.lastFetchedIssues.length} issues (changed)`);
      this.pushUpdated();
      this.pushMeta();
    }
    return failed ? null : changed;
  }

  /** The open issues of a repository and the recently closed ones. */
  private async readGitHubRepoIssues(octokit: ReturnType<typeof createMeteredOctokit>, owner: string, repo: string, issuePrefix: string, fresh = false): Promise<any[]> {
    await this.gitHubLists.read(octokit, { owner, repo, issuePrefix }, fresh);
    return this.keptGitHubRows({ owner, repo, issuePrefix });
  }

  private keptGitHubRows(repository: GitHubRepository): any[] {
    const known = this.gitHubLists.known(repository);
    return known ? [...known.open, ...known.closed] : [];
  }

  /** Shows the rows of a repository as they are kept. True when that changed anything. */
  private showGitHubRows(repository: GitHubRepository): boolean {
    const state = this.trackers.github;
    const name = `${repository.owner}/${repository.repo}`;
    if (!this.gitHubLists.known(repository)) return false;
    const rows = this.keptGitHubRows(repository);
    const before = state.lastFetchedIssues.filter((row) => row.sourceRepo === name);
    state.lastFetchedIssues = [...state.lastFetchedIssues.filter((row) => row.sourceRepo !== name), ...rows];
    return rowsDiffer(rows, before);
  }

  // ---------------------------------------------------------------
  // Linear polling — TTL + incremental updatedAt
  // ---------------------------------------------------------------

  private async pollLinear(): Promise<boolean | null> {
    const apiKey = getLinearApiKey();
    if (!apiKey) {
      this.trackers.linear.lastFetchedIssues = [];
      return null;
    }
    // PAN-7684: every project of Linear rests, and one request reads them all.
    if (isLinearResting() && !isDeliberate()) return null;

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
        this.keptPolls.keepLinearFullRead(this.linearLastFullRefresh = now);
      } else {
        // No new data from incremental fetch
        allIssues = this.trackers.linear.lastFetchedIssues;
      }

      const oldData = this.trackers.linear.lastFetchedIssues;
      const changed = issuesChanged(allIssues, oldData);

      this.trackers.linear.lastFetchedIssues = allIssues;
      this.trackers.linear.lastFetchedAt = new Date().toISOString();
      this.notePollSuccess('linear');

      this.cache.set('linear', 'issues', allIssues, { ttlSeconds: DEFAULT_TTLS.linear });

      if (changed) {
        console.log(`[IssueDataService] Linear: ${allIssues.length} issues (changed)`);
        this.pushUpdated();
        this.pushMeta();
      }
      return changed;
    } catch (err: any) {
      console.error('[IssueDataService] Linear poll error:', err.message);
      this.notePollFailure('linear', err);
      return null;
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

      const { response, bodyText } = await withRequestLimit('Linear issue poll', LINEAR_REQUEST_LIMIT_MS, (signal) => networkCall({ host: 'api.linear.app', signal }, async () => {
        const answer = await fetch('https://api.linear.app/graphql', {
          signal,
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': apiKey,
          },
          body: JSON.stringify({ query, variables: { after: cursor } }),
        });
        return { response: answer, bodyText: await answer.text() };
      }));

      // Parse Linear rate-limit headers before throwing on errors.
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
        let message = `Linear API error: HTTP 429`;
        try {
          const body = JSON.parse(bodyText);
          if (body?.errors?.[0]?.message) message = body.errors[0].message;
        } catch { /* ignore non-JSON body */ }
        throw new Error(message);
      }

      const json = JSON.parse(bodyText) as {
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

  private async pollRally(options: PollOptions = {}): Promise<boolean | null> {
    const globalConfig = getRallyConfig();
    if (!globalConfig) {
      this.trackers.rally.lastFetchedIssues = [];
      return null;
    }

    // Validate config on first poll and log warnings
    if (!this.trackers.rally.lastFetchedAt) {
      const validation = validateRallyConfig(globalConfig);
      if (validation.warnings.length > 0) {
        console.warn('[Rally] Configuration warnings:', validation.warnings.join('; '));
      }
    }

    // Only fetch if cache is stale
    if (!options.force && !this.cache.isStale('rally', 'issues') && this.trackers.rally.lastFetchedIssues.length > 0) {
      return null;
    }

    try {
      const { rows, failures, leftOut } = await fetchRallyDashboardIssues(globalConfig, this.trackers.rally.lastFetchedIssues);

      // Compute derived feature status from child stories
      const allFormatted: any[] = computeDerivedFeatureStatus(rows);

      const oldData = this.trackers.rally.lastFetchedIssues;
      const changed = issuesChanged(allFormatted, oldData);

      this.takeRows('rally', allFormatted, failures, leftOut);

      if (changed) {
        console.log(`[IssueDataService] Rally: ${allFormatted.length} issues (changed)`);
        this.pushUpdated();
        this.pushMeta();
      }
      return failures.length > 0 ? null : changed;
    } catch (err: any) {
      const errorMsg = err.message?.includes('Could not parse')
        ? `${err.message} - Check Rally workspace/project configuration. Enable DEBUG=rally for query details.`
        : err.message;
      console.error('[IssueDataService] Rally poll error:', errorMsg);
      this.notePollFailure('rally', err);
      this.trackers.rally.lastError = errorMsg;
      return null;
    }
  }

  /** The rows of a poll. Projects that failed kept theirs, so neither the age nor the cached copy is renewed then (PAN-7396). */
  private takeRows(tracker: 'rally' | 'jira', rows: any[], failures: readonly unknown[], leftOut: readonly string[]): void {
    const state = this.trackers[tracker];
    state.lastFetchedIssues = rows;
    if (failures.length > 0) {
      this.notePollFailure(tracker, failures[0]);
      return;
    }
    // The time of the tracker is not that of a project it left out, which keeps the time of its own last read.
    const leftOutBefore = state.leftOut;
    state.leftOut = Object.fromEntries(leftOut.map((key) => [key, key in leftOutBefore ? leftOutBefore[key]! : state.lastFetchedAt]));
    if (leftOut.length > 0 || Object.keys(leftOutBefore).length > 0) this.cache.set(tracker, LEFT_OUT_KEY, state.leftOut);
    state.lastFetchedAt = new Date().toISOString();
    this.notePollSuccess(tracker);
    this.cache.set(tracker, 'issues', rows, { ttlSeconds: DEFAULT_TTLS[tracker] });
  }

  /** Poll every `tracker: jira` project on the Rally cadence (PAN-5152). */
  private async pollJira(options: PollOptions = {}): Promise<boolean | null> {
    const known = this.trackers.jira.lastFetchedIssues;
    if (!options.force && !this.cache.isStale('jira', 'issues') && known.length > 0) return null;
    const { fetchJiraDashboardIssues } = await import('./jira-issue-poller.js');
    const { rows, failures, leftOut } = await fetchJiraDashboardIssues(known);
    const changed = issuesChanged(rows, this.trackers.jira.lastFetchedIssues);
    this.takeRows('jira', rows, failures, leftOut);
    if (changed) {
      this.pushUpdated();
      this.pushMeta();
    }
    return failures.length > 0 ? null : changed;
  }
}
