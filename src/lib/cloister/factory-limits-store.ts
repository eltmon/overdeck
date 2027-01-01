/**
 * The hard-budget ledger in `overdeck.db` (PAN-6517).
 *
 * Five tables, created lazily on first use (D-16): `budget_scopes` (a run's or
 * a book's anchor and the limits stored at it), `budget_attempts` (one row per
 * work-agent launch that was admitted), `budget_launches` (one row per worker
 * or specialist launch, PAN-7866; written by `budget-launches.ts`),
 * `budget_holds` (a scope that refused a launch, until an operator resumes it)
 * and `budget_grants` (operator adjustments). Rows are never deleted. A hold is
 * resolved once; until then a later refusal that needs at least as much
 * replaces the detail of a `reservation-short` hold.
 *
 * `reserveRun` is the D-7 algorithm, in one `BEGIN IMMEDIATE` transaction so
 * two processes (the dashboard and a detached `pan start`) serialize:
 * 1. an open hold on any of the launch's scope keys pauses it, except a
 *    `reservation-short` hold, which refused only one delegated launch;
 * 3. open attempts are settled: the run's own earlier attempt always (a new
 *    launch supersedes it), another run's only when its agent is neither
 *    running nor starting and it is older than `LAUNCH_GRACE_MS`;
 * 4–6. each scope is evaluated (`evaluateScope`), plus the pricing check;
 * 7. any reason inserts one hold per failing scope (deduplicated on scope,
 *    issue and reason) and returns `paused`; otherwise the attempt is inserted.
 * A refused launch writes no attempt and charges no estimate. `preflightRun`
 * runs the same path but writes nothing except holds.
 *
 * Settled spend is always the sum of `cost_events` inside the scope's window;
 * `settled_usd` on an attempt is for reporting and is never added to it.
 * In-flight spend is, per open attempt and per open delegated launch, its
 * estimate less the cost its own agent recorded since it was reserved, never
 * below zero, so a worker's cost never frees the work agent's reservation.
 *
 * Every function here is synchronous; the routes wrap them (D-18).
 */
import { randomBytes } from 'node:crypto';

import { getAgentState } from '../agents/agent-state-read.js';
import { type AIProvider, getPricing, type ModelPricing } from '../cost.js';
import type { SqliteDatabase } from '../database/driver.js';
import { getOverdeckDatabase } from '../overdeck/infra.js';
import { getProviderForModel } from '../providers.js';
import {
  type Admission,
  type AttemptInput,
  effectiveLimits,
  evaluateScope,
  type Grant,
  type GrantMetric,
  hasLimits,
  type HoldDetail,
  type HoldReason,
  inFlightFor,
  type LimitScopeKind,
  type PausedHold,
  type Refusal,
  type ScopeInput,
  type ScopeLimits,
} from './factory-limits.js';
import { isRallyId } from '../issue-id-pattern.js';

/** An open attempt younger than this is never settled for another run: its agent may not have written state yet. */
export const LAUNCH_GRACE_MS = 5 * 60_000;

/** Which `cost_events` rows count toward a scope's settled spend. */
export type SpendSelector =
  | { kind: 'issue'; issueId: string }
  /** One agent's cost: what its own reservation has used (PAN-7866 D-3). */
  | { kind: 'agent'; agentId: string }
  /** `counts` narrows a prefix that several projects share to the tickets of one (PAN-7807). */
  | { kind: 'prefix'; prefix: string; counts?: (issueId: string) => boolean }
  | { kind: 'issues'; issueIds: readonly string[] };

/** A scope of one launch, with what the store needs beyond the pure contract. */
export interface LaunchScope extends ScopeInput {
  spend: SpendSelector;
  /** The project scope's period start; run and book scopes use their stored anchor. */
  periodStart?: number;
}

export interface StoreDeps {
  /** The agent's lifecycle status, or undefined without state. */
  readAgentStatus?: (agentId: string) => string | undefined;
  /** True when the model has a price, so its spend is counted. */
  isPriced?: (model: string) => boolean;
  db?: SqliteDatabase;
}

