/**
 * Usage page machine filter (PAN-6056 FR-11): merge linked machines'
 * `GET /api/usage/spend` answers into this machine's.
 *
 * Each selected online link is asked for its own spend for the same period
 * and providers (5 s, AbortController + setTimeout so fake timers drive it).
 * Coverage reports each one: `ok`, `offline` (not connected), `unsupported`
 * (it answered 404: an Overdeck without the Usage page) or `error`.
 *
 * An older Overdeck leaves out `advisor` and `unknownCacheWrite` (PAN-7459):
 * they read as false and 0.
 *
 * Totals, the series, share bars and the breakdown rows are summed by key.
 * The heatmap, cache metrics, stats, recent sessions and model detail stay
 * this machine's. Cross-machine duplicate requests are not removed here; the
 * Machines section (`/api/fleet/usage`) keeps its de-duplicated fleet totals.
 */
import { linkFetch } from '../../../lib/anywhere/link-client.js';
import { listLinks, type MachineLink } from '../../../lib/anywhere/link-store.js';
import type { UsagePeriod } from '../../../lib/costs/usage-rollup-totals.js';
import type { UsageSpendAnswer } from './usage-spend.js';
import { currentLinkSupervisor } from './anywhere-boot.js';
import { connectingStatusSource, type LinkStatusSource } from './machine-link-service.js';

export const FLEET_SPEND_TIMEOUT_MS = 5_000;

export type CoverageStatus = 'ok' | 'offline' | 'unsupported' | 'error';

export interface MachineCoverage {
  environmentId: string;
  label: string;
  status: CoverageStatus;
}

export interface FleetSpendDeps {
  links: () => Promise<MachineLink[]>;
  status: LinkStatusSource['status'];
  fetchPeer: (environmentId: string, path: string, signal: AbortSignal) => Promise<{ status: number; json: unknown }>;
}

export const defaultFleetSpendDeps = (): FleetSpendDeps => ({
  links: listLinks,
  status: (linkId) => (currentLinkSupervisor() ?? connectingStatusSource).status(linkId),
  fetchPeer: (environmentId, path, signal) => linkFetch(environmentId, path, { actor: 'operator', signal }),
});

