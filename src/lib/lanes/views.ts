/**
 * Lane views: the derived read model behind `GET /api/lanes` and `pan lane list`
 * (.pan/drafts/pan-4223.md WI-5 step 1, D10, NFR-1, NFR-3).
 *
 * Rows come from `listAllLaneRows`, which includes archived lanes: reap
 * archives by default (D14, FR-24), and the enriched conversation list drops
 * archived rows, so it cannot be the row source. Liveness fields are joined
 * from the enriched list by name. Nothing here is stored: activity (D10),
 * the newest report, the iteration (D7) and git facts are computed per read,
 * then memoized per filter: a result is fresh for 20 s after its build
 * finishes, is answered up to 2 min old while one rebuild runs, and
 * invalidateLaneViews() makes callers wait for a build that starts after it
 * (PAN-6481).
 *
 * PAN-4638 WI-6: a lane on another machine comes from its stand-in. Its
 * activity, git facts, cost and last activity come from the follower's
 * mirror; nothing runs git or reads liveness here for it. Pairing keys on
 * names, so a remote critic pairs with a local builder and the reverse.
 */
import { stat } from 'node:fs/promises';

import { LANE_STARTING_GRACE_MS, laneActivityOf, type LaneActivity } from '@overdeck/contracts';

import { reportsDir } from '../agents/worker/ids.js';
import { latestWorkerReport, type WorkerReport, type WorkerReportStatus } from '../agents/worker/report.js';
import { withConcurrencyLimit } from '../concurrency.js';
import { getEnrichedConversationList } from '../overdeck/conversation-list.js';
import type { LaneRole } from '../overdeck/conversations.js';
import { laneIterations } from './iteration.js';
import { listAllLaneRows, type LaneRow } from './lane-rows.js';
import { readLaneGitFactsCached, type LaneGitNeed } from './git-facts.js';
import { judgedIteration, pairBuilder, type CriticSummary, type PairingRow, type VerdictState } from './pairing.js';
import { supersededLanes } from './reapable.js';
import type { LaneGitFacts } from './types.js';

export const LANE_VIEWS_FRESH_MS = 20_000;
export const LANE_VIEWS_STALE_MAX_MS = 120_000;
const MEMO_MAX_KEYS = 128;
const GIT_CONCURRENCY = 6;
const GIT_BACKED_ROLES: ReadonlySet<LaneRole> = new Set(['builder', 'critic', 'verifier', 'orchestrator']);

export type { LaneActivity };

export type { LaneGitFacts };

export interface LaneView {
  /** The local conversation id; null for a lane on another machine. */
  id: number | null;
  name: string;
  title: string | null;
  run: string;
  key: string;
  role: LaneRole;
  iteration: number;
  parentId: number | null;
  parentName: string | null;
  harness: string | null;
  model: string | null;
  effort: string | null;
  projectKey: string | null;
  cwd: string;
  activity: LaneActivity;
  /** PAN-7057: a tool call of this lane has waited for permission since then. */
  approvalWaitingSince: string | null;
  report: { seq: number; at: string; status: WorkerReportStatus; head: string | null; branch: string | null } | null;
  git: LaneGitFacts | null;
  costUsd: number | null;
  createdAt: string;
  lastActivityAt: string | null;
  archived: boolean;
  /** PAN-5094 FR-6: a newer iteration superseded this lane and `pan lane reap` can remove it now. */
  reapable: boolean;
  /** The newest lane of the iteration that superseded this one; null unless reapable. */
  supersededBy: string | null;
  /** Critic and verifier lanes with a link: the builder row judged (WI-20). */
  criticOf: { id: number | null; name: string; key: string; iteration: number } | null;
  /** Critic and verifier lanes only. */
  verdict: { value: VerdictState; defects: number | null; file: string | null } | null;
  /** Builder lanes only; [] otherwise. */
  critics: CriticSummary[];
  latestVerdict: CriticSummary | null;
  answering: CriticSummary | null;
  /** PAN-4638 FR-5: the machine a remote lane runs on; null for a lane on this machine. */
  machine: { environmentId: string; label: string; reachable: boolean; lastSeenAt: string | null } | null;
}

export interface LaneViewFilter {
  run?: string;
  parentName?: string;
  key?: string;
  role?: LaneRole;
}