export interface HoldRow {
  id: string;
  issueId: string;
  projectKey: string;
  scopeKey: string;
  kind: LimitScopeKind;
  reason: HoldReason;
  detail: HoldDetail;
  createdAt: number;
  resolvedAt: number | null;
  resolvedBy: string | null;
}

export interface GrantRecord extends Grant {
  id: string;
  scopeKey: string;
  grantedBy: string;
  reason: string;
  createdAt: number;
}

export type ResolveHoldResult =
  | { status: 'not-found' }
  | { status: 'already-resolved' }
  | { status: 'resolved'; resolved: string[]; grants: GrantRecord[] };

const CREATE_TABLES = [
  'CREATE TABLE IF NOT EXISTS `budget_scopes` (`scope_key` text PRIMARY KEY NOT NULL, `kind` text NOT NULL, `opened_at` integer NOT NULL, `limits_json` text NOT NULL)',
  'CREATE TABLE IF NOT EXISTS `budget_attempts` (`id` text PRIMARY KEY NOT NULL, `run_key` text NOT NULL, `attempt_no` integer NOT NULL, `issue_id` text NOT NULL, `plan_uid` text, `project_key` text NOT NULL, `book_key` text, `agent_id` text NOT NULL, `status` text NOT NULL, `estimate_usd` real NOT NULL, `reserved_at` integer NOT NULL, `settled_at` integer, `settled_usd` real)',
  'CREATE UNIQUE INDEX IF NOT EXISTS `budget_attempts_run_no` ON `budget_attempts` (`run_key`, `attempt_no`)',
  'CREATE INDEX IF NOT EXISTS `budget_attempts_open` ON `budget_attempts` (`status`, `project_key`)',
  'CREATE TABLE IF NOT EXISTS `budget_launches` (`id` text PRIMARY KEY NOT NULL, `group_id` text NOT NULL, `run_key` text NOT NULL, `issue_id` text NOT NULL, `project_key` text NOT NULL, `book_key` text, `agent_id` text NOT NULL, `role` text NOT NULL, `workspace` text NOT NULL, `status` text NOT NULL, `estimate_usd` real NOT NULL, `reserved_at` integer NOT NULL, `launched_at` integer, `settled_at` integer, `settled_usd` real, `settle_reason` text, `checkpoint_for` integer, `checkpoint_at` integer, `checkpoint_tries` integer NOT NULL DEFAULT 0, `checkpoint_error` text)',
  "CREATE UNIQUE INDEX IF NOT EXISTS `budget_launches_open` ON `budget_launches` (`agent_id`) WHERE `status` = 'open'",
  'CREATE TABLE IF NOT EXISTS `budget_holds` (`id` text PRIMARY KEY NOT NULL, `issue_id` text NOT NULL, `project_key` text NOT NULL, `scope_key` text NOT NULL, `reason` text NOT NULL, `detail_json` text NOT NULL, `created_at` integer NOT NULL, `resolved_at` integer, `resolved_by` text)',
  'CREATE UNIQUE INDEX IF NOT EXISTS `budget_holds_open` ON `budget_holds` (`scope_key`, `issue_id`, `reason`) WHERE `resolved_at` IS NULL',
  'CREATE TABLE IF NOT EXISTS `budget_grants` (`id` text PRIMARY KEY NOT NULL, `scope_key` text NOT NULL, `metric` text NOT NULL, `amount` real NOT NULL, `granted_by` text NOT NULL, `reason` text NOT NULL, `created_at` integer NOT NULL)',
].join(';\n');

const tableReady = new WeakSet<SqliteDatabase>();

/**
 * The database at call time (a test's `OVERDECK_HOME` switch is honoured), with
 * the tables created. A failed creation throws and leaves the handle unmarked.
 */
export function budgetDatabase(db: SqliteDatabase = getOverdeckDatabase()): SqliteDatabase {
  if (!tableReady.has(db)) {
    db.exec(CREATE_TABLES);
    tableReady.add(db);
  }
  return db;
}

