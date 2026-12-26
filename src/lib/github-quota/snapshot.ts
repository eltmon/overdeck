/**
 * PAN-4264: build the operator-facing `GitHubQuotaSnapshot` from the ledger
 * and the pause file. The dashboard publishes it (read model +
 * `GET /api/github-quota`); `pan doctor github-quota` prints the same data.
 */

import {
  GITHUB_QUOTA_BUCKETS,
  GITHUB_QUOTA_CALLERS,
  GITHUB_QUOTA_POOLS,
  type GitHubQuotaBucket,
  type GitHubQuotaCaller,
  type GitHubQuotaCallerUsage,
  type GitHubQuotaFamilyUsage,
  type GitHubQuotaOpUsage,
  type GitHubQuotaPool,
  type GitHubQuotaRefusalRecord,
  type GitHubQuotaSample,
  type GitHubQuotaSnapshot,
  type GitHubQuotaUnattributed,
} from '@overdeck/contracts';
import {
  aggregateLedger,
  computeOwnUsageLow,
  readLedgerWindow,
  type LedgerAggregate,
  type LedgerEntry,
} from './ledger.js';
import { readSoakLog, unexplainedSince } from '../github-state/soak-log.js';
import { readActivePause } from './pause-gate.js';

const HOUR_MS = 3_600_000;
const KNOWN_CALLERS: ReadonlySet<string> = new Set(GITHUB_QUOTA_CALLERS);
/** The refusal log keeps the newest refusals only; a storm must not bloat the snapshot. */
const REFUSAL_LOG_LIMIT = 50;
/** The pool and bucket pairs the unattributed gap is reported for (PAN-6698 FR-21). */
const UNATTRIBUTED_POOLS: ReadonlyArray<{ pool: GitHubQuotaPool; bucket: GitHubQuotaBucket }> = [
  { pool: 'user', bucket: 'graphql' },
  { pool: 'user', bucket: 'rest' },
  { pool: 'app', bucket: 'rest' },
];

function knownCaller(name: string): GitHubQuotaCaller {
  return (KNOWN_CALLERS.has(name) ? name : 'other') as GitHubQuotaCaller;
}

/**
 * Per-caller usage, highest total points first. A caller name outside the
 * closed list (a hand-edited or foreign ledger line) is folded into `other`.
 */
export function callerUsage(aggregate: LedgerAggregate): GitHubQuotaCallerUsage[] {
  const merged = new Map<GitHubQuotaCaller, GitHubQuotaCallerUsage>();
  for (const [name, usage] of Object.entries(aggregate.byCaller)) {
    if (!usage) continue;
    const caller = knownCaller(name);
    const previous = merged.get(caller);
    const unreachable = (previous?.unreachable ?? 0) + usage.unreachable;
    merged.set(caller, {
      caller,
      graphql: {
        points: (previous?.graphql.points ?? 0) + usage.graphql.points,
        calls: (previous?.graphql.calls ?? 0) + usage.graphql.calls,
      },
      rest: {
        points: (previous?.rest.points ?? 0) + usage.rest.points,
        calls: (previous?.rest.calls ?? 0) + usage.rest.calls,
      },
      estimated: (previous?.estimated ?? false) || usage.estimated,
      ...(unreachable > 0 ? { unreachable } : {}),
    });
  }
  const total = (u: GitHubQuotaCallerUsage) => u.graphql.points + u.rest.points;
  return [...merged.values()].sort((a, b) => total(b) - total(a) || (b.unreachable ?? 0) - (a.unreachable ?? 0) || a.caller.localeCompare(b.caller));
}

/** The latest sample per pool and bucket, flattened. */
export function latestSamples(aggregate: LedgerAggregate): GitHubQuotaSample[] {
  const samples: GitHubQuotaSample[] = [];
  for (const pool of GITHUB_QUOTA_POOLS) {
    for (const bucket of GITHUB_QUOTA_BUCKETS) {
      const sample = aggregate.samples[pool]?.[bucket];
      if (!sample) continue;
      samples.push({
        pool,
        bucket,
        ts: sample.ts,
        remaining: sample.remaining,
        limit: sample.limit,
        ...(sample.resetAt ? { resetAt: sample.resetAt } : {}),
      });
    }
  }
  return samples;
}

/**
 * Points the latest sample of `(pool, bucket)` shows spent (`limit - remaining`)
 * that no metered caller claims: the sample's spent points minus the metered
 * points of that pool and bucket between the sample's window start
 * (`resetAt - 1h`) and the sample, floored at 0. `null` when there is no sample.
 */
function unattributedFor(
  aggregate: LedgerAggregate,
  entries: readonly LedgerEntry[],
  pool: GitHubQuotaPool,
  bucket: GitHubQuotaBucket,
): number | null {
  const sample = aggregate.samples[pool]?.[bucket];
  if (!sample) return null;
  const sampleMs = Date.parse(sample.ts);
  const resetMs = sample.resetAt ? Date.parse(sample.resetAt) : Number.NaN;
  const windowStartMs = Number.isFinite(resetMs) ? resetMs - HOUR_MS : sampleMs - HOUR_MS;
  let metered = 0;
  for (const entry of entries) {
    if (entry.kind !== 'call' || entry.pool !== pool || entry.bucket !== bucket) continue;
    const ms = Date.parse(entry.ts);
    if (ms >= windowStartMs && ms <= sampleMs) metered += entry.cost;
  }
  return Math.max(0, sample.limit - sample.remaining - metered);
}

