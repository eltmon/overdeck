import { existsSync, readFileSync, readdirSync, statSync, type Stats } from 'node:fs';
import { join } from 'node:path';

import { Context, Effect, Layer, Schema } from 'effect';
import { and, asc, desc, eq, gte, like, sql } from 'drizzle-orm';
import { integer, real, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { CostBasis, isEffortLevel, EffortLevelSchema } from '@overdeck/contracts';

import { CostArchive, CostArchiveLive, Db, DbLive, EventBus, EventBusLive, type OverdeckDrizzleDatabase } from './infra.js';
import { createCostWritePacer, toCostEventRow, writeCostEventsPaced, type CostWritePacer } from './cost-batch.js';
import { IssueId, type IssueId as IssueIdType } from './issues.js';
import {
  getAllBudgets,
  checkBudget as checkBudgetImpl,
  createBudget as createBudgetImpl,
  deleteBudget as deleteBudgetImpl,
} from '../cost.js';
import { councilIdOfWorker } from '../agents/worker/ids.js';
import type { CostBudget } from '../cost.js';
import { parseOhmypiSessionCostResultSync } from '../cost-parsers/ohmypi-parser.js';
import { getOverdeckHome } from '../paths.js';
import { readLaunchEfforts } from '../session-history.js';
import { deriveTieredAgentCostRole } from '../agents/tier-metrics.js';
import { lookupFileReconcileState, recordFileReconcileState, resolveIncrementalOffset, type SkipVerdict } from '../costs/skip-cache.js';
import { collectCodexCostEvents } from '../costs/codex-collector.js';
import { collectPrimeAgentCostEvents } from '../costs/prime-agent-collector.js';
import { collectGrokCostEvents } from '../costs/grok-collector.js';
import { collectAntigravityCostEvents } from '../costs/antigravity-collector.js';
export { collectCodexCostEvents, type SkipVerdictEntry } from '../costs/codex-collector.js';

// ── Filesystem helpers ────────────────────────────────────────────────────────

function walkJsonl(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const result: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) result.push(...walkJsonl(full));
    else if (entry.name.endsWith('.jsonl')) result.push(full);
  }
  return result;
}

function readAgentRoleSync(agentDir: string): string {
  try {
    const raw = JSON.parse(readFileSync(join(agentDir, 'state.json'), 'utf8')) as { role?: unknown };
    return typeof raw.role === 'string' && raw.role.trim() ? raw.role : 'work';
  } catch {
    return 'work';
  }
}

// ── Local Drizzle table definition ───────────────────────────────────────────
// Mirrors the locked schema (docs/overdeck-remodel/overdeck-schema.ts:173-195).
// No FK or index definitions here — those live in the compiled schema only.

const costEventsTable = sqliteTable('cost_events', {
  id:          integer('id').primaryKey({ autoIncrement: true }),
  ts:          integer('ts', { mode: 'timestamp_ms' }).notNull(),
  issueId:     text('issue_id'),
  agentId:     text('agent_id'),
  sessionId:   text('session_id'),
  sessionType: text('session_type'),
  provider:    text('provider'),
  model:       text('model'),
  input:       integer('input'),
  output:      integer('output'),
  cacheRead:   integer('cache_read'),
  cacheWrite:  integer('cache_write'),
  cost:        real('cost'),
  requestId:   text('request_id'),
  sourceFile:  text('source_file'),
  effort:      text('effort'),
  accountKey:  text('account_key'),
  cacheWrite1h:  integer('cache_write_1h'),
  contextTokens: integer('context_tokens'),
  costBasis:     text('cost_basis'),
});

// ── Entities ─────────────────────────────────────────────────────────────────

export const Tokens = Schema.Struct({
  input:      Schema.Number,
  output:     Schema.Number,
  cacheRead:  Schema.Number,
  cacheWrite: Schema.Number,
});
export type Tokens = typeof Tokens.Type;

export const CostEvent = Schema.Struct({
  ts:          Schema.Date,
  issueId:     Schema.NullOr(IssueId),
  agentId:     Schema.NullOr(Schema.String),
  sessionId:   Schema.NullOr(Schema.String),
  sessionType: Schema.NullOr(Schema.String),
  provider:    Schema.NullOr(Schema.String),
  model:       Schema.NullOr(Schema.String),
  input:       Schema.Number,
  output:      Schema.Number,
  cacheRead:   Schema.Number,
  cacheWrite:  Schema.Number,
  cost:        Schema.Number,
  requestId:   Schema.NullOr(Schema.String),
  sourceFile:  Schema.NullOr(Schema.String),
  effort:      Schema.optional(Schema.NullOr(EffortLevelSchema)),
  accountKey:  Schema.optional(Schema.NullOr(Schema.String)),
  cacheWrite1h:    Schema.optional(Schema.NullOr(Schema.Number)),
  contextTokens:   Schema.optional(Schema.NullOr(Schema.Number)),
  // PAN-8204: custom gateway calls only. With 'unknown', `cost` is 0 and means nothing.
  costBasis:       Schema.optional(Schema.NullOr(CostBasis)),
  // Archive line only: cost_events has no column for these two (PAN-7459).
  correction:      Schema.optional(Schema.Literals(['cache-ttl', 'late-usage'])),
  cacheWriteKnown: Schema.optional(Schema.Number),
  warnings:    Schema.optional(Schema.Array(Schema.Struct({
    type:     Schema.String,
    provider: Schema.NullOr(Schema.String),
    model:    Schema.String,
    reason:   Schema.String,
  }))),
});
export type CostEvent = typeof CostEvent.Type;