/** Run `fn` under one write transaction that takes the write lock up front. */
export function inWriteTransaction<T>(db: SqliteDatabase, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function newId(prefix: string): string {
  return `${prefix}${randomBytes(6).toString('hex')}`;
}

/** What the model costs; null when nobody knows. */
export function pricingOfModel(model: string): ModelPricing | null {
  try {
    // The price table keys anthropic, openai and google; every other provider's models sit under 'custom'.
    const name = getProviderForModel(model).name;
    const pricingProvider: AIProvider = name === 'anthropic' || name === 'openai' || name === 'google' ? name : 'custom';
    // A harness-namespaced id (`kimi-code/k3`, `grok/grok-4.7`) is priced under its bare model id.
    const ids = model.includes('/') ? [model, model.slice(model.indexOf('/') + 1)] : [model];
    return ids.map((id) => getPricing(pricingProvider, id)).find((pricing) => pricing !== null) ?? null;
  } catch {
    return null; // an unknown model id has no provider, so no price
  }
}

export const isModelPriced = (model: string): boolean => pricingOfModel(model) !== null;

export function defaultAgentStatus(agentId: string): string | undefined {
  return getAgentState(agentId)?.status;
}

// ── Spend ────────────────────────────────────────────────────────────────────

export function costSince(db: SqliteDatabase, selector: SpendSelector, since: number): number {
  if (selector.kind === 'agent') {
    const row = db.prepare('SELECT COALESCE(SUM(cost), 0) AS total FROM cost_events WHERE agent_id = ? AND ts >= ?')
      .get(selector.agentId, since) as { total: number } | undefined;
    return row?.total ?? 0;
  }
  if (selector.kind === 'issue') {
    const row = db.prepare('SELECT COALESCE(SUM(cost), 0) AS total FROM cost_events WHERE UPPER(issue_id) = UPPER(?) AND ts >= ?')
      .get(selector.issueId, since) as { total: number } | undefined;
    return row?.total ?? 0;
  }
  if (selector.kind === 'prefix') {
    const prefix = selector.prefix.toUpperCase();
    // A Rally id is the type and digits only (`US100`), so `US-%` never finds it (PAN-6605).
    const rally = isRallyId(`${prefix}1`);
    const rows = db.prepare(`SELECT UPPER(issue_id) AS issue, SUM(cost) AS total FROM cost_events
      WHERE (UPPER(issue_id) LIKE ?${rally ? ' OR (UPPER(issue_id) GLOB ? AND UPPER(issue_id) NOT GLOB ?)' : ''}) AND ts >= ? GROUP BY UPPER(issue_id)`)
      .all(`${prefix}-%`, ...(rally ? [`${prefix}[0-9]*`, `${prefix}*[^0-9]*`] : []), since) as Array<{ issue: string; total: number }>;
    return rows.reduce((sum, { issue, total }) => (selector.counts?.(issue) ?? true ? sum + total : sum), 0);
  }
  if (selector.issueIds.length === 0) return 0;
  const placeholders = selector.issueIds.map(() => '?').join(', ');
  const row = db.prepare(`SELECT COALESCE(SUM(cost), 0) AS total FROM cost_events WHERE UPPER(issue_id) IN (${placeholders}) AND ts >= ?`)
    .get(...selector.issueIds.map((issue) => issue.toUpperCase()), since) as { total: number } | undefined;
  return row?.total ?? 0;
}

// ── Rows ─────────────────────────────────────────────────────────────────────

/** What an open attempt and an open delegated launch have in common. */
interface ReservationRow {
  id: string;
  run_key: string;
  agent_id: string;
  estimate_usd: number;
  reserved_at: number;
  /** When its agent was last started; an attempt is reserved at the start. */
  started_at: number;
}

interface HoldDbRow {
  id: string;
  issue_id: string;
  project_key: string;
  scope_key: string;
  reason: string;
  detail_json: string;
  created_at: number;
  resolved_at: number | null;
  resolved_by: string | null;
}

function scopeKindOf(scopeKey: string): LimitScopeKind {
  if (scopeKey.startsWith('run:')) return 'run';
  if (scopeKey.startsWith('book:')) return 'book';
  return 'project';
}

function parseDetail(raw: string): HoldDetail {
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null ? parsed as HoldDetail : {};
  } catch {
    return {};
  }
}

