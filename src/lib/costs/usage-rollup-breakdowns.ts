/**
 * Usage page folds, part 2 (PAN-6056 WI-13): the breakdown tables (model,
 * project, issue, day/hour), recent sessions, the Overdeck stats strip and
 * the per-model detail behind the model dialog.
 *
 * Pure functions over priced usage rows (`usage-rollup-totals.ts`). Anything
 * that needs live state is passed in by the route: which project an issue
 * prefix or a conversation session belongs to, and the conversation lookup
 * the no-issue buckets classify with (`attribution.ts`).
 */
import { isPlanAccountKey } from './account-key.js';
import { classifySessionBucket, NO_ISSUE_BUCKETS, type ConversationSessionLookup, type NoIssueBucket } from './attribution.js';
import {
  isHourlyPeriod,
  periodStart,
  processedTokens,
  series,
  sessionKey,
  DAY_MS,
  HOUR_MS,
  type PricedRow,
  type SeriesBucket,
  type UsagePeriod,
} from './usage-rollup-totals.js';
import { isRallyId } from '../issue-id-pattern.js';

const REAL_ISSUE_ID = /^[A-Z][A-Z0-9]*-\d+$/i;
const ACTIVE_GAP_MS = 30 * 60 * 1000;

export const NO_ISSUE_LABELS: Record<NoIssueBucket, string> = {
  [NO_ISSUE_BUCKETS.conversations]: 'Conversations',
  [NO_ISSUE_BUCKETS.flywheel]: 'Flywheel orchestration',
  [NO_ISSUE_BUCKETS.unattributed]: 'Unattributed',
};

export const UNATTRIBUTED_PROJECT = 'Unattributed';

export function isRealIssueId(issueId: string): boolean {
  return isRallyId(issueId) || REAL_ISSUE_ID.test(issueId);
}

export function issuePrefix(issueId: string): string | null {
  if (isRallyId(issueId)) return issueId.replace(/\d+$/, '').toUpperCase();
  return isRealIssueId(issueId) ? issueId.slice(0, issueId.lastIndexOf('-')).toUpperCase() : null;
}

/** Which project a row belongs to; the route builds it from projects.yaml and the conversation list. */
export interface ProjectResolver {
  /** Upper-case issue prefix ⇒ project key. */
  prefixToProject: ReadonlyMap<string, string>;
  /** Conversation session name (a conversation row's agentId) ⇒ project key. */
  sessionToProject: ReadonlyMap<string, string>;
  /** PAN-7807: the prefixes that several projects have, which `prefixToProject` leaves out, and the home of a ticket of one. */
  shared?: {
    /** Upper-case issue prefix ⇒ the keys of its projects. */
    projects: ReadonlyMap<string, readonly string[]>;
    homeOf: (issueId: string) => string | null;
  };
}

/** The project of a row: its issue prefix's project, else its conversation's project, else the raw prefix. A ticket without a home has none. */
export function projectOf(row: Pick<PricedRow, 'issueId' | 'agentId'>, resolver: ProjectResolver): string {
  const prefix = issuePrefix(row.issueId);
  if (prefix) {
    if (resolver.shared?.projects.has(prefix)) return resolver.shared.homeOf(row.issueId) ?? UNATTRIBUTED_PROJECT;
    const project = resolver.prefixToProject.get(prefix);
    if (project) return project;
  }
  const bySession = resolver.sessionToProject.get(row.agentId);
  if (bySession) return bySession;
  return prefix ? prefix.toLowerCase() : UNATTRIBUTED_PROJECT;
}

interface Sums {
  cost: number;
  tokens: number;
  planCost: number;
}

const emptySums = (): Sums => ({ cost: 0, tokens: 0, planCost: 0 });

function add(sums: Sums, row: PricedRow): void {
  sums.cost += row.effectiveCost;
  sums.tokens += processedTokens(row);
  if (isPlanAccountKey(row.accountKey)) sums.planCost += row.effectiveCost;
}

const planShareOf = (sums: Sums) => (sums.cost > 0 ? sums.planCost / sums.cost : 0);
const shareOf = (value: number, total: number) => (total > 0 ? value / total : 0);