/** The liveness fields the enriched conversation list carries per row. */
interface EnrichedLiveness {
  name: string;
  sessionAlive?: boolean;
  isWorking?: boolean;
  pendingInputCount?: number;
  approvalWaitingSince?: string;
  lastActivityAt?: string | null;
  totalCost?: number;
}

/** Test seams; production callers use the defaults. */
export interface LaneViewDeps {
  enrichedList?: () => Promise<readonly unknown[]>;
  latestReport?: (id: string) => Promise<WorkerReport | null>;
  gitFacts?: (cwd: string) => Promise<LaneGitFacts | null>;
  now?: () => number;
}

const LIVE_ACTIVITIES: ReadonlySet<LaneActivity> = new Set(['working', 'needs-you', 'starting']);

/** `live` for an active lane or an idle one that has not reported; `settled` otherwise. */
function gitNeedOf(activity: LaneActivity, reported: boolean): LaneGitNeed {
  return LIVE_ACTIVITIES.has(activity) || (activity === 'idle' && !reported) ? 'live' : 'settled';
}

/**
 * Every lane of each (run, key) the rows belong to, archived included: D7
 * counts over the whole group, and a critic pairs with a builder another
 * conversation may have launched (WI-20).
 */
async function laneGroupsOf(rows: readonly LaneRow[]): Promise<LaneRow[]> {
  const groups = new Map<string, { run: string; key: string }>();
  for (const row of rows) groups.set(`${row.run}\u0000${row.key}`, { run: row.run, key: row.key });
  const seen = new Set<string>();
  const context: LaneRow[] = [];
  for (const group of groups.values()) {
    for (const row of await listAllLaneRows(group)) {
      if (!seen.has(row.name)) {
        seen.add(row.name);
        context.push(row);
      }
    }
  }
  return context;
}

const REPORT_CACHE_MAX = 4_096;
/**
 * PAN-6481: each lane's newest report, valid while its reports directory's mtime
 * is unchanged. writeWorkerReport creates a file there (temp file + rename), so a
 * new report always changes the mtime; an unchanged lane costs one stat.
 */
const reportCache = new Map<string, { dirMtimeMs: number | null; report: WorkerReport | null }>();

async function cachedLatestReport(name: string): Promise<WorkerReport | null> {
  const id = `conv-${name}`;
  const dirMtimeMs = await stat(reportsDir(id)).then((info) => info.mtimeMs, () => null);
  const hit = reportCache.get(name);
  if (hit && hit.dirMtimeMs === dirMtimeMs) return hit.report;
  const report = await latestWorkerReport(id);
  reportCache.delete(name);
  reportCache.set(name, { dirMtimeMs, report });
  if (reportCache.size > REPORT_CACHE_MAX) reportCache.delete(reportCache.keys().next().value!);
  return report;
}

/** WI-6 step 2: a remote lane's activity from its stand-in, never from this machine. */
function remoteActivity(row: LaneRow, now: number): LaneActivity {
  const mirror = row.remote?.mirror ?? null;
  if (row.archivedAt !== null) return 'stopped';
  if (mirror === null) return now - Date.parse(row.createdAt) < LANE_STARTING_GRACE_MS ? 'starting' : 'failed-to-start';
  return mirror.state === 'gone' ? 'stopped' : mirror.activity;
}