export interface SkippedCostSession {
  file: string;
  reason: string;
}

export interface CostReconcileWarning {
  file: string;
  reason: string;
  provider: string | null;
  model: string;
}

export const Rollup = Schema.Struct({
  key:    Schema.String,
  role:   Schema.optional(Schema.String),
  cost:   Schema.Number,
  tokens: Tokens,
});
export type Rollup = typeof Rollup.Type;

export const Window = Schema.Literals(['day', 'week', 'month']);
export type Window = typeof Window.Type;

const WindowSummary = Schema.Struct({
  project:     Schema.NullOr(Schema.String),
  window:      Window,
  totalCost:   Schema.Number,
  totalTokens: Schema.Number,
  entryCount:  Schema.Number,
  byModel:     Schema.Record(Schema.String, Schema.Number),
});
export type WindowSummary = typeof WindowSummary.Type;

export const IssueCost = Schema.Struct({
  issueId:   IssueId,
  totalCost: Schema.Number,
  tokens:    Tokens,
  byModel:   Schema.Record(Schema.String, Rollup),
  byStage:   Schema.Record(Schema.String, Schema.Record(Schema.String, Tokens)),
});
export type IssueCost = typeof IssueCost.Type;

const BudgetSpec = Schema.Struct({
  name:           Schema.String,
  type:           Schema.Literals(['daily', 'monthly', 'project', 'issue', 'feature']),
  limit:          Schema.Number,
  currency:       Schema.String,
  alertThreshold: Schema.Number,
});
export type BudgetSpec = typeof BudgetSpec.Type;

export const Budget = Schema.Struct({
  ...BudgetSpec.fields,
  id:      Schema.String,
  spent:   Schema.Number,
  enabled: Schema.Boolean,
});
export type Budget = typeof Budget.Type;

const BudgetStatus = Schema.Struct({
  budget:      Budget,
  percentUsed: Schema.Number,
  remaining:   Schema.Number,
  alert:       Schema.Boolean,
  exceeded:    Schema.Boolean,
});
export type BudgetStatus = typeof BudgetStatus.Type;

export interface CostReconcileSummary {
  imported: number;
  cacheSkipped: number;
  skipped: SkippedCostSession[];
  sessionsScanned: number;
  eventsImported: number;
  duplicatesSkipped: number;
  errors: string[];
  earliestEventTs: string | null;
  latestEventTs: string | null;
  warnings: CostReconcileWarning[];
}

export type CostReconcileExtraRoot =
  | { kind: 'codex-global'; root: string }
  | { kind: 'ohmypi-global'; root: string }
  | { kind: 'ohmypi-legacy-agents'; root: string };

// ── Errors ────────────────────────────────────────────────────────────────────

class CostIngestError extends Schema.TaggedError<CostIngestError>()(
  'CostIngestError',
  { reason: Schema.String },
) {
  // Callers such as the reconciler report err.message; without this it is empty.
  override get message(): string {
    return this.reason;
  }
}

class BudgetNotFound extends Schema.TaggedError<BudgetNotFound>()(
  'BudgetNotFound',
  { id: Schema.String },
) {}

// ── Helpers ───────────────────────────────────────────────────────────────────

function mapBudget(b: CostBudget): Budget {
  return {
    id:             b.id,
    name:           b.name,
    type:           b.type,
    limit:          b.limit,
    currency:       b.currency,
    alertThreshold: b.alertThreshold,
    spent:          b.spent,
    enabled:        b.enabled,
  };
}

type TokenRow = {
  input:      number | null;
  output:     number | null;
  cacheRead:  number | null;
  cacheWrite: number | null;
};

function toTokens(r: TokenRow): Tokens {
  return {
    input:      r.input      ?? 0,
    output:     r.output     ?? 0,
    cacheRead:  r.cacheRead  ?? 0,
    cacheWrite: r.cacheWrite ?? 0,
  };
}

function toRollup(key: string, r: TokenRow & { cost: number | null }, role?: string): Rollup {
  return { key, ...(role ? { role } : {}), cost: r.cost ?? 0, tokens: toTokens(r) };
}

function issueIdFromAgentName(agentName: string): IssueIdType | null {
  const match = agentName.match(/(?:^|-)((?:pan|min|aud|krux|cli)-\d+)(?:-|$)/i);
  return (match?.[1]?.toUpperCase() ?? councilIdOfWorker(agentName)) as IssueIdType | null;
}

function inferIssueFromPath(path: string | undefined): IssueIdType | null {
  if (!path) return null;
  const match = path.match(/(?:feature[-/])?(pan|min|aud|krux|cli)[-/](\d+)/i);
  return match ? `${match[1]!.toUpperCase()}-${match[2]}` as IssueIdType : null;
}