export interface ModelBreakdownRow {
  rank: number;
  model: string;
  /** Calls to this model as the advisor inside another model's request; a row of their own (PAN-7459). */
  advisor: boolean;
  provider: string;
  cost: number;
  tokens: number;
  share: number;
  /** Tokens of events with no known price. */
  unpricedTokens: number;
  unpriced: boolean;
  inferred: boolean;
  planShare: number;
}

export function byModel(rows: readonly PricedRow[]): ModelBreakdownRow[] {
  const groups = new Map<string, Sums & { model: string; advisor: boolean; provider: string; unpricedTokens: number; inferred: boolean }>();
  let total = 0;
  for (const row of rows) {
    const key = `${row.model}\u0000${row.advisor}`;
    let group = groups.get(key);
    if (!group) {
      group = { ...emptySums(), model: row.model, advisor: row.advisor, provider: row.provider, unpricedTokens: 0, inferred: false };
      groups.set(key, group);
    }
    add(group, row);
    if (row.source === 'unpriced') group.unpricedTokens += processedTokens(row);
    if (row.source === 'inferred') group.inferred = true;
    total += row.effectiveCost;
  }
  return [...groups.values()]
    .sort((a, b) => b.cost - a.cost || b.tokens - a.tokens)
    .map((group, index) => ({
      rank: index + 1,
      model: group.model,
      advisor: group.advisor,
      provider: group.provider,
      cost: group.cost,
      tokens: group.tokens,
      share: shareOf(group.cost, total),
      unpricedTokens: group.unpricedTokens,
      unpriced: group.unpricedTokens > 0,
      inferred: group.inferred,
      planShare: planShareOf(group),
    }));
}

export interface ProjectBreakdownRow {
  project: string;
  cost: number;
  tokens: number;
  share: number;
  /** Cost since the week start: Project home's "Spend this week" for this project. */
  weekCost: number;
  planShare: number;
  /** Upper-case issue prefixes that resolve to this project, so a link can focus it by prefix. */
  prefixes: string[];
}

/** `weekRows` are the rows since the summary week start, whatever the period. */
export function byProject(rows: readonly PricedRow[], weekRows: readonly PricedRow[], resolver: ProjectResolver): ProjectBreakdownRow[] {
  const groups = new Map<string, Sums & { weekCost: number }>();
  const group = (project: string) => {
    let found = groups.get(project);
    if (!found) {
      found = { ...emptySums(), weekCost: 0 };
      groups.set(project, found);
    }
    return found;
  };
  let total = 0;
  for (const row of rows) {
    add(group(projectOf(row, resolver)), row);
    total += row.effectiveCost;
  }
  for (const row of weekRows) group(projectOf(row, resolver)).weekCost += row.effectiveCost;
  const prefixesOf = (project: string) => {
    const prefixes = [
      ...[...resolver.prefixToProject].filter(([, key]) => key === project),
      ...[...resolver.shared?.projects ?? []].filter(([, keys]) => keys.includes(project)),
    ].map(([prefix]) => prefix);
    return prefixes.length > 0 ? prefixes.sort() : project === UNATTRIBUTED_PROJECT ? [] : [project.toUpperCase()];
  };
  return [...groups.entries()]
    .filter(([, sums]) => sums.cost > 0 || sums.tokens > 0)
    .sort(([, a], [, b]) => b.cost - a.cost || b.tokens - a.tokens)
    .map(([project, sums]) => ({
      project,
      cost: sums.cost,
      tokens: sums.tokens,
      share: shareOf(sums.cost, total),
      weekCost: sums.weekCost,
      planShare: planShareOf(sums),
      prefixes: prefixesOf(project),
    }));
}

export interface IssueBreakdownRow {
  /** A real issue id, or a no-issue bucket (CONVERSATIONS, FLYWHEEL, UNATTRIBUTED). */
  key: string;
  label: string;
  kind: 'issue' | 'bucket';
  project: string | null;
  cost: number;
  tokens: number;
  share: number;
  planShare: number;
}

const BUCKET_NAMES = new Set<string>(Object.values(NO_ISSUE_BUCKETS));

