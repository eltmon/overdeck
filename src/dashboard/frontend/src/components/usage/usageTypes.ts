/**
 * The `GET /api/usage/spend` and `GET /api/usage/window-issues` answers
 * (PAN-6056), as the dashboard reads them. Mirrors
 * `src/dashboard/server/services/usage-spend.ts` and `services/usage-fleet.ts`.
 */
export type UsageMetric = 'limits' | 'cost' | 'tokens';
export type UsagePeriod = 'today' | '24h' | '7d' | '30d' | '90d';
export type UsageBreakdown = 'model' | 'project' | 'issue' | 'bucket';

export interface UsageTokenTotals { input: number; output: number; cacheRead: number; cacheWrite: number; processed: number }

export interface UsageTotals {
  cost: number;
  tokens: UsageTokenTotals;
  events: number;
  sessions: number;
  unpricedShare: number;
  cacheSavings: number;
  planShare: number;
  /** Cache-write tokens without a recorded duration; above 0 the cost is a lower bound (PAN-7459). */
  unknownCacheWrite: number;
}

export interface UsageBucket {
  start: number;
  byProvider: Record<string, { cost: number; tokens: number }>;
  total: { cost: number; tokens: number; unknownCacheWrite: number };
}

export interface UsageSharePart { key: 'input' | 'cacheRead' | 'cacheWrite' | 'output' | 'other'; label: string; value: number }

export interface UsageHeatmapDay { date: string; cost: number; tokens: number; costLevel: number; tokenLevel: number }

export interface UsageModelRow {
  rank: number; model: string; advisor: boolean; provider: string; cost: number; tokens: number; share: number;
  unpricedTokens: number; unpriced: boolean; inferred: boolean; planShare: number;
}

export interface UsageProjectRow { project: string; cost: number; tokens: number; share: number; weekCost: number; planShare: number; prefixes: string[] }

export interface UsageIssueRow {
  key: string; label: string; kind: 'issue' | 'bucket'; project: string | null;
  cost: number; tokens: number; share: number; planShare: number;
}

export interface UsageSessionRow {
  sessionId: string; lastTs: number; issueId: string; agentId: string; project: string; topModel: string;
  events: number; input: number; output: number; cacheRead: number; cost: number; planShare: number;
}

export interface UsageStats { agentsRun: number; conversations: number; issuesWithSpend: number; activeMs: number; trackingSince: number | null }

export interface UsageModelDetail {
  model: string; provider: string; cost: number; tokens: UsageTokenTotals;
  cacheHit: number; costPerMillion: number | null; unpricedTokens: number;
  daily: Array<{ start: number; cost: number; tokens: number }>;
}

export interface UsageCoverage { environmentId: string; label: string; status: 'ok' | 'offline' | 'unsupported' | 'error' }

export interface UsageSpendAnswer {
  period: UsagePeriod;
  start: string;
  generatedAt: string;
  providers: string[];
  totals: UsageTotals;
  series: UsageBucket[];
  shares: { tokens: UsageSharePart[]; cost: UsageSharePart[] };
  heatmap: { days: UsageHeatmapDay[]; bestCostDate: string | null; bestTokensDate: string | null };
  cache: { hit: number; zeroCacheReadTurns: number };
  breakdowns: { model: UsageModelRow[]; project: UsageProjectRow[]; issue: UsageIssueRow[]; bucket: UsageBucket[] };
  sessions: UsageSessionRow[];
  stats: UsageStats;
  models: Record<string, UsageModelDetail>;
  coverage?: UsageCoverage[];
}

export interface WindowIssue { issueId: string; kind: 'issue' | 'bucket'; cost: number; tokens: number }