function toHold(row: HoldDbRow): HoldRow {
  return {
    id: row.id,
    issueId: row.issue_id,
    projectKey: row.project_key,
    scopeKey: row.scope_key,
    kind: scopeKindOf(row.scope_key),
    reason: row.reason as HoldReason,
    detail: parseDetail(row.detail_json),
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
    resolvedBy: row.resolved_by,
  };
}

function readStoredLimits(db: SqliteDatabase, scopeKey: string): { openedAt: number; limits: ScopeLimits } | undefined {
  const row = db.prepare('SELECT opened_at, limits_json FROM budget_scopes WHERE scope_key = ?').get(scopeKey) as
    { opened_at: number; limits_json: string } | undefined;
  if (!row) return undefined;
  let limits: ScopeLimits = {};
  try {
    limits = JSON.parse(row.limits_json) as ScopeLimits;
  } catch {
    limits = {};
  }
  return { openedAt: row.opened_at, limits };
}

function readGrants(db: SqliteDatabase, scopeKey: string): Grant[] {
  return (db.prepare('SELECT metric, amount FROM budget_grants WHERE scope_key = ?').all(scopeKey) as Array<{ metric: string; amount: number }>)
    .map((row) => ({ metric: row.metric as GrantMetric, amount: row.amount }));
}

/** When a run's or a book's `max_minutes`, with every granted minute, has passed; undefined without that limit or before its first launch. */
export function scopeDeadline(db: SqliteDatabase, scopeKey: string): number | undefined {
  const stored = readStoredLimits(db, scopeKey);
  const minutes = stored && effectiveLimits(stored.limits, {}, readGrants(db, scopeKey)).max_minutes;
  return stored && minutes !== undefined ? stored.openedAt + minutes * 60_000 : undefined;
}

/** Open attempts or delegated launches of one scope: the run's, the project's or the book's. */
function openRows(db: SqliteDatabase, table: 'budget_attempts' | 'budget_launches', scope: LaunchScope): ReservationRow[] {
  const column = scope.kind === 'run' ? 'run_key' : scope.kind === 'book' ? 'book_key' : 'project_key';
  const value = scope.kind === 'project' ? projectKeyOf(scope.key) : scope.key;
  return db.prepare(`SELECT id, run_key, agent_id, estimate_usd, reserved_at, ${table === 'budget_launches' ? 'COALESCE(launched_at, reserved_at)' : 'reserved_at'} AS started_at FROM ${table} WHERE status = 'open' AND ${column} = ?`).all(value) as ReservationRow[];
}

/** The part of a reservation its own agent has not spent yet. */
export function heldUsd(db: SqliteDatabase, row: Pick<ReservationRow, 'agent_id' | 'estimate_usd' | 'reserved_at'>): number {
  return inFlightFor(row.estimate_usd, costSince(db, { kind: 'agent', agentId: row.agent_id }, row.reserved_at));
}

/** A reservation past the grace whose agent is neither running nor starting reserves nothing any more. */
function isAbandoned(row: ReservationRow, now: number, readStatus: (agentId: string) => string | undefined): boolean {
  if (now - row.started_at < LAUNCH_GRACE_MS) return false;
  const status = readStatus(row.agent_id);
  return status !== 'running' && status !== 'starting';
}

function projectKeyOf(projectScopeKey: string): string {
  // project:<projectKey>:<YYYY-MM-DD>
  return projectScopeKey.slice('project:'.length, projectScopeKey.lastIndexOf(':'));
}