export function issueKeyOf(row: Pick<PricedRow, 'issueId' | 'sessionId' | 'agentId'>, lookup: ConversationSessionLookup): { key: string; kind: 'issue' | 'bucket' } {
  if (isRealIssueId(row.issueId)) return { key: row.issueId.toUpperCase(), kind: 'issue' };
  const upper = row.issueId.toUpperCase();
  if (BUCKET_NAMES.has(upper)) return { key: upper, kind: 'bucket' };
  return { key: classifySessionBucket({ sessionId: row.sessionId || null, agentId: row.agentId }, lookup), kind: 'bucket' };
}

export function byIssue(rows: readonly PricedRow[], resolver: ProjectResolver, lookup: ConversationSessionLookup): IssueBreakdownRow[] {
  const groups = new Map<string, Sums & { kind: 'issue' | 'bucket'; project: string | null }>();
  let total = 0;
  for (const row of rows) {
    const { key, kind } = issueKeyOf(row, lookup);
    let group = groups.get(key);
    if (!group) {
      group = { ...emptySums(), kind, project: kind === 'issue' ? projectOf(row, resolver) : null };
      groups.set(key, group);
    }
    add(group, row);
    total += row.effectiveCost;
  }
  return [...groups.entries()]
    .sort(([, a], [, b]) => b.cost - a.cost || b.tokens - a.tokens)
    .map(([key, group]) => ({
      key,
      label: group.kind === 'issue' ? key : NO_ISSUE_LABELS[key as NoIssueBucket] ?? key,
      kind: group.kind,
      project: group.project,
      cost: group.cost,
      tokens: group.tokens,
      share: shareOf(group.cost, total),
      planShare: planShareOf(group),
    }));
}

/** Day (or hour for today and 24h) rows, one column per provider plus total, newest first. */
export function byBucket(rows: readonly PricedRow[], period: UsagePeriod, now: number): SeriesBucket[] {
  return series(rows, period, now).reverse();
}

export interface SessionRow {
  sessionId: string;
  lastTs: number;
  issueId: string;
  agentId: string;
  project: string;
  topModel: string;
  events: number;
  input: number;
  output: number;
  cacheRead: number;
  cost: number;
  planShare: number;
}

/** The `limit` most recently active sessions. */
export function sessions(rows: readonly PricedRow[], resolver: ProjectResolver, limit = 20): SessionRow[] {
  const groups = new Map<string, { rows: PricedRow[]; lastTs: number }>();
  for (const row of rows) {
    const key = sessionKey(row);
    const group = groups.get(key) ?? { rows: [], lastTs: -1 };
    group.rows.push(row);
    group.lastTs = Math.max(group.lastTs, row.lastTs);
    groups.set(key, group);
  }
  return [...groups.entries()]
    .sort(([, a], [, b]) => b.lastTs - a.lastTs)
    .slice(0, limit)
    .map(([key, group]) => {
      const sums = emptySums();
      const modelSums = new Map<string, { cost: number; tokens: number }>();
      let events = 0;
      let input = 0;
      let output = 0;
      let cacheRead = 0;
      for (const row of group.rows) {
        add(sums, row);
        const modelSum = modelSums.get(row.model) ?? { cost: 0, tokens: 0 };
        modelSum.cost += row.effectiveCost;
        modelSum.tokens += processedTokens(row);
        modelSums.set(row.model, modelSum);
        events += row.count;
        input += row.input;
        output += row.output;
        cacheRead += row.cacheRead;
      }
      const latest = group.rows.reduce((a, b) => (b.lastTs > a.lastTs ? b : a));
      const issueRow = group.rows.find((row) => isRealIssueId(row.issueId)) ?? latest;
      return {
        sessionId: key,
        lastTs: group.lastTs,
        issueId: issueRow.issueId,
        agentId: latest.agentId,
        project: projectOf(issueRow, resolver),
        topModel: [...modelSums.entries()].sort(([, a], [, b]) => b.cost - a.cost || b.tokens - a.tokens)[0]![0],
        events,
        input,
        output,
        cacheRead,
        cost: sums.cost,
        planShare: planShareOf(sums),
      };
    });
}

