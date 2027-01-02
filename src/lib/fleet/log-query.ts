/**
 * Reads the delegation log for people (PAN-8211): pages, numbers, an export, and the cancellation of a
 * delegation that still waits. `log-ledger.ts` owns the rows.
 *
 * Every function takes the access of the caller and applies it before the filter, so a page, the
 * numbers and the export of one person always show the same delegations. The route decides the access
 * from the credential; a filter can only narrow it.
 *
 * A decision by capabilities names the agents that its credential could see (PAN-8208). A request that the CLI makes
 * for a conversation is decided with the operator's view, and that conversation can read its row. So `forReader`
 * leaves the names out for every reader but the operator and the one who saw them.
 *
 * Refusals are not failures. Each rate names what it is a part of, and an amount that nobody knows
 * stays out of the sum and is counted as unknown.
 *
 * A cancellation wins only while the row is `queued`: while the work stands in the line of its target
 * (PAN-8212), and in the short time between the request and the launch. Work that runs
 * already is not canceled here: the answer says that it runs, and the stop routes of the worker end it.
 */
import {
  DELEGATION_EXPORT_MAX, type DelegationCancelAnswer, type DelegationCapabilityGroup, type DelegationGroup, type DelegationLogOutcome,
  type DelegationLogPage, type DelegationLogRecord, type DelegationLogSummary, type DelegationMatch, type DelegationOutcomeCounts, type DelegationPairGroup, type DelegationParty,
} from '@overdeck/contracts';

import { latestWorkerReport } from '../agents/worker/report.js';
import { endWithoutReport, WAIT_STARTUP_GRACE_MS } from '../agents/worker/wait.js';
import { delegationDatabase, delegationWhere, type DelegationFilter, ledgerLog, LIST_MAX } from './log-ledger.js';
import { cancelDelegation, queueTicketOfDelegation } from './queue-admit.js';
import { tellEnded } from './queue-drain.js';
import { settleServed } from './serve-receive.js';

/** Everything, or only what one agent, conversation or linked machine asked for. */
export type DelegationAccess = 'all' | { readonly callerId: string };

const SETTLE_EVERY_MS = 5_000;
const GROUPS_MAX = 50;
const OPTIONS_MAX = 200;

/** The filter within the access; null when the two exclude each other. */
function within(access: DelegationAccess, filter: DelegationFilter): DelegationFilter | null {
  if (access === 'all') return filter;
  if (filter.callerId !== undefined && filter.callerId !== access.callerId) return null;
  return { ...filter, callerId: access.callerId };
}

/** The record as this caller may read it, with its place in the line. Not every agent may see who owns a vendor (PAN-8213). */
export function forReader(access: DelegationAccess, logged: DelegationLogRecord): DelegationLogRecord {
  const full: DelegationLogRecord = logged.state === 'queued' ? { ...logged, queue: queueTicketOfDelegation(logged.id) } : logged;
  const { write } = full.selection;
  const record: DelegationLogRecord = access === 'all' || write === undefined ? full
    : { ...full, target: { kind: 'bot', id: 'owner', label: 'the owner' }, selection: { ...full.selection, write: { ...write, owner: null } } };
  const { selection } = record;
  const hidden = (match: DelegationMatch | undefined): boolean => access !== 'all' && match !== undefined && match.seenBy !== access.callerId;
  const bare = (match: DelegationMatch): DelegationMatch => ({ ...match, reason: null, candidatesLeftOut: 0 });
  const earlier = selection.earlier?.map((one) => (hidden(one.match) ? { match: bare(one.match), candidates: [] } : one));
  const some = selection.earlier?.some(({ match }) => hidden(match)) ?? false;
  if (!hidden(selection.match) && !some) return record;
  return {
    ...record,
    selection: { ...selection, ...(hidden(selection.match) ? { match: bare(selection.match!), candidates: [] } : {}), earlier },
    // Whoever works on it is no secret to the one who asked. The name of an agent that was refused is.
    target: hidden(selection.match) && selection.match!.rule === null ? { ...record.target, label: record.target.id } : record.target,
    // The reason of a refusal can name an agent too. Its code stays.
    reason: hidden(selection.match) ? null : record.reason,
    decisions: record.decisions.map((one) => ({ ...one, reason: null })),
  };
}