function retriesUsed(db: SqliteDatabase, scope: LaunchScope): number {
  if (scope.kind === 'project') {
    const row = db.prepare('SELECT COUNT(*) AS n FROM budget_attempts WHERE project_key = ? AND attempt_no >= 2 AND reserved_at >= ?')
      .get(projectKeyOf(scope.key), scope.periodStart ?? 0) as { n: number };
    return row.n;
  }
  const column = scope.kind === 'run' ? 'run_key' : 'book_key';
  const row = db.prepare(`SELECT COUNT(*) AS n FROM budget_attempts WHERE ${column} = ? AND attempt_no >= 2`).get(scope.key) as { n: number };
  return row.n;
}

// ── Admission ────────────────────────────────────────────────────────────────

interface Settlement { id: string; settledUsd: number }

export interface EvaluatedScope {
  scope: LaunchScope;
  effective: ScopeLimits | undefined;
  stored: { openedAt: number; limits: ScopeLimits } | undefined;
}

export interface ScopeFailure { scope: LaunchScope; reason: HoldReason; detail: HoldDetail }

/** The open holds that pause every launch of these scopes. A `reservation-short` hold does not (PAN-7866 D-6). */
export function blockingHolds(db: SqliteDatabase, scopeKeys: readonly string[]): HoldRow[] {
  if (scopeKeys.length === 0) return [];
  const rows = db.prepare(
    `SELECT * FROM budget_holds WHERE resolved_at IS NULL AND reason <> 'reservation-short' AND scope_key IN (${scopeKeys.map(() => '?').join(', ')}) ORDER BY created_at`,
  ).all(...scopeKeys) as HoldDbRow[];
  const holds = new Map<string, HoldRow>();
  for (const hold of rows.map(toHold)) {
    const signature = `${hold.scopeKey}\u0000${hold.reason}`;
    if (!holds.has(signature)) holds.set(signature, hold);
  }
  return [...holds.values()];
}

/** The limits in force for each scope: the stored base, the file now and the grants (D-6). */
export function evaluateLimits(db: SqliteDatabase, scopes: readonly LaunchScope[]): EvaluatedScope[] {
  return scopes.map((scope) => {
    const stored = scope.kind === 'project' ? undefined : readStoredLimits(db, scope.key);
    const effective = scope.limits.ok ? effectiveLimits(stored?.limits, scope.limits.limits, readGrants(db, scope.key)) : undefined;
    return { scope, stored, effective };
  });
}

/** D-8: every scope is readable and none sets a limit. */
export function nothingToEnforce(evaluated: readonly EvaluatedScope[]): boolean {
  return evaluated.every((entry) => entry.scope.limits.ok && entry.effective !== undefined && !hasLimits(entry.effective));
}

interface UsageInput {
  estimate: number;
  isRetry: boolean;
  now: number;
  /** Rows that do not count as in flight: this launch replaces or reuses them. */
  exclude: { has(id: string): boolean };
  delegated?: true;
  readStatus: (agentId: string) => string | undefined;
}

/** D-7 steps 4 and 6 for every scope, from recorded cost and open reservations. */
export function evaluateSpend(db: SqliteDatabase, evaluated: readonly EvaluatedScope[], input: UsageInput): ScopeFailure[] {
  const failures: ScopeFailure[] = [];
  for (const { scope, stored, effective } of evaluated) {
    const anchor = scope.kind === 'project' ? undefined : stored?.openedAt;
    const windowStart = scope.kind === 'project' ? (scope.periodStart ?? input.now) : anchor;
    const settled = windowStart === undefined ? 0 : costSince(db, scope.spend, windowStart);
    const attempts = openRows(db, 'budget_attempts', scope).filter((row) => !input.exclude.has(row.id) && !isAbandoned(row, input.now, input.readStatus));
    const launches = openRows(db, 'budget_launches', scope).filter((row) => !input.exclude.has(row.id)
      // A delegated launch ran the sweep first, which settles only confirmed deaths; an unsure probe still counts there.
      && (input.delegated === true || !isAbandoned(row, input.now, input.readStatus)));
    const inFlight = [...attempts, ...launches].reduce((sum, row) => sum + heldUsd(db, row), 0);
    const limits = effective === undefined ? scope.limits : { ok: true as const, limits: effective };
    const findings = evaluateScope(limits, {
      settled, inFlight, estimate: input.estimate, isRetry: input.isRetry, retriesUsed: retriesUsed(db, scope), anchor, now: input.now, delegated: input.delegated,
    });
    for (const finding of findings) failures.push({ scope, ...finding });
  }
  return failures;
}