export interface OverdeckStats {
  agentsRun: number;
  conversations: number;
  issuesWithSpend: number;
  /** Per session, the time between consecutive events no more than 30 minutes apart, summed. */
  activeMs: number;
  trackingSince: number | null;
}

export function stats(rows: readonly PricedRow[], trackingSince: number | null): OverdeckStats {
  const agents = new Set<string>();
  const conversations = new Set<string>();
  const issues = new Set<string>();
  const bySession = new Map<string, Array<{ first: number; last: number }>>();
  for (const row of rows) {
    if (row.agentId.startsWith('agent-')) agents.add(row.agentId);
    if (row.agentId.startsWith('conv-')) conversations.add(row.agentId);
    if (isRealIssueId(row.issueId) && row.effectiveCost > 0) issues.add(row.issueId.toUpperCase());
    if (row.hour === -1) continue;
    const spans = bySession.get(sessionKey(row)) ?? [];
    spans.push({ first: row.firstTs, last: row.lastTs });
    bySession.set(sessionKey(row), spans);
  }
  let activeMs = 0;
  for (const spans of bySession.values()) {
    spans.sort((a, b) => a.first - b.first);
    let previousLast: number | null = null;
    for (const span of spans) {
      activeMs += span.last - span.first;
      if (previousLast !== null) {
        const gap = span.first - previousLast;
        if (gap > 0 && gap <= ACTIVE_GAP_MS) activeMs += gap;
      }
      previousLast = previousLast === null ? span.last : Math.max(previousLast, span.last);
    }
  }
  return { agentsRun: agents.size, conversations: conversations.size, issuesWithSpend: issues.size, activeMs, trackingSince };
}

export interface ModelDetail {
  model: string;
  provider: string;
  cost: number;
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; processed: number };
  /** cacheRead ÷ (input + cacheRead + cacheWrite). */
  cacheHit: number;
  /** Cost per 1M priced tokens; null when no token is priced. */
  costPerMillion: number | null;
  unpricedTokens: number;
  /** One point per day (per hour for today and 24h) of the period. */
  daily: Array<{ start: number; cost: number; tokens: number }>;
}

export function models(rows: readonly PricedRow[], period: UsagePeriod, now: number): Record<string, ModelDetail> {
  const step = isHourlyPeriod(period) ? HOUR_MS : DAY_MS;
  const first = Math.floor(periodStart(period, now) / step) * step;
  const bucketCount = Math.floor((Math.floor(now / step) * step - first) / step) + 1;
  const out: Record<string, ModelDetail> = {};
  for (const row of rows) {
    let detail = out[row.model];
    if (!detail) {
      detail = {
        model: row.model,
        provider: row.provider,
        cost: 0,
        tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, processed: 0 },
        cacheHit: 0,
        costPerMillion: null,
        unpricedTokens: 0,
        daily: Array.from({ length: bucketCount }, (_, i) => ({ start: first + i * step, cost: 0, tokens: 0 })),
      };
      out[row.model] = detail;
    }
    const processed = processedTokens(row);
    detail.cost += row.effectiveCost;
    detail.tokens.input += row.input;
    detail.tokens.output += row.output;
    detail.tokens.cacheRead += row.cacheRead;
    detail.tokens.cacheWrite += row.cacheWrite;
    detail.tokens.processed += processed;
    if (row.source === 'unpriced') detail.unpricedTokens += processed;
    if (row.hour !== -1) {
      const point = detail.daily[Math.floor((Math.floor(row.hour / step) * step - first) / step)];
      if (point) {
        point.cost += row.effectiveCost;
        point.tokens += processed;
      }
    }
  }
  for (const detail of Object.values(out)) {
    const cacheBase = detail.tokens.input + detail.tokens.cacheRead + detail.tokens.cacheWrite;
    detail.cacheHit = cacheBase > 0 ? detail.tokens.cacheRead / cacheBase : 0;
    const priced = detail.tokens.processed - detail.unpricedTokens;
    detail.costPerMillion = priced > 0 ? (detail.cost / priced) * 1e6 : null;
  }
  return out;
}
