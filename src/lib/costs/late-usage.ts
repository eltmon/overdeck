/**
 * Usage that stands only on a later transcript line of a reply (PAN-7898).
 *
 * Overdeck recorded the first line of each reply. For subagents, Claude Code wrote the final numbers only on a later line
 * from August to mid November 2026. The cost correction adds the difference as an entry of its own, because old entries are
 * never changed. The id of the entry is made from the id of the reply, so both stores refuse a second one, also when a fork
 * or another subagent repeats the reply.
 *
 * What was added is listed in `late-usage.jsonl` beside the archive, before it is recorded. The way back adds opposite
 * entries for it: nothing is deleted or changed in either store, and the correction adds none of it again.
 */
import { closeSync, existsSync, fsyncSync, openSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { calculateCost, getPricing, type AIProvider, type ModelPricing } from '../cost.js';
import { getSetting, setSetting } from '../overdeck/control-settings.js';
import type { CostEvent as StoredCostEvent } from '../overdeck/cost.js';
import { costArchivePath, getOverdeckDatabase } from '../overdeck/infra.js';
import { lateUsageId, removedId } from './correction-ids.js';
import type { CostEvent } from './events.js';
import { pricingModelId } from './read-pricing.js';
import { recordOverdeckCostEvents } from './reconciler.js';
import { streamCompleteLines } from './transcript-line-stream.js';

/** Settings: the sum for the Usage page; whether a person took all of it out; whether entries were recorded since the sum was made. */
const STATE_KEY = 'late_usage';
const REMOVED_KEY = 'late_usage_removed';
const UNSETTLED_KEY = 'late_usage_unsettled';
const REMOVE_BATCH = 1000;

interface LateUsageState { usd: number; from: string; to: string }

/** The counts of the stored entry. */
export interface StoredUsage {
  model: string | null;
  input: number | null;
  output: number | null;
  cache_read: number | null;
  cache_write: number | null;
  cache_write_1h: number | null;
  cost: number | null;
}

interface Counts { input: number; output: number; cacheRead: number; cacheWrite: number }

const priceOf = ({ input, output, cacheRead, cacheWrite }: Counts, cacheWrite1h: number, pricing: ModelPricing) =>
  calculateCost({ inputTokens: input, outputTokens: output, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite, cacheWrite1hTokens: cacheWrite1h }, pricing);

/**
 * What `last`, the last line of a reply, has more than the stored entry; null when it has nothing more, or less of one
 * kind, which says that it is not simply the later state of the same reply. Time and attribution are those of the caller.
 */
export function lateUsageEvent(last: CostEvent, stored: StoredUsage): CostEvent | null {
  const before: Counts = { input: stored.input ?? 0, output: stored.output ?? 0, cacheRead: stored.cache_read ?? 0, cacheWrite: stored.cache_write ?? 0 };
  const more: Counts = {
    input: last.input - before.input,
    output: last.output - before.output,
    cacheRead: last.cacheRead - before.cacheRead,
    cacheWrite: last.cacheWrite - before.cacheWrite,
  };
  const differences = Object.values(more);
  if (last.model !== stored.model || differences.some((count) => count < 0) || differences.every((count) => count === 0)) return null;
  const known1h = stored.cache_write_1h ?? 0;
  const last1h = Math.max(last.cacheWrite1h ?? known1h, known1h);
  const pricing = stored.cost! > 0 ? getPricing(last.provider as AIProvider, pricingModelId(last.model)) : null;
  const { contextTokens: _context, warnings: _warnings, ...identity } = last;
  return {
    ...identity,
    ...more,
    cost: pricing ? Math.round((priceOf(last, last1h, pricing) - priceOf(before, known1h, pricing)) * 1e6) / 1e6 : 0,
    requestId: lateUsageId(last.requestId!),
    cacheWrite1h: last1h - known1h,
    correction: 'late-usage',
  };
}

const listPath = () => join(dirname(costArchivePath()), 'late-usage.jsonl');

/** Whether a person took the late usage out again. */
export const isLateUsageRemoved = (): boolean => getSetting(REMOVED_KEY) === 'true';

/** For the Usage page: what was added and for which days; null when there is nothing, or when it was taken out again. */
export function lateUsageAdded(): LateUsageState | null {
  const saved = getSetting(STATE_KEY);
  return saved === null || isLateUsageRemoved() ? null : JSON.parse(saved) as LateUsageState;
}

/** Before the events are recorded: a stop between the two leaves ids without an entry, which the way back passes over. */
export function listLateUsage(events: readonly StoredCostEvent[]): void {
  if (events.length === 0) return;
  const file = openSync(listPath(), 'a', 0o600);
  try {
    // Writes all of it or throws. A line of its own also after one that a stop or a full disk cut off.
    writeFileSync(file, `\n${JSON.stringify({ ids: events.map((event) => event.requestId) })}\n`);
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
  setSetting(UNSETTLED_KEY, 'true');
}

async function listedIds(): Promise<Set<string>> {
  const ids = new Set<string>();
  if (!existsSync(listPath())) return ids;
  await streamCompleteLines(listPath(), (line) => {
    try {
      for (const id of (JSON.parse(line) as { ids: string[] }).ids) ids.add(id);
    } catch { /* empty, or cut off: its entries were not recorded */ }
  });
  return ids;
}

/**
 * At the end of every run of the correction, also of one after a stop: the sum for the Usage page is made from the entries
 * themselves. When a person took the usage out while the run was recording, what it still recorded is taken out here.
 */
export async function settleLateUsage(): Promise<void> {
  if (getSetting(UNSETTLED_KEY) !== 'true') return;
  if (isLateUsageRemoved()) {
    await removeLateUsage({ write: true });
  } else {
    const rowOf = getOverdeckDatabase().prepare('SELECT ts, cost FROM cost_events WHERE request_id = ?');
    let usd = 0;
    let from = Infinity;
    let to = -Infinity;
    for (const id of await listedIds()) {
      const row = rowOf.get(id) as { ts: number; cost: number | null } | undefined;
      if (!row) continue;
      usd += row.cost ?? 0;
      from = Math.min(from, row.ts);
      to = Math.max(to, row.ts);
    }
    if (to >= from) setSetting(STATE_KEY, JSON.stringify({ usd, from: new Date(from).toISOString(), to: new Date(to).toISOString() } satisfies LateUsageState));
  }
  setSetting(UNSETTLED_KEY, 'false');
}

interface ListedRow extends StoredUsage {
  ts: number; issue_id: string | null; agent_id: string | null; session_id: string | null; session_type: string | null;
  provider: string | null; source_file: string | null; account_key: string | null; request_id: string;
  effort: StoredCostEvent['effort'];
}

/** The same entry with every number below zero. */
function opposite(row: ListedRow): StoredCostEvent {
  return {
    ts: new Date(row.ts),
    issueId: row.issue_id as StoredCostEvent['issueId'],
    agentId: row.agent_id,
    sessionId: row.session_id,
    sessionType: row.session_type,
    provider: row.provider,
    model: row.model,
    input: -(row.input ?? 0),
    output: -(row.output ?? 0),
    cacheRead: -(row.cache_read ?? 0),
    cacheWrite: -(row.cache_write ?? 0),
    cost: -(row.cost ?? 0),
    requestId: removedId(row.request_id),
    sourceFile: row.source_file,
    accountKey: row.account_key,
    effort: row.effort,
    cacheWrite1h: -(row.cache_write_1h ?? 0),
    correction: 'late-usage',
  };
}

/** Takes out everything that is listed. Without `write` it only counts. A second run finds nothing more. */
export async function removeLateUsage(opts: { write: boolean }): Promise<{ entries: number; usd: number }> {
  const result = { entries: 0, usd: 0 };
  if (!existsSync(listPath())) return result;
  // First, so that neither a stop in the middle nor a correction that runs now lets anything be added again.
  if (opts.write) setSetting(REMOVED_KEY, 'true');
  const ids = await listedIds();
  const db = getOverdeckDatabase();
  const rowOf = db.prepare('SELECT * FROM cost_events WHERE request_id = ?');
  const found = [...ids].filter((id) => rowOf.get(removedId(id)) === undefined)
    .flatMap((id) => (rowOf.get(id) as ListedRow | undefined) ?? []);
  for (let next = 0; next < found.length; next += REMOVE_BATCH) {
    const rows = found.slice(next, next + REMOVE_BATCH);
    if (opts.write) await recordOverdeckCostEvents(rows.map(opposite));
    result.entries += rows.length;
    result.usd += rows.reduce((sum, row) => sum + (row.cost ?? 0), 0);
  }
  return result;
}