async function buildLaneViews(filter: LaneViewFilter, deps: LaneViewDeps, now: number): Promise<LaneView[]> {
  const rows = await listAllLaneRows(filter);
  if (rows.length === 0) return [];
  const enriched = await (deps.enrichedList ?? (() => getEnrichedConversationList(500, 0, { allowStale: true })))();
  const liveness = new Map<string, EnrichedLiveness>();
  for (const entry of enriched as EnrichedLiveness[]) liveness.set(entry.name, entry);
  // PAN-6481: without a parent or role filter, rows already hold every lane of every (run, key) group.
  const context = filter.parentName !== undefined || filter.role !== undefined ? await laneGroupsOf(rows) : rows;
  const iterations = laneIterations(context);
  const reports = new Map<string, WorkerReport | null>();
  const readReport = deps.latestReport ? (name: string) => deps.latestReport!(`conv-${name}`) : cachedLatestReport;
  await withConcurrencyLimit(context.map((row) => async () => {
    reports.set(row.name, await readReport(row.name));
  }), GIT_CONCURRENCY);
  const activityOf = (row: LaneRow): LaneActivity => {
    if (!row.local) return remoteActivity(row, now);
    return laneActivityOf({ ...row.local, ...(row.archivedAt === null ? liveness.get(row.name) : undefined) }, now);
  };
  const pairingRows = context.map((row): PairingRow => {
    const report = reports.get(row.name) ?? null;
    return {
      id: row.id,
      name: row.name,
      run: row.run,
      key: row.key,
      role: row.role,
      iteration: iterations.get(row.name) ?? 1,
      createdAt: row.createdAt,
      criticOfName: row.criticOfName,
      activity: activityOf(row),
      report: report ? { status: report.status, ...(report.verdict ? { verdict: report.verdict } : {}) } : null,
    };
  });
  const pairingByName = new Map(pairingRows.map((row) => [row.name, row]));
  const superseded = supersededLanes(context.map((row) => ({
    name: row.name,
    run: row.run,
    key: row.key,
    role: row.role,
    iteration: iterations.get(row.name) ?? 1,
    createdAt: row.createdAt,
    archived: row.archivedAt !== null,
    activity: activityOf(row),
    reported: (reports.get(row.name) ?? null) !== null,
  })));

  // PAN-6481: one read per cwd; `live` wins when rows sharing a cwd disagree.
  const gitByCwd = new Map<string, LaneGitFacts | null>();
  if (!deps.gitFacts) {
    const wanted = new Map<string, LaneGitNeed>();
    for (const row of rows) {
      if (row.remote || row.archivedAt !== null || !GIT_BACKED_ROLES.has(row.role)) continue;
      const need = gitNeedOf(activityOf(row), reports.get(row.name) != null);
      if (wanted.get(row.cwd) !== 'live') wanted.set(row.cwd, need);
    }
    await withConcurrencyLimit([...wanted].map(([cwd, need]) => async () => {
      gitByCwd.set(cwd, await readLaneGitFactsCached({ cwd, need, now }));
    }), GIT_CONCURRENCY);
  }

  return withConcurrencyLimit(rows.map((row) => async (): Promise<LaneView> => {
    const archived = row.archivedAt !== null;
    const { role, local, remote } = row;
    const live = archived || !local ? undefined : liveness.get(row.name);
    const mirror = remote?.mirror ?? null;
    const report = reports.get(row.name) ?? null;
    const activity = activityOf(row);
    const git = remote
      ? (mirror?.git ?? null)
      : archived || !GIT_BACKED_ROLES.has(role)
        ? null
        : deps.gitFacts ? await deps.gitFacts(row.cwd) : (gitByCwd.get(row.cwd) ?? null);
    const pairing = pairingByName.get(row.name);
    const judge = role === 'critic' || role === 'verifier';
    const judged = judge && pairing?.criticOfName ? pairingByName.get(pairing.criticOfName) : undefined;
    const judgedAt = judge && pairing ? judgedIteration(pairing, pairingByName) : null;
    const verdict = report?.status === 'done' ? report.verdict : undefined;
    const builderPairing = role === 'builder' && pairing ? pairBuilder(pairing, pairingRows) : null;
    return {
      id: row.id,
      name: row.name,
      title: row.title,
      run: row.run,
      key: row.key,
      role,
      iteration: iterations.get(row.name) ?? 1,
      parentId: row.parentId,
      parentName: row.parentName,
      harness: row.harness,
      model: row.model,
      effort: row.effort,
      projectKey: row.projectKey,
      cwd: row.cwd,
      activity,
      approvalWaitingSince: archived ? null : live?.approvalWaitingSince ?? null,
      report: report
        ? { seq: report.seq, at: report.at, status: report.status, head: report.git?.head ?? null, branch: report.git?.branch ?? null }
        : null,
      git,
      costUsd: remote ? (mirror?.costUsd ?? null) : (live?.totalCost ?? local?.totalCost ?? null),
      createdAt: row.createdAt,
      lastActivityAt: remote ? (mirror?.lastActivityAt ?? null) : (live?.lastActivityAt ?? null),
      archived,
      reapable: superseded.has(row.name),
      supersededBy: superseded.get(row.name) ?? null,
      criticOf: judged && judgedAt !== null ? { id: judged.id, name: judged.name, key: judged.key, iteration: judgedAt } : null,
      verdict: judge ? { value: verdict?.value ?? 'pending', defects: verdict?.defects ?? null, file: verdict?.file ?? null } : null,
      critics: builderPairing?.critics ?? [],
      latestVerdict: builderPairing?.latestVerdict ?? null,
      answering: builderPairing?.answering ?? null,
      machine: remote
        ? {
          environmentId: remote.facts.environmentId,
          label: remote.facts.label,
          reachable: mirror?.unreachableSince == null,
          lastSeenAt: mirror?.lastSeenAt ?? null,
        }
        : null,
    };
  }), GIT_CONCURRENCY);
}