function inferIssueFromPiEncodedRootName(name: string): IssueIdType | null {
  return inferIssueFromPath(name.replace(/--+/g, '/'));
}

function inferPiProvider(model: string, provider: string | null): string | null {
  if (provider) return provider;
  const lower = model.toLowerCase();
  if (lower.includes('kimi') || lower.startsWith('minimax')) return 'custom';
  if (lower.includes('claude')) return 'anthropic';
  if (lower.includes('gpt')) return 'openai';
  if (lower.includes('gemini')) return 'google';
  return null;
}

// ── CostResolver — the read door ──────────────────────────────────────────────

/** The query of `CostResolver.recent`, exported so a test can ask SQLite for its plan. */
export function recentCostEventsQuery(q: OverdeckDrizzleDatabase, limit: number, since?: Date) {
  const order = since
    ? [asc(costEventsTable.ts), asc(costEventsTable.id)]
    : [desc(costEventsTable.ts), desc(costEventsTable.id)];
  return q
    .select()
    .from(costEventsTable)
    .where(and(
      since ? gte(costEventsTable.ts, since) : undefined,
      sql`COALESCE(${costEventsTable.sessionType}, '') <> 'memory-extraction'`,
    ))
    .orderBy(...order)
    .limit(limit);
}

export class CostResolver extends Context.Service<
  CostResolver,
  {
    // Windowed totals + per-model breakdown, optional project scope
    readonly summary: (window: Window, project?: string) => Effect.Effect<WindowSummary>;
    // All-issue rollup: GROUP BY issue_id
    readonly byIssue: () => Effect.Effect<ReadonlyArray<Rollup>>;
    // One issue's detail: total + per-model + per-stage
    readonly issueDetail: (id: IssueId) => Effect.Effect<IssueCost>;
    // Per-day trend over N days, optional issue filter
    readonly byDay: (days: number, issue?: IssueId) => Effect.Effect<ReadonlyArray<Rollup>>;
    // Per-model rollup, optional issue filter
    readonly byModel: (issue?: IssueId) => Effect.Effect<ReadonlyArray<Rollup>>;
    // Per-agent rollup, optional issue filter
    readonly byAgent: (issue?: IssueId) => Effect.Effect<ReadonlyArray<Rollup>>;
    // Per source_file, last N hours (background-AI costs)
    readonly byBackgroundSource: (hours: number) => Effect.Effect<ReadonlyArray<Rollup>>;
    // GROUP BY issue-id prefix (no project column — extracts from issue_id)
    readonly byProject: () => Effect.Effect<ReadonlyArray<Rollup>>;
    // A page of events without memory-extraction rows. With `since`: the events
    // at or after it, oldest first, so a caller that passes back the largest `ts`
    // it got misses none. Without `since`: the newest events, newest first.
    readonly recent: (limit: number, since?: Date) => Effect.Effect<ReadonlyArray<CostEvent>>;
    // Budget reads (budgets.json — separate from cost_events)
    readonly listBudgets: () => Effect.Effect<ReadonlyArray<Budget>>;
    readonly checkBudget: (id: string) => Effect.Effect<BudgetStatus, BudgetNotFound>;
  }
>()('overdeck/CostResolver') {}