/** The dashboard answers other requests between two pages. */
const breathe = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

let settledAt = 0;

async function upToDate(): Promise<void> {
  const now = Date.now();
  if (now >= settledAt && now - settledAt < SETTLE_EVERY_MS) return;
  settledAt = now;
  await ledgerLog.settle(async (workerId) => {
    const report = await latestWorkerReport(workerId);
    // A worker that asked something can still end without an answer.
    if (report && report.status !== 'blocked') return { report, end: null };
    const end = await endWithoutReport(workerId);
    // Its last report may have come between the two looks.
    return { report: end === null ? report : await latestWorkerReport(workerId), end };
  }, WAIT_STARTUP_GRACE_MS);
  settleServed();
}

/** Whether the filter has a row after `last`. */
const more = (filter: DelegationFilter, last: DelegationLogRecord): boolean => ledgerLog.list(filter, { limit: 1, cursor: last.id }).length > 0;

async function page(access: DelegationAccess, filter: DelegationFilter, at: { limit: number; cursor?: string }): Promise<DelegationLogPage> {
  await upToDate();
  const own = within(access, filter);
  if (own === null) return { records: [], nextCursor: null };
  const limit = Math.min(at.limit, LIST_MAX);
  const records = ledgerLog.list(own, { limit, cursor: at.cursor });
  return { records: records.map((record) => forReader(access, record)), nextCursor: records.length === limit && more(own, records.at(-1)!) ? records.at(-1)!.id : null };
}

async function* jsonl(access: DelegationAccess, filter: DelegationFilter): AsyncGenerator<string> {
  await upToDate();
  const own = within(access, filter);
  if (own === null) return;
  for (const records of ledgerLog.pages(own)) {
    yield records.map((record) => `${JSON.stringify(forReader(access, record))}\n`).join('');
    await breathe();
  }
}

const COUNTED_AS: Record<DelegationLogOutcome, keyof DelegationOutcomeCounts> = {
  completed: 'completed',
  refused: 'refused', rejected: 'refused',
  failed: 'failed', 'timed-out': 'failed', lost: 'failed', 'not-delivered': 'failed', 'unknown-delivery': 'failed',
  canceled: 'canceled', stopped: 'canceled',
  'needs-input': 'waiting', 'needs-sign-in': 'waiting', 'waits-for-owner': 'waiting',
};

/** Adds up one group. */
function tally() {
  const outcomes = { completed: 0, refused: 0, failed: 0, canceled: 0, waiting: 0, open: 0 };
  const cost = { usd: 0, known: 0, of: 0 };
  const estimate = { actualUsd: 0, callerModelUsd: 0, known: 0 };
  const ends = { failed: 0, of: 0 };
  let answered = 0;
  return {
    add({ outcome, startedAt, usage }: DelegationLogRecord): void {
      const counted = outcome === null ? 'open' : COUNTED_AS[outcome];
      outcomes[counted] += 1;
      if (startedAt !== null || counted === 'refused') answered += 1;
      if (startedAt === null) return;
      cost.of += 1;
      if (counted === 'failed') ends.failed += 1;
      if (counted === 'failed' || counted === 'completed' || counted === 'waiting') ends.of += 1;
      if (usage.costUsd === null) return;
      cost.usd += usage.costUsd;
      cost.known += 1;
      if (usage.callerModelUsd === null) return;
      estimate.actualUsd += usage.costUsd;
      estimate.callerModelUsd += usage.callerModelUsd;
      estimate.known += 1;
    },
    group: (key: string): DelegationGroup => ({
      key,
      total: Object.values(outcomes).reduce((sum, count) => sum + count, 0),
      outcomes: { ...outcomes },
      refusals: { count: outcomes.refused, of: answered },
      failures: { count: ends.failed, of: ends.of },
      cost: { ...cost, usd: cost.known === 0 ? null : cost.usd },
      estimate: estimate.known === 0 ? null : { ...estimate },
    }),
  };
}
type Tally = ReturnType<typeof tally>;

