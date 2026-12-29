/**
 * Today's spend for GET /api/metrics/costs and GET /api/metrics/summary (PAN-7871).
 *
 * Reads the usage ledger from local midnight, so its total is the "today" of
 * GET /api/costs/summary, and names what each row is: an agent, a
 * conversation, or a session that Overdeck cannot assign.
 */
import type { ConversationSessionLookup, NoIssueBucket } from '../../../lib/costs/attribution.js';
import { ensureLiteLlmPrices } from '../../../lib/costs/litellm-prices.js';
import { currentReadPricing } from '../../../lib/costs/read-pricing.js';
import { usageWindowStarts } from '../../../lib/costs/request-digest.js';
import { isRealIssueId, issueKeyOf } from '../../../lib/costs/usage-rollup-breakdowns.js';
import { HOUR_MS, priceRows, type PricedRow } from '../../../lib/costs/usage-rollup-totals.js';
import { getConversationByName, isAgentConversationName } from '../../../lib/overdeck/conversations.js';
import { rowsOfToday } from './cost-summary.js';
import { getUsageLedger } from './shared-usage-ledger.js';
import type { UsageLedger } from './usage-ledger.js';
import { memoizedConversationLookup } from './usage-spend.js';

const TOP_ROWS = 10;
const ISSUE_AGENT = /^(agent|planning|strike)-/;

export interface SpenderRow {
  /** The agent's id, the conversation's name, or the id a session without either was recorded under. */
  agentId: string;
  cost: number;
  kind: 'agent' | 'conversation' | 'session';
  /** The real issue with the highest cost in the row. */
  issueId: string | null;
  /** Set when `issueId` is null. */
  bucket: NoIssueBucket | null;
  conversation: { name: string; title: string | null } | null;
}

export interface TodaySpend {
  dailyTotal: number;
  /** Local midnight of this computer, as an ISO instant. */
  dayStart: string;
  /** IANA name of this computer's time zone. */
  timeZone: string;
  topAgents: SpenderRow[];
  /** A bucket's key is its `issueId`. */
  topIssues: Array<{ issueId: string; kind: 'issue' | 'bucket'; cost: number }>;
}

export interface BucketSpend {
  bucket: NoIssueBucket;
  cost: number;
  dayStart: string;
  timeZone: string;
  rows: SpenderRow[];
}

export interface TodaySpendDeps {
  ledger: () => UsageLedger;
  now: () => number;
  lookup: () => ConversationSessionLookup;
  title: (conversationName: string) => string | null;
}

const defaultTodaySpendDeps = (): TodaySpendDeps => ({
  ledger: getUsageLedger,
  now: Date.now,
  lookup: memoizedConversationLookup,
  title: (name) => getConversationByName(name)?.title ?? null,
});

async function readToday(deps: TodaySpendDeps) {
  const ledger = deps.ledger();
  await ledger.catchUp();
  const now = deps.now();
  const dayStart = usageWindowStarts(now).today;
  // The ledger filters by UTC hour, and in some time zones midnight is inside one.
  const rows = ledger.rows(Math.floor(Date.parse(dayStart) / HOUR_MS) * HOUR_MS);
  const today = rowsOfToday(priceRows(rows, currentReadPricing()), now);
  if (today.some((row) => row.source === 'unpriced')) void ensureLiteLlmPrices(now);
  return { today, dayStart, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone };
}

const costOf = (rows: readonly PricedRow[]) => rows.reduce((sum, row) => sum + row.effectiveCost, 0);

function addCost<K>(costs: Map<K, number>, key: K, cost: number): void {
  costs.set(key, (costs.get(key) ?? 0) + cost);
}

function highest<K>(costs: ReadonlyMap<K, number>): K | null {
  let best: { key: K; cost: number } | null = null;
  for (const [key, cost] of costs) if (!best || cost > best.cost) best = { key, cost };
  return best?.key ?? null;
}

function spenderOf(row: PricedRow, lookup: ConversationSessionLookup): Pick<SpenderRow, 'kind' | 'agentId'> {
  const hasIssue = isRealIssueId(row.issueId);
  if (hasIssue && ISSUE_AGENT.test(row.agentId)) return { kind: 'agent', agentId: row.agentId };
  const name = lookup({ sessionId: row.sessionId || null, agentId: row.agentId })?.name;
  if (name) return { kind: hasIssue && isAgentConversationName(name) ? 'agent' : 'conversation', agentId: name };
  return { kind: 'session', agentId: row.agentId };
}

function spenders(rows: readonly PricedRow[], lookup: ConversationSessionLookup, title: TodaySpendDeps['title'], limit = Infinity): SpenderRow[] {
  const groups = new Map<string, Pick<SpenderRow, 'kind' | 'agentId'> & { cost: number; issues: Map<string, number>; buckets: Map<NoIssueBucket, number> }>();
  for (const row of rows) {
    const spender = spenderOf(row, lookup);
    const id = `${spender.kind}\u0000${spender.agentId}`;
    let group = groups.get(id);
    if (!group) {
      group = { ...spender, cost: 0, issues: new Map(), buckets: new Map() };
      groups.set(id, group);
    }
    group.cost += row.effectiveCost;
    const { key, kind } = issueKeyOf(row, lookup);
    if (kind === 'issue') addCost(group.issues, key, row.effectiveCost);
    else addCost(group.buckets, key as NoIssueBucket, row.effectiveCost);
  }
  return [...groups.values()]
    .sort((a, b) => b.cost - a.cost || a.agentId.localeCompare(b.agentId))
    .slice(0, limit)
    .map(({ kind, agentId, cost, issues, buckets }) => {
      const issueId = highest(issues);
      return {
        agentId,
        cost,
        kind,
        issueId,
        bucket: issueId === null ? highest(buckets) : null,
        conversation: kind === 'conversation' ? { name: agentId, title: title(agentId) } : null,
      };
    });
}

export async function buildTodaySpend(deps: TodaySpendDeps = defaultTodaySpendDeps()): Promise<TodaySpend> {
  const { today, dayStart, timeZone } = await readToday(deps);
  const lookup = deps.lookup();
  const issues = new Map<string, { kind: 'issue' | 'bucket'; cost: number }>();
  for (const row of today) {
    const { key, kind } = issueKeyOf(row, lookup);
    const issue = issues.get(key) ?? { kind, cost: 0 };
    issue.cost += row.effectiveCost;
    issues.set(key, issue);
  }
  return {
    dailyTotal: costOf(today),
    dayStart,
    timeZone,
    topAgents: spenders(today, lookup, deps.title, TOP_ROWS),
    topIssues: [...issues]
      .map(([issueId, issue]) => ({ issueId, ...issue }))
      .sort((a, b) => b.cost - a.cost || a.issueId.localeCompare(b.issueId))
      .slice(0, TOP_ROWS),
  };
}

/** Everything behind one bucket's row in `topIssues`. */
export async function buildBucketSpend(bucket: NoIssueBucket, deps: TodaySpendDeps = defaultTodaySpendDeps()): Promise<BucketSpend> {
  const { today, dayStart, timeZone } = await readToday(deps);
  const lookup = deps.lookup();
  const rows = today.filter((row) => issueKeyOf(row, lookup).key === bucket);
  return { bucket, cost: costOf(rows), dayStart, timeZone, rows: spenders(rows, lookup, deps.title) };
}