export const CostResolverLive = Layer.effect(
  CostResolver,
  Effect.gen(function* () {
    const { q } = yield* Db;

    const groupBySelect = {
      cost:      sql<number>`SUM(${costEventsTable.cost})`,
      input:     sql<number>`SUM(${costEventsTable.input})`,
      output:    sql<number>`SUM(${costEventsTable.output})`,
      cacheRead: sql<number>`SUM(${costEventsTable.cacheRead})`,
      cacheWrite: sql<number>`SUM(${costEventsTable.cacheWrite})`,
    } as const;

    const summary = (window: Window, project?: string) =>
      Effect.promise(async () => {
        const days = { day: 1, week: 7, month: 30 }[window];
        const cutoff = new Date(Date.now() - days * 86400_000);
        const where = project
          ? and(gte(costEventsTable.ts, cutoff), like(costEventsTable.issueId, `${project}-%`))
          : gte(costEventsTable.ts, cutoff);

        const [agg] = await q
          .select({
            totalCost:   sql<number>`COALESCE(SUM(${costEventsTable.cost}), 0)`,
            totalTokens: sql<number>`COALESCE(SUM(COALESCE(${costEventsTable.input},0) + COALESCE(${costEventsTable.output},0) + COALESCE(${costEventsTable.cacheRead},0) + COALESCE(${costEventsTable.cacheWrite},0)), 0)`,
            entryCount:  sql<number>`COUNT(*)`,
          })
          .from(costEventsTable)
          .where(where);

        const modelRows = await q
          .select({ model: costEventsTable.model, cost: sql<number>`COALESCE(SUM(${costEventsTable.cost}), 0)` })
          .from(costEventsTable)
          .where(where)
          .groupBy(costEventsTable.model);

        const byModel: Record<string, number> = {};
        for (const r of modelRows) byModel[r.model ?? 'unknown'] = r.cost ?? 0;

        return {
          project:     project ?? null,
          window,
          totalCost:   agg?.totalCost   ?? 0,
          totalTokens: agg?.totalTokens ?? 0,
          entryCount:  agg?.entryCount  ?? 0,
          byModel,
        };
      });

    const byIssue = () =>
      Effect.promise(async () => {
        const rows = await q
          .select({ key: costEventsTable.issueId, ...groupBySelect })
          .from(costEventsTable)
          .groupBy(costEventsTable.issueId);
        return rows.map((r) => toRollup(r.key ?? 'unattributed', r));
      });

    const issueDetail = (id: IssueId) =>
      Effect.promise(async () => {
        const modelRows = await q
          .select({ model: costEventsTable.model, ...groupBySelect })
          .from(costEventsTable)
          .where(eq(costEventsTable.issueId, id))
          .groupBy(costEventsTable.model);

        const byModel: Record<string, Rollup> = {};
        let totalCost = 0;
        let totalInput = 0, totalOutput = 0, totalCacheRead = 0, totalCacheWrite = 0;
        for (const r of modelRows) {
          const key = r.model ?? 'unknown';
          const t = toTokens(r);
          byModel[key] = { key, cost: r.cost ?? 0, tokens: t };
          totalCost       += r.cost ?? 0;
          totalInput      += t.input;
          totalOutput     += t.output;
          totalCacheRead  += t.cacheRead;
          totalCacheWrite += t.cacheWrite;
        }
        const tokens: Tokens = { input: totalInput, output: totalOutput, cacheRead: totalCacheRead, cacheWrite: totalCacheWrite };

        const stageRows = await q
          .select({
            stage: costEventsTable.sessionType,
            model: costEventsTable.model,
            input:      sql<number>`SUM(${costEventsTable.input})`,
            output:     sql<number>`SUM(${costEventsTable.output})`,
            cacheRead:  sql<number>`SUM(${costEventsTable.cacheRead})`,
            cacheWrite: sql<number>`SUM(${costEventsTable.cacheWrite})`,
          })
          .from(costEventsTable)
          .where(eq(costEventsTable.issueId, id))
          .groupBy(costEventsTable.sessionType, costEventsTable.model);

        const byStage: Record<string, Record<string, Tokens>> = {};
        for (const r of stageRows) {
          const stage = r.stage ?? 'unknown';
          const model = r.model ?? 'unknown';
          if (!byStage[stage]) byStage[stage] = {};
          byStage[stage][model] = toTokens(r);
        }

        return { issueId: id, totalCost, tokens, byModel, byStage };
      });

    const byDay = (days: number, issue?: IssueId) =>
      Effect.promise(async () => {
        const cutoff = new Date(Date.now() - days * 86400_000);
        const dayExpr = sql<string>`DATE(${costEventsTable.ts}, 'unixepoch')`;
        const where = issue
          ? and(gte(costEventsTable.ts, cutoff), eq(costEventsTable.issueId, issue))
          : gte(costEventsTable.ts, cutoff);
        const rows = await q
          .select({ key: dayExpr, ...groupBySelect })
          .from(costEventsTable)
          .where(where)
          .groupBy(dayExpr)
          .orderBy(sql`DATE(${costEventsTable.ts}, 'unixepoch') DESC`);
        return rows.map((r) => toRollup(r.key ?? '', r));
      });

    const byModel = (issue?: IssueId) =>
      Effect.promise(async () => {
        const rows = await q
          .select({ key: costEventsTable.model, ...groupBySelect })
          .from(costEventsTable)
          .where(issue ? eq(costEventsTable.issueId, issue) : undefined)
          .groupBy(costEventsTable.model);
        return rows.map((r) => toRollup(r.key ?? 'unknown', r));
      });

    const byAgent = (issue?: IssueId) =>
      Effect.promise(async () => {
        const rows = await q
          .select({ key: costEventsTable.agentId, ...groupBySelect })
          .from(costEventsTable)
          .where(issue ? eq(costEventsTable.issueId, issue) : undefined)
          .groupBy(costEventsTable.agentId);
        return rows.map((r) => {
          const key = r.key ?? 'unattributed';
          return toRollup(key, r, deriveTieredAgentCostRole(key, issue));
        });
      });

    const byBackgroundSource = (hours: number) =>
      Effect.promise(async () => {
        const cutoff = new Date(Date.now() - hours * 3600_000);
        const rows = await q
          .select({ key: costEventsTable.sourceFile, ...groupBySelect })
          .from(costEventsTable)
          .where(and(gte(costEventsTable.ts, cutoff), sql`${costEventsTable.sourceFile} IS NOT NULL`))
          // PAN-6201: `+` keeps the ts-range plan; without it SQLite walks cost_source_file_idx.
          .groupBy(sql`+${costEventsTable.sourceFile}`);
        return rows.map((r) => toRollup(r.key ?? 'unknown', r));
      });

    const byProject = () =>
      Effect.promise(async () => {
        const projExpr = sql<string>`UPPER(SUBSTR(${costEventsTable.issueId}, 1, INSTR(${costEventsTable.issueId}, '-') - 1))`;
        const rows = await q
          .select({ key: projExpr, ...groupBySelect })
          .from(costEventsTable)
          .where(sql`${costEventsTable.issueId} IS NOT NULL`)
          .groupBy(projExpr);
        return rows.map((r) => toRollup(r.key ?? 'unknown', r));
      });

    const recent = (limit: number, since?: Date) =>
      Effect.promise(async () => {
        const rows = await recentCostEventsQuery(q, limit, since);
        return rows.map((r) => ({
          ts:          r.ts,
          issueId:     r.issueId ?? null,
          agentId:     r.agentId ?? null,
          sessionId:   r.sessionId ?? null,
          sessionType: r.sessionType ?? null,
          provider:    r.provider ?? null,
          model:       r.model ?? null,
          input:       r.input       ?? 0,
          output:      r.output      ?? 0,
          cacheRead:   r.cacheRead   ?? 0,
          cacheWrite:  r.cacheWrite  ?? 0,
          cost:        r.cost        ?? 0,
          requestId:   r.requestId   ?? null,
          sourceFile:  r.sourceFile  ?? null,
          effort:      isEffortLevel(r.effort) ? r.effort : null,
          accountKey:  r.accountKey ?? null,
          cacheWrite1h:  r.cacheWrite1h ?? null,
          contextTokens: r.contextTokens ?? null,
          costBasis:     r.costBasis ?? null,
        })) as ReadonlyArray<CostEvent>;
      });

    const listBudgets = () =>
      Effect.sync(() => getAllBudgets().map(mapBudget));

    const checkBudget = (id: string) =>
      Effect.gen(function* () {
        const result = yield* Effect.sync(() => checkBudgetImpl(id));
        if (!result.budget) return yield* Effect.fail(new BudgetNotFound({ id }));
        return {
          budget:      mapBudget(result.budget),
          percentUsed: result.percentUsed,
          remaining:   result.remaining,
          alert:       result.alert,
          exceeded:    result.exceeded,
        };
      });

    return CostResolver.of({
      summary, byIssue, issueDetail, byDay, byModel, byAgent,
      byBackgroundSource, byProject, recent, listBudgets, checkBudget,
    });
  }),
);