/**
 * User-pool GraphQL points the latest sample shows spent that no metered
 * caller claims. 0 when there is no sample. Feeds the quota pill.
 */
export function unattributedPoints(aggregate: LedgerAggregate, entries: readonly LedgerEntry[]): number {
  return unattributedFor(aggregate, entries, 'user', 'graphql') ?? 0;
}

/**
 * PAN-6698 FR-21: the unattributed gap for `user graphql`, `user rest` and
 * `app rest`. A gap means calls that reach GitHub outside every metered door,
 * or another tool or machine spending the same identity's limit.
 */
export function unattributedByPool(aggregate: LedgerAggregate, entries: readonly LedgerEntry[]): GitHubQuotaUnattributed[] {
  return UNATTRIBUTED_POOLS.map(({ pool, bucket }) => ({
    pool,
    bucket,
    points: unattributedFor(aggregate, entries, pool, bucket),
  }));
}

/**
 * PAN-6698 FR-21: calls and points per caller and endpoint family, highest
 * points first. A line without a family (written before PAN-6698, or by an
 * older agent shim) counts under `unknown`.
 */
export function familyUsage(entries: readonly LedgerEntry[]): GitHubQuotaFamilyUsage[] {
  const rows = new Map<string, GitHubQuotaFamilyUsage>();
  for (const entry of entries) {
    if (entry.kind !== 'call' || entry.outcome === 'unreachable') continue;
    const caller = knownCaller(entry.caller);
    const family = entry.family ?? 'unknown';
    const key = `${caller}|${family}`;
    const row = rows.get(key) ?? { caller, family, points: 0, calls: 0 };
    rows.set(key, { ...row, points: row.points + entry.cost, calls: row.calls + 1 });
  }
  return [...rows.values()].sort((a, b) =>
    b.points - a.points || b.calls - a.calls || a.caller.localeCompare(b.caller) || a.family.localeCompare(b.family));
}

/** PAN-6698 FR-21: the `limit` operations that spent the most points (ties: most calls, then name). */
export function topOps(entries: readonly LedgerEntry[], limit = 10): GitHubQuotaOpUsage[] {
  const rows = new Map<string, GitHubQuotaOpUsage>();
  for (const entry of entries) {
    if (entry.kind !== 'call' || entry.outcome === 'unreachable' || !entry.op) continue;
    const row = rows.get(entry.op) ?? { op: entry.op, ...(entry.family ? { family: entry.family } : {}), points: 0, calls: 0 };
    rows.set(entry.op, { ...row, points: row.points + entry.cost, calls: row.calls + 1 });
  }
  return [...rows.values()]
    .sort((a, b) => b.points - a.points || b.calls - a.calls || a.op.localeCompare(b.op))
    .slice(0, Math.max(0, limit));
}

/** PAN-6698 FR-21: the refused calls, newest first, with the response facts the door recorded. */
export function refusalsByFamily(entries: readonly LedgerEntry[]): GitHubQuotaRefusalRecord[] {
  const refusals: GitHubQuotaRefusalRecord[] = [];
  for (const entry of entries) {
    if (entry.kind !== 'call') continue;
    if (entry.outcome !== 'rate_limited' && entry.outcome !== 'secondary_limited') continue;
    refusals.push({
      ts: entry.ts,
      kind: entry.outcome === 'secondary_limited' ? 'secondary' : 'primary',
      caller: knownCaller(entry.caller),
      pool: entry.pool,
      bucket: entry.bucket,
      ...(entry.family ? { family: entry.family } : {}),
      ...(entry.op ? { op: entry.op } : {}),
      ...(typeof entry.status === 'number' ? { status: entry.status } : {}),
      ...(entry.resource ? { resource: entry.resource } : {}),
      ...(typeof entry.remaining === 'number' ? { remaining: entry.remaining } : {}),
      ...(typeof entry.retryAfterSec === 'number' ? { retryAfterSec: entry.retryAfterSec } : {}),
    });
  }
  return refusals.sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts)).slice(0, REFUSAL_LOG_LIMIT);
}

/** Build the snapshot for `nowMs`. `login` comes from `getGitHubLogin()`. */
export function buildGitHubQuotaSnapshot(nowMs: number, login: string | null): GitHubQuotaSnapshot {
  const entries = readLedgerWindow(nowMs);
  const aggregate = aggregateLedger(entries);
  return {
    generatedAt: new Date(nowMs).toISOString(),
    login,
    callers: callerUsage(aggregate),
    samples: latestSamples(aggregate),
    pauses: readActivePause(nowMs),
    ownUsageLow: computeOwnUsageLow(aggregate, nowMs),
    unattributed: unattributedPoints(aggregate, entries),
    refusals: { ...aggregate.refusals },
    families: familyUsage(entries),
    topOps: topOps(entries),
    refusalLog: refusalsByFamily(entries),
    unattributedByPool: unattributedByPool(aggregate, entries),
    githubStateDivergences: unexplainedSince(readSoakLog(), nowMs - HOUR_MS),
  };
}