interface LaneViewsMemo {
  settled: { views: LaneView[]; settledAt: number; gen: number } | null;
  running: { promise: Promise<LaneView[]>; gen: number } | null;
  queued: Promise<LaneView[]> | null;
}

const memo = new Map<string, LaneViewsMemo>();
let generation = 0;

/** LRU lookup: a hit moves the key to the newest position; eviction skips entries with a build in progress. */
function memoEntry(key: string): LaneViewsMemo {
  let entry = memo.get(key);
  if (entry) {
    memo.delete(key);
  } else {
    entry = { settled: null, running: null, queued: null };
  }
  memo.set(key, entry);
  if (memo.size > MEMO_MAX_KEYS) {
    for (const [oldKey, old] of memo) {
      if (oldKey !== key && !old.running && !old.queued) {
        memo.delete(oldKey);
        break;
      }
    }
  }
  return entry;
}

/** Test seam: empties the memo and the report cache. */
export function __resetLaneViewsForTests(): void {
  memo.clear();
  reportCache.clear();
}

/** Marks every memoized view list stale (e.g. after a launch, report, stop or reap). A running build finishes; callers wait for one rebuild after it. */
export function invalidateLaneViews(): void {
  generation += 1;
}

function runBuild(entry: LaneViewsMemo, filter: LaneViewFilter, deps: LaneViewDeps, clock: () => number): Promise<LaneView[]> {
  const gen = generation;
  const promise = buildLaneViews(filter, deps, clock()).then((views) => {
    // PAN-6481: stamp completion, not start, so a slow build is not born expired.
    if (!entry.settled || entry.settled.gen <= gen) entry.settled = { views, settledAt: clock(), gen };
    return views;
  });
  entry.running = { promise, gen };
  void promise.then(
    () => { if (entry.running?.promise === promise) entry.running = null; },
    () => { if (entry.running?.promise === promise) entry.running = null; },
  );
  return promise;
}

/** A build that started under the current generation: join the running one, queue one behind an older one, or start one. */
function currentBuild(entry: LaneViewsMemo, filter: LaneViewFilter, deps: LaneViewDeps, clock: () => number): Promise<LaneView[]> {
  if (entry.running && entry.running.gen === generation) return entry.running.promise;
  if (entry.running) {
    entry.queued ??= entry.running.promise.then(() => undefined, () => undefined).then(() => {
      entry.queued = null;
      return currentBuild(entry, filter, deps, clock);
    });
    return entry.queued;
  }
  return runBuild(entry, filter, deps, clock);
}

export function listLaneViews(filter: LaneViewFilter = {}, deps: LaneViewDeps = {}): Promise<LaneView[]> {
  const clock = deps.now ?? Date.now;
  const now = clock();
  const key = JSON.stringify([filter.run ?? null, filter.parentName ?? null, filter.key ?? null, filter.role ?? null]);
  const entry = memoEntry(key);
  const settled = entry.settled;
  if (settled && settled.gen === generation) {
    const age = now - settled.settledAt;
    if (age < LANE_VIEWS_FRESH_MS) return Promise.resolve(settled.views);
    if (age < LANE_VIEWS_STALE_MAX_MS) {
      if (!entry.running && !entry.queued) void currentBuild(entry, filter, deps, clock).catch(() => undefined);
      return Promise.resolve(settled.views);
    }
  }
  return currentBuild(entry, filter, deps, clock);
}