// ── CostWriter — the write door ───────────────────────────────────────────────

export interface CostBatchResult {
  inserted: number;
  duplicates: number;
  earliestEventTs: string | null;
  latestEventTs: string | null;
}

/** The record() dedup key: request id, else source file, else none. */
function costEventDedupKey(event: CostEvent): string | null {
  if (event.requestId != null) return `request:${event.requestId}`;
  if (event.sourceFile != null) return `source:${event.sourceFile}`;
  return null;
}

function summarizeCostBatch(events: ReadonlyArray<CostEvent>, inserted: ReadonlyArray<boolean>): CostBatchResult {
  let count = 0;
  let earliest: number | null = null;
  let latest: number | null = null;
  inserted.forEach((isNew, i) => {
    if (!isNew) return;
    count += 1;
    const ts = events[i]!.ts.getTime();
    if (earliest === null || ts < earliest) earliest = ts;
    if (latest === null || ts > latest) latest = ts;
  });
  return {
    inserted: count,
    duplicates: inserted.length - count,
    earliestEventTs: earliest === null ? null : new Date(earliest).toISOString(),
    latestEventTs: latest === null ? null : new Date(latest).toISOString(),
  };
}

export class CostWriter extends Context.Service<
  CostWriter,
  {
    // The ONLY ingest primitive — owns archive fan-out and dedup
    readonly record: (event: CostEvent, opts?: { dryRun?: boolean }) => Effect.Effect<boolean, CostIngestError>;
    // Batched, paced ingest (PAN-6109): archive once per 1,000-event chunk, then
    // BEGIN IMMEDIATE transactions through cost-batch.ts. Emits no bus events.
    readonly recordAll: (
      events: ReadonlyArray<CostEvent>,
      opts?: { dryRun?: boolean; pacer?: CostWritePacer },
    ) => Effect.Effect<CostBatchResult, CostIngestError>;
    // Catch-up sweep (PAN-1935: pi/codex sweep lands here)
    readonly reconcile: (opts?: {
      source?: 'claude' | 'ohmypi' | 'codex' | 'acp' | 'prime-agent' | 'grok' | 'antigravity' | 'wal';
      dryRun?: boolean;
      extraRoots?: string[];
      extraRootSpecs?: CostReconcileExtraRoot[];
      pacer?: CostWritePacer;
      /** Only these agents' files; global roots are skipped (PAN-6442 tick scoping). */
      agentIds?: readonly string[];
    }) => Effect.Effect<CostReconcileSummary, CostIngestError>;
    // Full rebuild from archive; recomputes cost from tokens
    readonly rebuild: () => Effect.Effect<{ events: number }, CostIngestError>;
    // Budget writes (budgets.json — separate from cost_events)
    readonly createBudget: (spec: BudgetSpec) => Effect.Effect<Budget, CostIngestError>;
    readonly deleteBudget: (id: string) => Effect.Effect<void, BudgetNotFound>;
  }
>()('overdeck/CostWriter') {}