/** Step 5: under a dollar limit, a model without a price pauses the run unless an operator allowed one. */
export function pricingFailure(db: SqliteDatabase, evaluated: readonly EvaluatedScope[], unpricedModel: string | undefined): ScopeFailure[] {
  const runScope = evaluated.find((entry) => entry.scope.kind === 'run')?.scope;
  if (!runScope || unpricedModel === undefined || !evaluated.some((entry) => entry.effective?.max_usd !== undefined)) return [];
  if (readGrants(db, runScope.key).some((grant) => grant.metric === 'unpriced')) return [];
  return [{ scope: runScope, reason: 'pricing-unknown', detail: { model: unpricedModel } }];
}

/** Records one hold per failure and returns the refusal. */
export function refuse(db: SqliteDatabase, issue: HoldIssue, failures: readonly ScopeFailure[], now: number): Refusal {
  const holds = failures.map((failure): PausedHold => ({
    holdId: ensureHold(db, failure.scope.key, issue, failure.reason, failure.detail, now),
    kind: failure.scope.kind,
    scopeKey: failure.scope.key,
    reason: failure.reason,
    detail: failure.detail,
  }));
  return { status: 'paused', holds, reasons: [...new Set(holds.map((hold) => hold.reason))] };
}

/** The same refusal for holds that were already open on a scope; each issue gets its own hold. */
export function refuseHeld(db: SqliteDatabase, issue: HoldIssue, held: readonly HoldRow[], now: number): Refusal {
  const holds = held.map((hold): PausedHold => ({
    holdId: ensureHold(db, hold.scopeKey, issue, hold.reason, hold.detail, now),
    kind: hold.kind,
    scopeKey: hold.scopeKey,
    reason: hold.reason,
    detail: hold.detail,
  }));
  return { status: 'paused', holds, reasons: [...new Set(holds.map((hold) => hold.reason))] };
}

/**
 * NFR-3: the stored base only ratchets down. A field first set after the anchor is stored
 * too, so a later file edit can never raise or remove it. The anchor (opened_at) never moves.
 */
export function anchorScopes(db: SqliteDatabase, evaluated: readonly EvaluatedScope[], now: number): void {
  const upsertScope = db.prepare(
    `INSERT INTO budget_scopes (scope_key, kind, opened_at, limits_json) VALUES (?, ?, ?, ?)
     ON CONFLICT(scope_key) DO UPDATE SET limits_json = excluded.limits_json`,
  );
  for (const { scope, stored } of evaluated) {
    if (scope.kind === 'project' || !scope.limits.ok) continue;
    upsertScope.run(scope.key, scope.kind, now, JSON.stringify(effectiveLimits(stored?.limits, scope.limits.limits, [])));
  }
}

type HoldIssue = Pick<AttemptInput, 'issueId' | 'projectKey'>;

/**
 * Two refused launches in one hold: the one that needs the most is what an operator
 * has to cover. A waiting review stays named (`launchRole`), because its recovery
 * asks for it again only once no hold of a review is open.
 */
function mergeShort(held: HoldDetail, refused: HoldDetail): HoldDetail {
  const [more, less] = (refused.estimate ?? 0) >= (held.estimate ?? 0) ? [refused, held] : [held, refused];
  if (less.launchRole !== 'review' || more.launchRole === 'review') return more;
  return more.estimate === less.estimate ? less : { ...more, launchRole: 'review' };
}