const mostFirst = (a: DelegationGroup, b: DelegationGroup): number => b.total - a.total || a.key.localeCompare(b.key);

/** What the time window offers to choose from. */
function choices(access: DelegationAccess, { fromMs, beforeMs }: DelegationFilter): Pick<DelegationLogSummary, 'callers' | 'projects'> {
  const db = delegationDatabase();
  const { sql, values } = delegationWhere(within(access, { fromMs, beforeMs })!);
  return {
    callers: db.prepare(`
      SELECT caller_kind AS kind, caller_id AS id, caller_label AS label FROM delegation_log WHERE ${sql} GROUP BY caller_id ORDER BY COUNT(*) DESC, caller_id LIMIT ${OPTIONS_MAX}
    `).all<DelegationParty>(...values),
    projects: db.prepare(`SELECT DISTINCT project_key AS key FROM delegation_log WHERE ${sql} AND project_key IS NOT NULL ORDER BY project_key`)
      .all<{ key: string }>(...values).map(({ key }) => key),
  };
}

async function summary(access: DelegationAccess, filter: DelegationFilter): Promise<DelegationLogSummary> {
  await upToDate();
  const overall = tally();
  const pairs = new Map<string, { sum: Tally; caller: DelegationPairGroup['caller']; target: DelegationPairGroup['target'] }>();
  const capabilities = new Map<string, Tally>();
  const own = within(access, filter);
  let counted = 0;
  let last: DelegationLogRecord | undefined;
  for (const records of own === null ? [] : ledgerLog.pages(own)) {
    counted += records.length;
    last = records.at(-1);
    for (const record of records) {
      const { caller, target } = record;
      overall.add(record);
      const key = JSON.stringify([caller.kind, caller.label, target.kind, target.label]);
      let pair = pairs.get(key);
      if (!pair) pairs.set(key, pair = { sum: tally(), caller: { kind: caller.kind, label: caller.label }, target: { kind: target.kind, label: target.label } });
      pair.sum.add(record);
      for (const capability of new Set(record.capabilities)) {
        let sum = capabilities.get(capability);
        if (!sum) capabilities.set(capability, sum = tally());
        sum.add(record);
      }
    }
    await breathe();
  }
  return {
    truncated: counted >= DELEGATION_EXPORT_MAX && more(own!, last!),
    overall: overall.group('all'),
    pairs: [...pairs].map(([key, { sum, caller, target }]): DelegationPairGroup => ({ ...sum.group(key), caller, target })).sort(mostFirst).slice(0, GROUPS_MAX),
    capabilities: [...capabilities].map(([capability, sum]): DelegationCapabilityGroup => ({ ...sum.group(capability), capability })).sort(mostFirst).slice(0, GROUPS_MAX),
    ...choices(access, filter),
  };
}

/** One delegation, with the whole task when it is kept. Null also when the caller may not see it. */
async function detail(access: DelegationAccess, id: string): Promise<{ record: DelegationLogRecord; text: string | null } | null> {
  await upToDate();
  const record = ledgerLog.get(id);
  if (record === null || within(access, { callerId: record.caller.id }) === null) return null;
  return { record: forReader(access, record), text: ledgerLog.textOf(id) };
}

/** Null when there is no such delegation for this caller. */
async function cancel(access: DelegationAccess, id: string, revision: number): Promise<DelegationCancelAnswer | null> {
  const asked = cancelDelegation(id, revision, access === 'all' ? null : access.callerId);
  if (asked.kind === 'canceled') await tellEnded();
  const result = asked.kind === 'unknown' ? asked : { ...asked, record: forReader(access, asked.record) };
  switch (result.kind) {
    case 'unknown': return null;
    case 'canceled': return { code: 'canceled', record: result.record };
    case 'stale': return { code: 'stale-revision', record: result.record, error: 'The delegation changed since you looked at it. Look again, then cancel.' };
    case 'not-queued': return result.record.state === 'running'
      ? { code: 'already-running', record: result.record, error: 'The delegation runs already, so it cannot be canceled. Stop its worker instead.' }
      : { code: 'already-ended', record: result.record, error: 'The delegation has ended already.' };
  }
}

export const queryLog = { page, summary, jsonl, detail, cancel };