async function withTimeout<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FLEET_SPEND_TIMEOUT_MS);
  try {
    return await Promise.race([
      work(controller.signal),
      new Promise<never>((_, reject) => controller.signal.addEventListener('abort', () => reject(new Error('timeout')), { once: true })),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function isSpendAnswer(value: unknown): value is UsageSpendAnswer {
  const body = value as Partial<UsageSpendAnswer> | null;
  return !!body && typeof body.totals?.cost === 'number' && Array.isArray(body.series) && typeof body.breakdowns === 'object';
}

type Answer = UsageSpendAnswer;
type Totals = Answer['totals'];

function mergeTotals(a: Totals, b: Totals): Totals {
  const cost = a.cost + b.cost;
  const processed = a.tokens.processed + b.tokens.processed;
  return {
    cost,
    tokens: {
      input: a.tokens.input + b.tokens.input,
      output: a.tokens.output + b.tokens.output,
      cacheRead: a.tokens.cacheRead + b.tokens.cacheRead,
      cacheWrite: a.tokens.cacheWrite + b.tokens.cacheWrite,
      processed,
    },
    events: a.events + b.events,
    sessions: a.sessions + b.sessions,
    unpricedShare: processed > 0 ? (a.unpricedShare * a.tokens.processed + b.unpricedShare * b.tokens.processed) / processed : 0,
    cacheSavings: a.cacheSavings + b.cacheSavings,
    planShare: cost > 0 ? (a.planShare * a.cost + b.planShare * b.cost) / cost : 0,
    unknownCacheWrite: (a.unknownCacheWrite ?? 0) + (b.unknownCacheWrite ?? 0),
  };
}

type Bucket = Answer['series'][number];

function mergeBuckets(a: readonly Bucket[], b: readonly Bucket[], newestFirst: boolean): Bucket[] {
  const byStart = new Map<number, Bucket>();
  const providers = new Set<string>();
  for (const bucket of [...a, ...b]) for (const provider of Object.keys(bucket.byProvider)) providers.add(provider);
  for (const bucket of [...a, ...b]) {
    const merged = byStart.get(bucket.start) ?? {
      start: bucket.start,
      byProvider: Object.fromEntries([...providers].sort().map((provider) => [provider, { cost: 0, tokens: 0 }])),
      total: { cost: 0, tokens: 0, unknownCacheWrite: 0 },
    };
    for (const [provider, value] of Object.entries(bucket.byProvider)) {
      const slot = merged.byProvider[provider] ?? { cost: 0, tokens: 0 };
      slot.cost += value.cost;
      slot.tokens += value.tokens;
      merged.byProvider[provider] = slot;
    }
    merged.total.cost += bucket.total.cost;
    merged.total.tokens += bucket.total.tokens;
    merged.total.unknownCacheWrite += bucket.total.unknownCacheWrite ?? 0;
    byStart.set(bucket.start, merged);
  }
  const sorted = [...byStart.values()].sort((x, y) => x.start - y.start);
  return newestFirst ? sorted.reverse() : sorted;
}

function mergeShareParts<P extends { key: string; value: number }>(a: readonly P[], b: readonly P[]): P[] {
  const out = a.map((part) => ({ ...part }));
  for (const part of b) {
    const found = out.find((candidate) => candidate.key === part.key);
    if (found) found.value += part.value;
    else out.push({ ...part });
  }
  return out;
}

/** Sums rows with the same key; `planShare` is cost-weighted and `share` is recomputed. */
function mergeRows<R extends { cost: number; tokens: number; share: number; planShare: number }>(
  a: readonly R[],
  b: readonly R[],
  keyOf: (row: R) => string,
  extra: (into: R, from: R) => void = () => {},
): R[] {
  const byKey = new Map<string, R>();
  for (const row of [...a, ...b]) {
    const found = byKey.get(keyOf(row));
    if (!found) {
      byKey.set(keyOf(row), { ...row });
      continue;
    }
    const cost = found.cost + row.cost;
    found.planShare = cost > 0 ? (found.planShare * found.cost + row.planShare * row.cost) / cost : 0;
    found.cost = cost;
    found.tokens += row.tokens;
    extra(found, row);
  }
  const rows = [...byKey.values()].sort((x, y) => y.cost - x.cost || y.tokens - x.tokens);
  const total = rows.reduce((sum, row) => sum + row.cost, 0);
  for (const row of rows) row.share = total > 0 ? row.cost / total : 0;
  return rows;
}

/** This machine's answer plus a peer's: summed parts merged, this machine's heatmap, cache, stats, sessions and models kept. */
export function mergeSpend(self: Answer, peer: Answer): Answer {
  const model = mergeRows(self.breakdowns.model, peer.breakdowns.model, (row) => `${row.model}\u0000${row.advisor ?? false}`, (into, from) => {
    into.unpricedTokens += from.unpricedTokens;
    into.unpriced = into.unpriced || from.unpriced;
    into.inferred = into.inferred || from.inferred;
  }).map((row, index) => ({ ...row, advisor: row.advisor ?? false, rank: index + 1 }));
  return {
    ...self,
    providers: [...new Set([...self.providers, ...peer.providers])].sort(),
    totals: mergeTotals(self.totals, peer.totals),
    series: mergeBuckets(self.series, peer.series, false),
    shares: {
      tokens: mergeShareParts(self.shares.tokens, peer.shares.tokens),
      cost: mergeShareParts(self.shares.cost, peer.shares.cost),
    },
    breakdowns: {
      model,
      project: mergeRows(self.breakdowns.project, peer.breakdowns.project, (row) => row.project, (into, from) => {
        into.weekCost += from.weekCost;
        into.prefixes = [...new Set([...(into.prefixes ?? []), ...(from.prefixes ?? [])])].sort();
      }),
      issue: mergeRows(self.breakdowns.issue, peer.breakdowns.issue, (row) => row.key),
      bucket: mergeBuckets(self.breakdowns.bucket, peer.breakdowns.bucket, true),
    },
  };
}

async function readPeerSpend(link: MachineLink, path: string, deps: FleetSpendDeps): Promise<{ status: CoverageStatus; answer: Answer | null }> {
  if (deps.status(link.id).state !== 'online') return { status: 'offline', answer: null };
  try {
    const response = await withTimeout((signal) => deps.fetchPeer(link.environmentId, path, signal));
    if (response.status === 404) return { status: 'unsupported', answer: null };
    if (response.status !== 200 || !isSpendAnswer(response.json)) return { status: 'error', answer: null };
    return { status: 'ok', answer: response.json };
  } catch {
    return { status: 'error', answer: null };
  }
}

/** Merges each selected link's spend into `self`; `machineIds` are environment ids (`self` is ignored). */
export async function readFleetSpend(
  self: Answer,
  period: UsagePeriod,
  providers: readonly string[],
  machineIds: readonly string[],
  deps: FleetSpendDeps = defaultFleetSpendDeps(),
): Promise<{ merged: Answer; coverage: MachineCoverage[] }> {
  const wanted = new Set(machineIds.filter((id) => id !== 'self'));
  const links = (await deps.links()).filter((link) => !link.revokedAt && wanted.has(link.environmentId));
  const query = new URLSearchParams({ period });
  if (providers.length > 0) query.set('providers', providers.join(','));
  const path = `/api/usage/spend?${query.toString()}`;
  const results = await Promise.all(links.map(async (link) => ({ link, ...(await readPeerSpend(link, path, deps)) })));

  let merged = self;
  const coverage: MachineCoverage[] = [];
  for (const { link, status, answer } of results.sort((a, b) => a.link.label.localeCompare(b.link.label))) {
    coverage.push({ environmentId: link.environmentId, label: link.label, status });
    if (answer) merged = mergeSpend(merged, answer);
  }
  return { merged, coverage };
}