/** Inserts the hold unless an open one with the same (scope, issue, reason) exists; returns its id. */
function ensureHold(db: SqliteDatabase, scopeKey: string, attempt: HoldIssue, reason: HoldReason, detail: HoldDetail, now: number): string {
  const id = newId('h');
  const inserted = db.prepare(
    'INSERT OR IGNORE INTO budget_holds (id, issue_id, project_key, scope_key, reason, detail_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(id, attempt.issueId.toUpperCase(), attempt.projectKey, scopeKey, reason, JSON.stringify(detail), now);
  if (inserted.changes > 0) return id;
  const existing = db.prepare('SELECT id, detail_json FROM budget_holds WHERE scope_key = ? AND issue_id = ? AND reason = ? AND resolved_at IS NULL')
    .get(scopeKey, attempt.issueId.toUpperCase(), reason) as { id: string; detail_json: string };
  if (reason === 'reservation-short') {
    db.prepare('UPDATE budget_holds SET detail_json = ? WHERE id = ?').run(JSON.stringify(mergeShort(parseDetail(existing.detail_json), detail)), existing.id);
  }
  return existing.id;
}

function admit(
  mode: 'reserve' | 'preflight',
  scopes: readonly LaunchScope[],
  attempt: AttemptInput,
  estimate: number,
  now: number,
  deps: StoreDeps,
): Admission {
  const db = budgetDatabase(deps.db);
  const readStatus = deps.readAgentStatus ?? defaultAgentStatus;
  // Resolved before the transaction: a lookup failure must not become a ledger error.
  const priced = attempt.model ? (deps.isPriced ?? isModelPriced)(attempt.model) : null;

  return inWriteTransaction(db, (): Admission => {
    // Step 1: an open hold on any scope key pauses the launch.
    const held = blockingHolds(db, scopes.map((scope) => scope.key));
    if (held.length > 0) {
      // A delegated launch's own words and amounts do not describe this one.
      return refuseHeld(db, attempt, held.map(({ detail: { launch: _launch, launchRole: _role, agentIds: _agents, ...detail }, ...hold }) => ({ ...hold, detail })), now);
    }

    const evaluated = evaluateLimits(db, scopes);
    if (nothingToEnforce(evaluated)) return { status: 'allowed' };

    // Step 3: what would be settled, computed in memory.
    const settlements = new Map<string, Settlement>();
    for (const scope of scopes) {
      for (const row of openRows(db, 'budget_attempts', scope)) {
        if (settlements.has(row.id)) continue;
        if (row.run_key !== attempt.runKey && !isAbandoned(row, now, readStatus)) continue;
        settlements.set(row.id, { id: row.id, settledUsd: costSince(db, { kind: 'agent', agentId: row.agent_id }, row.reserved_at) });
      }
    }

    const runAttempts = (db.prepare('SELECT COUNT(*) AS n FROM budget_attempts WHERE run_key = ?').get(attempt.runKey) as { n: number }).n;
    const isRetry = runAttempts > 0;

    // Steps 4–7: pause on any failure, or reserve.
    const failures = [
      ...evaluateSpend(db, evaluated, { estimate, isRetry, now, exclude: settlements, readStatus }),
      ...pricingFailure(db, evaluated, priced === false && attempt.model ? attempt.model : undefined),
    ];
    if (failures.length > 0) return refuse(db, attempt, failures, now);
    if (mode === 'preflight') return { status: 'allowed' };

    const settle = db.prepare("UPDATE budget_attempts SET status = 'settled', settled_at = ?, settled_usd = ? WHERE id = ? AND status = 'open'");
    for (const settlement of settlements.values()) settle.run(now, settlement.settledUsd, settlement.id);

    const highest = (db.prepare('SELECT COALESCE(MAX(attempt_no), 0) AS n FROM budget_attempts WHERE run_key = ?').get(attempt.runKey) as { n: number }).n;
    const attemptNo = highest + 1;
    const attemptId = `${attempt.runKey}#${attemptNo}`;
    const bookScope = scopes.find((scope) => scope.kind === 'book');
    db.prepare(
      `INSERT INTO budget_attempts (id, run_key, attempt_no, issue_id, plan_uid, project_key, book_key, agent_id, status, estimate_usd, reserved_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
    ).run(attemptId, attempt.runKey, attemptNo, attempt.issueId.toUpperCase(), attempt.planUid ?? null, attempt.projectKey, bookScope?.key ?? null, attempt.agentId, estimate, now);
    anchorScopes(db, evaluated, now);
    return { status: 'reserved', attemptId };
  });
}

/** D-7: check every scope and reserve the attempt, or record the holds and pause. */
export function reserveRun(scopes: readonly LaunchScope[], attempt: AttemptInput, estimate: number, now: number, deps: StoreDeps = {}): Admission {
  return admit('reserve', scopes, attempt, estimate, now, deps);
}

/** D-10: the same checks without reserving; may record holds, never an attempt or a settlement. */
export function preflightRun(scopes: readonly LaunchScope[], attempt: AttemptInput, estimate: number, now: number, deps: StoreDeps = {}): Admission {
  return admit('preflight', scopes, attempt, estimate, now, deps);
}

// ── Holds ────────────────────────────────────────────────────────────────────

/** Every unresolved hold, newest first. */
export function listOpenHolds(db: SqliteDatabase = budgetDatabase()): HoldRow[] {
  return (budgetDatabase(db).prepare('SELECT * FROM budget_holds WHERE resolved_at IS NULL ORDER BY created_at DESC, id').all() as HoldDbRow[]).map(toHold);
}

/** Resolves one hold that no operator had to: `system:reserved` or `system:fits`. */
export function clearHold(holdId: string, by: string, now: number, db: SqliteDatabase = budgetDatabase()): boolean {
  return budgetDatabase(db).prepare('UPDATE budget_holds SET resolved_at = ?, resolved_by = ? WHERE id = ? AND resolved_at IS NULL').run(now, by, holdId).changes > 0;
}

export function getHold(holdId: string, db: SqliteDatabase = budgetDatabase()): HoldRow | undefined {
  const row = budgetDatabase(db).prepare('SELECT * FROM budget_holds WHERE id = ?').get(holdId) as HoldDbRow | undefined;
  return row ? toHold(row) : undefined;
}

/**
 * Inserts the grants on the hold's scope and resolves every unresolved hold of
 * that scope key, in one transaction. A resolved hold changes nothing.
 */
export function resolveHold(
  holdId: string,
  grants: readonly Grant[],
  by: string,
  reason: string,
  now: number,
  db: SqliteDatabase = budgetDatabase(),
): ResolveHoldResult {
  const handle = budgetDatabase(db);
  return inWriteTransaction(handle, (): ResolveHoldResult => {
    const row = handle.prepare('SELECT * FROM budget_holds WHERE id = ?').get(holdId) as HoldDbRow | undefined;
    if (!row) return { status: 'not-found' };
    if (row.resolved_at !== null) return { status: 'already-resolved' };
    const insertGrant = handle.prepare(
      'INSERT INTO budget_grants (id, scope_key, metric, amount, granted_by, reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    const records = grants.map((grant): GrantRecord => {
      const record = { id: newId('g'), scopeKey: row.scope_key, metric: grant.metric, amount: grant.amount, grantedBy: by, reason, createdAt: now };
      insertGrant.run(record.id, record.scopeKey, record.metric, record.amount, by, reason, now);
      return record;
    });
    const open = handle.prepare('SELECT id FROM budget_holds WHERE scope_key = ? AND resolved_at IS NULL').all(row.scope_key) as Array<{ id: string }>;
    handle.prepare('UPDATE budget_holds SET resolved_at = ?, resolved_by = ? WHERE scope_key = ? AND resolved_at IS NULL').run(now, by, row.scope_key);
    return { status: 'resolved', resolved: open.map((hold) => hold.id), grants: records };
  });
}