export const CostWriterLive = Layer.effect(
  CostWriter,
  Effect.gen(function* () {
    const { q, raw } = yield* Db;
    const archive = yield* CostArchive;
    const bus = yield* EventBus;

    // Dedup: prefer the precise requestId when present; fall back to sourceFile
    // only for events with no requestId (codex / background-AI dumps that carry
    // a file path but no request id). Using OR(requestId, sourceFile) is wrong —
    // it collapses every event that shares a sourceFile (e.g. all events
    // reconciled from one pi transcript) down to a single row, silently dropping
    // the rest (PAN-1935).
    const checkDuplicate = (e: CostEvent) =>
      Effect.gen(function* () {
        if (e.requestId == null && e.sourceFile == null) return false;
        const condition =
          e.requestId != null
            ? eq(costEventsTable.requestId, e.requestId)
            : eq(costEventsTable.sourceFile, e.sourceFile as string);
        const existing = yield* Effect.promise(() =>
          q
            .select({ id: costEventsTable.id })
            .from(costEventsTable)
            .where(condition)
            .limit(1),
        );
        return (existing as unknown[]).length > 0;
      });

    const record = (event: CostEvent, opts?: { dryRun?: boolean }) =>
      Effect.gen(function* () {
        if (opts?.dryRun) {
          if (yield* checkDuplicate(event)) return false;
          return true;
        }

        // 1. DURABLE ARCHIVE FIRST — events.jsonl. Archive deduplicates by
        //    requestId/sourceFile so DB-only retries can repair the JSONL log.
        yield* archive.append(event);

        if (yield* checkDuplicate(event)) return false;

        // 2. Cache insert — UNIQUE(request_id) makes it idempotent on re-import.
        yield* Effect.promise(() =>
          q
            .insert(costEventsTable)
            .values(toCostEventRow(event))
            .onConflictDoNothing(),
        );

        // 3. Announce on the canonical contract type — God View live counters feed from this.
        if (event.agentId && event.issueId) {
          yield* bus.emit({
            type: 'cost.event_recorded',
            payload: { agentId: event.agentId, issueId: event.issueId, cost: event.cost,
              inputTokens: event.input, outputTokens: event.output },
          });
        }
        return true;
      });

    const recordAll = (events: ReadonlyArray<CostEvent>, opts?: { dryRun?: boolean; pacer?: CostWritePacer }) =>
      Effect.gen(function* () {
        const inserted: boolean[] = [];
        if (opts?.dryRun) {
          // Read-only. A shared pacer's seenKeys counts each key once per run,
          // across transcript files (PAN-6109 D8).
          const seenKeys = opts.pacer?.seenKeys;
          for (const event of events) {
            const key = costEventDedupKey(event);
            if (key && seenKeys?.has(key)) { inserted.push(false); continue; }
            if (yield* checkDuplicate(event)) { inserted.push(false); continue; }
            if (key) seenKeys?.add(key);
            inserted.push(true);
          }
          opts.pacer?.noteAdded(events, inserted);
          return summarizeCostBatch(events, inserted);
        }

        if (events.length === 0) return summarizeCostBatch(events, inserted);
        const pacer = opts?.pacer ?? createCostWritePacer();
        const chunkSize = pacer.pacing.maxRowsPerTx;
        for (let offset = 0; offset < events.length; offset += chunkSize) {
          const chunk = events.slice(offset, offset + chunkSize);
          // Archive first, as record() does, so a rerun repairs either store.
          yield* archive.appendMany(chunk);
          const written = yield* Effect.tryPromise({
            try: () => writeCostEventsPaced(raw, chunk, pacer),
            catch: (error) => new CostIngestError({ reason: String(error) }),
          });
          inserted.push(...written.inserted);
        }
        pacer.noteAdded(events, inserted);
        return summarizeCostBatch(events, inserted);
      });

    // Catch-up sweep for pi/codex session files.
    // Walks OVERDECK_HOME/agents/<id>/sessions/**/*.jsonl (pi) or
    // OVERDECK_HOME/agents/<id>/codex-home/sessions/**/*.jsonl (codex),
    // parses each with the existing parsers, and feeds into recordAll() (which
    // deduplicates and writes in paced batches, PAN-6109).
    const reconcile = (opts?: {
      source?: 'claude' | 'ohmypi' | 'codex' | 'acp' | 'prime-agent' | 'grok' | 'antigravity' | 'wal';
      dryRun?: boolean;
      extraRoots?: string[];
      extraRootSpecs?: CostReconcileExtraRoot[];
      pacer?: CostWritePacer;
      /** Only these agents' files; global roots are skipped (PAN-6442 tick scoping). */
      agentIds?: readonly string[];
    }) =>
      Effect.gen(function* () {
        const source = opts?.source ?? 'claude';
        const pacer = opts?.pacer ?? createCostWritePacer();
        const empty: CostReconcileSummary = {
          imported: 0,
          cacheSkipped: 0,
          skipped: [],
          sessionsScanned: 0,
          eventsImported: 0,
          duplicatesSkipped: 0,
          errors: [],
          earliestEventTs: null,
          latestEventTs: null,
          warnings: [],
        };
        if (source !== 'ohmypi' && source !== 'codex' && source !== 'prime-agent' && source !== 'grok' && source !== 'antigravity') return empty;
        if (source === 'prime-agent' || source === 'grok' || source === 'antigravity') {
          // PAN-3668 D16: Prime session JSONL under agents/*/prime-sessions/.
          // PAN-5078 D9 / PAN-5587 D12: Grok and Antigravity turn usage on agents/*/acp-session.jsonl turn_completed entries.
          const collected = yield* Effect.promise<Awaited<ReturnType<typeof collectGrokCostEvents | typeof collectAntigravityCostEvents | typeof collectPrimeAgentCostEvents>>>(
            () => {
              const scope = { agentIds: opts?.agentIds };
              return source === 'grok' ? collectGrokCostEvents(undefined, scope)
                : source === 'antigravity' ? collectAntigravityCostEvents(undefined, scope)
                : collectPrimeAgentCostEvents(undefined, scope);
            });
          const r = yield* recordAll(collected.events, { dryRun: opts?.dryRun, pacer });
          // Persist cursors only after the events are recorded (PAN-6442 NFR-1).
          if (!opts?.dryRun) for (const verdict of collected.verdicts) recordFileReconcileState(verdict);
          return { imported: r.inserted, cacheSkipped: collected.cacheSkipped, skipped: collected.skipped, sessionsScanned: collected.scanned,
            eventsImported: r.inserted, duplicatesSkipped: r.duplicates, errors: collected.errors,
            earliestEventTs: r.earliestEventTs, latestEventTs: r.latestEventTs, warnings: [] };
        }
        if (source === 'codex') {
          const collected = yield* Effect.promise(() => collectCodexCostEvents(opts));
          for (const skipped of collected.skipped) {
            console.warn(`[cost-reconcile] skipped ${skipped.file}: ${skipped.reason}`);
          }
          const r = yield* recordAll(collected.events, { dryRun: opts?.dryRun, pacer });
          if (!opts?.dryRun) {
            for (const verdict of collected.verdicts) {
              recordFileReconcileState(verdict);
            }
          }
          return { imported: r.inserted, cacheSkipped: collected.stats.cacheSkipped, skipped: collected.skipped,
            sessionsScanned: collected.stats.scanned, eventsImported: r.inserted, duplicatesSkipped: r.duplicates,
            errors: collected.errors, earliestEventTs: r.earliestEventTs, latestEventTs: r.latestEventTs, warnings: [] };
        }
        const agentsDir = join(getOverdeckHome(), 'agents');
        // PAN-6442: agentIds names the agent dirs to walk; global roots belong to unscoped sweeps.
        const agentNames = opts?.agentIds ? [...opts.agentIds] : yield* Effect.sync(() => {
          if (!existsSync(agentsDir)) return [] as string[];
          return readdirSync(agentsDir, { withFileTypes: true })
            .filter(e => e.isDirectory())
            .map(e => e.name);
        });
        let imported = 0;
        let cacheSkipped = 0;
        const skipped: SkippedCostSession[] = [];
        let duplicatesSkipped = 0;
        let sessionsScanned = 0;
        let earliestEventTs: string | null = null;
        let latestEventTs: string | null = null;
        const errors: string[] = [];
        const warnings: CostReconcileWarning[] = [];
        const markSkipped = (file: string, reason: string) => {
          skipped.push({ file, reason });
          console.warn(`[cost-reconcile] skipped ${file}: ${reason}`);
        };
        const markWarning = (warning: CostReconcileWarning) => {
          warnings.push(warning);
          console.warn(
            `[cost-reconcile] warning ${warning.file}: ${warning.reason} provider=${warning.provider ?? 'unknown'} model=${warning.model}`,
          );
        };
        const recordVerdict = (file: string, st: Stats | null, verdict: SkipVerdict) => {
          if (st && !opts?.dryRun) {
            recordFileReconcileState({ path: file, mtimeMs: st.mtimeMs, size: st.size, verdict, inode: st.ino, byteOffset: st.size });
          }
        };
        const noteImportedRange = (earliest: string | null, latest: string | null) => {
          if (earliest != null && (earliestEventTs == null || earliest < earliestEventTs)) earliestEventTs = earliest;
          if (latest != null && (latestEventTs == null || latest > latestEventTs)) latestEventTs = latest;
        };

        type ScanRoot = {
          root: string;
          agentName: string;
          issueId: IssueIdType | null;
          sessionType: 'ohmypi' | 'codex';
          inferIssueFromCwd?: boolean;
        };

        const roots: ScanRoot[] = agentNames.map((agentName) => ({
          root: join(agentsDir, agentName, 'sessions'),
          agentName,
          issueId: issueIdFromAgentName(agentName),
          sessionType: 'ohmypi',
        }));

        for (const extra of opts?.agentIds ? [] : opts?.extraRootSpecs ?? []) {
          if (source === 'ohmypi' && extra.kind === 'ohmypi-global') {
            const encodedRoots = yield* Effect.sync(() => {
              if (!existsSync(extra.root)) return [] as ScanRoot[];
              return readdirSync(extra.root, { withFileTypes: true })
                .filter(e => e.isDirectory())
                .map(e => ({
                  root: join(extra.root, e.name),
                  agentName: 'pi-global',
                  issueId: inferIssueFromPiEncodedRootName(e.name) ?? 'UNKNOWN' as IssueIdType,
                  sessionType: 'ohmypi' as const,
                }));
            });
            roots.push(...encodedRoots);
          }

          if (source === 'ohmypi' && extra.kind === 'ohmypi-legacy-agents') {
            const legacyRoots = yield* Effect.sync(() => {
              if (!existsSync(extra.root)) return [] as ScanRoot[];
              return readdirSync(extra.root, { withFileTypes: true })
                .filter(e => e.isDirectory())
                .map(e => ({
                  root: join(extra.root, e.name, 'sessions'),
                  agentName: e.name,
                  issueId: issueIdFromAgentName(e.name),
                  sessionType: 'ohmypi' as const,
                }));
            });
            roots.push(...legacyRoots);
          }
        }

        for (const root of roots) {
          const sessionFiles = yield* Effect.sync(() => walkJsonl(root.root));
          const effortFor = root.agentName === 'pi-global' ? () => undefined : readLaunchEfforts(root.agentName);

          for (const sessionFile of sessionFiles) {
            sessionsScanned++;
            if (source === 'ohmypi') {
              const st = yield* Effect.sync(() => {
                try { return statSync(sessionFile); } catch { return null; }
              });
              if (st && resolveIncrementalOffset(lookupFileReconcileState(sessionFile), st).unchanged) {
                cacheSkipped++;
                continue;
              }
              const parsed = yield* Effect.sync(() => {
                try {
                  return parseOhmypiSessionCostResultSync(sessionFile);
                } catch (cause) {
                  const reason = cause instanceof Error ? cause.message : String(cause);
                  errors.push(`${sessionFile}: ${reason}`);
                  return { ok: false as const, reason };
                }
              });
              if (!parsed.ok) {
                // No verdict: an unreadable file is retried on the next sweep.
                markSkipped(sessionFile, parsed.reason ?? 'unreadable');
                continue;
              }

              const events = parsed.usageEvents ?? [];
              if (events.length === 0) {
                markSkipped(sessionFile, 'no-usage');
                recordVerdict(sessionFile, st, 'no-usage');
                continue;
              }
              const unpricedWarnings = parsed.unpricedModels ?? [];
              if (unpricedWarnings.length) markSkipped(sessionFile, 'unpriced-model');

              const sessionEvents: CostEvent[] = [];
              for (const usage of events) {
                const derivedWarnings = unpricedWarnings
                  .filter(warning => warning.model === usage.model && warning.provider === usage.provider)
                  .map(warning => ({ type: 'unpriced-model' as const, ...warning }));
                const eventWarnings = usage.warnings?.length ? usage.warnings : derivedWarnings;
                for (const warning of eventWarnings) {
                  markWarning({ file: sessionFile, reason: warning.reason, provider: warning.provider, model: warning.model });
                }
                sessionEvents.push({
                  ts:          new Date(usage.timestamp),
                  issueId:     root.issueId,
                  agentId:     root.agentName,
                  sessionId:   usage.sessionId,
                  sessionType: root.sessionType,
                  provider:    inferPiProvider(usage.model, usage.provider),
                  model:       usage.model,
                  input:       usage.input,
                  output:      usage.output,
                  cacheRead:   usage.cacheRead,
                  cacheWrite:  usage.cacheWrite,
                  cost:        usage.cost,
                  requestId:   usage.requestId,
                  sourceFile:  sessionFile,
                  warnings:    eventWarnings.length > 0 ? eventWarnings : undefined,
                  effort:      effortFor(usage.sessionId) ?? null,
                  accountKey:  'unknown',
                  costBasis:   usage.costBasis ?? null,
                });
              }
              const r = yield* recordAll(sessionEvents, { dryRun: opts?.dryRun, pacer });
              imported += r.inserted;
              duplicatesSkipped += r.duplicates;
              noteImportedRange(r.earliestEventTs, r.latestEventTs);
              recordVerdict(sessionFile, st, unpricedWarnings.length ? 'unpriced-model' : 'imported');
              continue;
            }

          }
        }
        return {
          imported, cacheSkipped, skipped, sessionsScanned,
          eventsImported: imported,
          duplicatesSkipped,
          errors,
          earliestEventTs,
          latestEventTs,
          warnings,
        };
      });

    // Stub — full rebuild (recomputes cost from tokens) deferred to
    // workspace-3zhmy.
    const rebuild = () =>
      Effect.gen(function* () {
        return { events: 0 };
      });

    const createBudget = (spec: BudgetSpec) =>
      Effect.gen(function* () {
        const created = yield* Effect.sync(() =>
          createBudgetImpl({ ...spec, enabled: true }),
        );
        return mapBudget(created);
      });

    const deleteBudget = (id: string) =>
      Effect.gen(function* () {
        const deleted = yield* Effect.sync(() => deleteBudgetImpl(id));
        if (!deleted) return yield* Effect.fail(new BudgetNotFound({ id }));
      });

    return CostWriter.of({ record, recordAll, reconcile, rebuild, createBudget, deleteBudget });
  }),
);

export const CostDoorLive = CostWriterLive.pipe(
  Layer.provide(Layer.mergeAll(DbLive, EventBusLive.pipe(Layer.provide(DbLive)), CostArchiveLive)),
);
