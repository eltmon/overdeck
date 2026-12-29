/**
 * Hard budgets at launch and retry: the pure contract (PAN-6517).
 *
 * Three scopes can carry limits, each on up to three metrics (D-2). A cell
 * marked "—" does not exist, and its key is refused by the parser:
 *
 * | Scope   | Configured in                                  | max_usd counts                          | max_minutes counts | max_retries counts                       | Window                     |
 * | ------- | ---------------------------------------------- | --------------------------------------- | ------------------ | ---------------------------------------- | -------------------------- |
 * | run     | `plan.metadata.workflow.resolved.budget`       | `cost_events` of the issue since anchor | `now − anchor`     | attempts of the run with attempt_no ≥ 2  | run anchor → issue done    |
 * | project | `budget:` of the project in `projects.yaml`    | `cost_events` of the prefix since start | —                  | project retries since the period start   | current UTC day/week/month |
 * | book    | `settings.budget` of the running order book    | `cost_events` of its issues since anchor| `now − anchor`     | book retries                             | book anchor → book done    |
 *
 * Scope keys: `run:<ISSUE>`, `project:<projectKey>:<periodStart YYYY-MM-DD>`,
 * `book:<projectKey>:<bookId>`. A project's period is the UTC calendar day,
 * the ISO week (Monday 00:00 UTC) or the month.
 *
 * Limits are fixed at the anchor (D-6, NFR-3). At a run's or a book's first
 * reservation its parsed limits are stored, and each later reservation lowers
 * the stored base to that per-field minimum. Each check uses, per field,
 * the smaller of the stored value and the value read now; a field absent now
 * keeps its stored value. The project scope stores nothing and reads its file
 * live. The effective limit is that base plus the sum of the scope's grants
 * for the metric. So a file edit alone can tighten a limit but never loosen it.
 *
 * Per-scope evaluation (D-7, steps 4–6; pricing, step 5, needs the model's
 * price and lives in the store):
 * 4. A scope whose limits did not parse yields `limits-unreadable`.
 * 6. Retries: on a retry, `retriesUsed + 1 > max_retries` → `retries-exhausted`.
 *    Minutes: with an anchor, `now − anchor ≥ max_minutes` → `time-exhausted`.
 *    Spend: `settled + inFlight ≥ max_usd`, or with an estimate above 0,
 *    `settled + inFlight + estimate > max_usd` → `spend-exhausted`.
 *    A delegated launch (PAN-7866: a worker or a specialist) that does not fit
 *    while `settled < max_usd` gives `reservation-short` instead. That hold
 *    refuses only the launch that made it; the other reasons pause the scope.
 *
 * This module is pure: no file, database or process I/O. The ledger is
 * `factory-limits-store.ts`; the launch gate is `factory-limits-gate.ts`.
 */
import { formatUsd } from '@overdeck/contracts';

export type LimitScopeKind = 'run' | 'project' | 'book';
export type BudgetMetric = 'usd' | 'minutes' | 'retries';
/** What a grant adjusts: one metric, or permission to run an unpriced model. */
export type GrantMetric = BudgetMetric | 'unpriced';
export type HoldReason = 'spend-exhausted' | 'reservation-short' | 'time-exhausted' | 'retries-exhausted' | 'pricing-unknown' | 'limits-unreadable';
export type BudgetPeriod = 'day' | 'week' | 'month';

export interface ScopeLimits { max_usd?: number; max_minutes?: number; max_retries?: number }
export interface ProjectLimits extends Omit<ScopeLimits, 'max_minutes'> { period: BudgetPeriod }

export type BudgetParse<T> = { ok: true; limits: T } | { ok: false; field: string };

/** One scope of a launch, as the store receives it. */
export interface ScopeInput {
  kind: LimitScopeKind;
  key: string;
  /** Parsed limits from the file now, or the field that made them unreadable. */
  limits: BudgetParse<ScopeLimits>;
}

/** The attempt a launch would reserve. */
export interface AttemptInput {
  runKey: string;
  issueId: string;
  projectKey: string;
  bookId?: string;
  agentId: string;
  planUid?: string;
  /** The selected model; `null` when the caller does not know it yet (the route preflight). */
  model?: string | null;
}

export interface HoldDetail {
  metric?: BudgetMetric;
  settled?: number;
  inFlight?: number;
  limit?: number;
  estimate?: number;
  used?: number;
  field?: string;
  model?: string;
  /** PAN-7866: the refused delegated launch in words, e.g. "the review (5 reviewers)". */
  launch?: string;
  /** PAN-7866: the role of that launch; `reviewer` is one reviewer that an operator restarted. */
  launchRole?: string;
  /** PAN-7866: the agents of that launch, whose own reservations it would take over. */
  agentIds?: string[];
}

export interface ScopeFinding { reason: HoldReason; detail: HoldDetail }

export interface PausedHold { holdId: string; kind: LimitScopeKind; scopeKey: string; reason: HoldReason; detail: HoldDetail }

export type Admission =
  | { status: 'allowed' }
  | { status: 'reserved'; attemptId: string }
  | Refusal;

export interface Refusal { status: 'paused'; holds: PausedHold[]; reasons: HoldReason[] }

export interface Grant { metric: GrantMetric; amount: number }

const RUN_FIELDS = ['max_usd', 'max_minutes', 'max_retries'] as const;
const PROJECT_FIELDS = ['period', 'max_usd', 'max_retries'] as const;
const PERIODS: readonly BudgetPeriod[] = ['day', 'week', 'month'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPositiveNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function unknownKey(raw: Record<string, unknown>, allowed: readonly string[]): string | undefined {
  return Object.keys(raw).find((key) => !allowed.includes(key));
}

/** Reads `max_usd`, `max_minutes` and `max_retries` that are present; returns the first bad field. */
function readMetricFields(raw: Record<string, unknown>, limits: ScopeLimits): string | undefined {
  if (raw.max_usd !== undefined) {
    if (!isPositiveNumber(raw.max_usd)) return 'max_usd';
    limits.max_usd = raw.max_usd;
  }
  if (raw.max_minutes !== undefined) {
    if (!isPositiveInteger(raw.max_minutes)) return 'max_minutes';
    limits.max_minutes = raw.max_minutes;
  }
  if (raw.max_retries !== undefined) {
    if (!isNonNegativeInteger(raw.max_retries)) return 'max_retries';
    limits.max_retries = raw.max_retries;
  }
  return undefined;
}

function parseScopeBudget(raw: unknown): BudgetParse<ScopeLimits> {
  if (!isRecord(raw)) return { ok: false, field: 'budget' };
  const extra = unknownKey(raw, RUN_FIELDS);
  if (extra !== undefined) return { ok: false, field: extra };
  const limits: ScopeLimits = {};
  const bad = readMetricFields(raw, limits);
  return bad === undefined ? { ok: true, limits } : { ok: false, field: bad };
}

/** The run budget pinned by PAN-6516 (`pin.resolved.budget`). */
export function parseRunBudget(raw: unknown): BudgetParse<ScopeLimits> {
  return parseScopeBudget(raw);
}

/** The order book's `settings.budget` (D-4). */
export function parseBookBudget(raw: unknown): BudgetParse<ScopeLimits> {
  return parseScopeBudget(raw);
}

/** The project's `budget:` block in `projects.yaml` (D-3): `period` is required, `max_minutes` does not exist. */
export function parseProjectBudget(raw: unknown): BudgetParse<ProjectLimits> {
  if (!isRecord(raw)) return { ok: false, field: 'budget' };
  const extra = unknownKey(raw, PROJECT_FIELDS);
  if (extra !== undefined) return { ok: false, field: extra };
  if (typeof raw.period !== 'string' || !PERIODS.includes(raw.period as BudgetPeriod)) return { ok: false, field: 'period' };
  const limits: ScopeLimits = {};
  const bad = readMetricFields(raw, limits);
  if (bad !== undefined) return { ok: false, field: bad };
  return { ok: true, limits: { period: raw.period as BudgetPeriod, ...limits } };
}

/** True when the limits set at least one metric. */
export function hasLimits(limits: ScopeLimits): boolean {
  return limits.max_usd !== undefined || limits.max_minutes !== undefined || limits.max_retries !== undefined;
}

/** Start of the UTC period that contains `now`, in epoch milliseconds. The ISO week starts on Monday. */
export function periodStart(period: BudgetPeriod, now: number): number {
  const date = new Date(now);
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth();
  const day = date.getUTCDate();
  if (period === 'month') return Date.UTC(year, month, 1);
  if (period === 'week') return Date.UTC(year, month, day - ((date.getUTCDay() + 6) % 7));
  return Date.UTC(year, month, day);
}

export function runScopeKey(issueId: string): string {
  return `run:${issueId.toUpperCase()}`;
}

export function projectScopeKey(projectKey: string, period: BudgetPeriod, now: number): string {
  return `project:${projectKey}:${new Date(periodStart(period, now)).toISOString().slice(0, 10)}`;
}

export function bookScopeKey(projectKey: string, bookId: string): string {
  return `book:${projectKey}:${bookId}`;
}

const METRIC_FIELD: Record<BudgetMetric, keyof ScopeLimits> = { usd: 'max_usd', minutes: 'max_minutes', retries: 'max_retries' };

/**
 * D-6: per field the smaller of the stored and current value (a field absent
 * now keeps its stored value), plus the sum of the scope's grants for that
 * metric. A grant never creates a limit that neither side sets.
 */
export function effectiveLimits(stored: ScopeLimits | undefined, current: ScopeLimits, grants: readonly Grant[]): ScopeLimits {
  const result: ScopeLimits = {};
  for (const metric of Object.keys(METRIC_FIELD) as BudgetMetric[]) {
    const field = METRIC_FIELD[metric];
    const values = [stored?.[field], current[field]].filter((value): value is number => value !== undefined);
    if (values.length === 0) continue;
    const added = grants.filter((grant) => grant.metric === metric).reduce((sum, grant) => sum + grant.amount, 0);
    result[field] = Math.min(...values) + added;
  }
  return result;
}

/** The part of an open attempt's estimate not yet covered by recorded cost. */
export function inFlightFor(estimate: number, recordedSince: number): number {
  return Math.max(0, estimate - recordedSince);
}

/** What one scope has used, as the store computes it for one launch. */
export interface ScopeUsage {
  settled: number;
  inFlight: number;
  estimate: number;
  /** True when the run already has at least one attempt. */
  isRetry: boolean;
  /** Retries already used in this scope (attempts with attempt_no ≥ 2). */
  retriesUsed: number;
  /** The scope's anchor (first reservation), absent before it has one. */
  anchor?: number;
  now: number;
  /** PAN-7866: a worker or specialist launch, whose shortfall does not pause the scope. */
  delegated?: true;
}

/** Tolerance for floating-point dollar sums such as 0.1 + 0.2. */
const USD_EPSILON = 1e-9;

/** D-7 steps 4 and 6 for one scope: every reason this scope refuses the launch. */
export function evaluateScope(limits: BudgetParse<ScopeLimits>, usage: ScopeUsage): ScopeFinding[] {
  if (!limits.ok) return [{ reason: 'limits-unreadable', detail: { field: limits.field } }];
  const { max_usd: maxUsd, max_minutes: maxMinutes, max_retries: maxRetries } = limits.limits;
  const findings: ScopeFinding[] = [];
  if (maxRetries !== undefined && usage.isRetry && usage.retriesUsed + 1 > maxRetries) {
    findings.push({ reason: 'retries-exhausted', detail: { metric: 'retries', used: usage.retriesUsed, limit: maxRetries } });
  }
  if (maxMinutes !== undefined && usage.anchor !== undefined && usage.now - usage.anchor >= maxMinutes * 60_000) {
    findings.push({ reason: 'time-exhausted', detail: { metric: 'minutes', used: Math.floor((usage.now - usage.anchor) / 60_000), limit: maxMinutes } });
  }
  if (maxUsd !== undefined) {
    const spent = usage.settled + usage.inFlight;
    const overNow = spent >= maxUsd - USD_EPSILON;
    const overWithEstimate = usage.estimate > 0 && spent + usage.estimate > maxUsd + USD_EPSILON;
    if (overNow || overWithEstimate) {
      const short = usage.delegated === true && usage.settled < maxUsd - USD_EPSILON;
      findings.push({ reason: short ? 'reservation-short' : 'spend-exhausted', detail: { metric: 'usd', settled: usage.settled, inFlight: usage.inFlight, limit: maxUsd, estimate: usage.estimate } });
    }
  }
  return findings;
}

/** What must be added to the limit before the refused launch fits, rounded up to a cent. */
export function shortfallUsd(detail: HoldDetail): number {
  const over = (detail.settled ?? 0) + (detail.inFlight ?? 0) + (detail.estimate ?? 0) - (detail.limit ?? 0);
  // Without an estimate, spend must stay below the limit, so reaching it is one cent short.
  return Math.max(1, Math.ceil(over * 100 - 1e-6)) / 100;
}

function dollars(value: number | undefined): string {
  return formatUsd(value ?? 0);
}

/** PAN-7866 D-6: what a delegated launch needs, what is free and what is missing. */
function shortText(detail: HoldDetail): string {
  const free = Math.max(0, (detail.limit ?? 0) - (detail.settled ?? 0) - (detail.inFlight ?? 0));
  return `${dollars(shortfallUsd(detail))} short (needs ${dollars(detail.estimate)}, ${dollars(free)} of ${dollars(detail.limit)} is free)`;
}

/** The `pan cost resume` flag that lets this hold go, with the smallest amount that is enough. */
function resumeFlag(hold: PausedHold): string {
  const { detail } = hold;
  switch (hold.reason) {
    case 'spend-exhausted':
    case 'reservation-short':
      return ` --add-usd ${shortfallUsd(detail)}`;
    case 'time-exhausted':
      return ` --add-minutes ${Math.max(1, (detail.used ?? 0) + 1 - (detail.limit ?? 0))}`;
    case 'retries-exhausted':
      return ` --add-retries ${Math.max(1, (detail.used ?? 0) + 1 - (detail.limit ?? 0))}`;
    case 'pricing-unknown':
      return ' --allow-unpriced';
    case 'limits-unreadable':
      return '';
  }
}

/** D-17: the reason text for one hold. */
export function holdReasonText(kind: LimitScopeKind, reason: HoldReason, detail: HoldDetail): string {
  switch (reason) {
    case 'spend-exhausted':
      return `spent ${dollars(detail.settled)} plus ${dollars(detail.inFlight)} in flight of ${dollars(detail.limit)}`;
    case 'reservation-short':
      return shortText(detail);
    case 'time-exhausted':
      return `${detail.used ?? 0} of ${detail.limit ?? 0} minutes used`;
    case 'retries-exhausted':
      return `${detail.used ?? 0} of ${detail.limit ?? 0} retries used`;
    case 'pricing-unknown':
      return `model ${detail.model ?? 'unknown'} has no price, so spend cannot be counted`;
    case 'limits-unreadable':
      return `the ${kind} budget is invalid: ${detail.field ?? 'budget'}`;
  }
}

/** The command that resumes this hold; exact for a delegated launch, whose shortfall is known. */
export function resumeCommand(hold: PausedHold): string {
  return `pan cost resume ${hold.holdId}${hold.detail.launch === undefined ? '' : resumeFlag(hold)} --reason "<why>"`;
}

/** D-17: the full refusal message for one hold. A delegated launch names itself, the amounts and the exact command. */
export function pausedMessage(issueId: string, hold: PausedHold): string {
  const { launch, metric } = hold.detail;
  if (launch !== undefined) {
    const why = metric === 'usd'
      ? `its ${hold.kind} budget is ${shortText(hold.detail)}`
      : `it is paused by its ${hold.kind} budget (${holdReasonText(hold.kind, hold.reason, hold.detail)})`;
    return `${issueId} cannot start ${launch}: ${why}. Nothing was started. `
      + `An operator ${metric === 'usd' ? 'adds budget' : 'resumes it'} in Needs you, or with: ${resumeCommand(hold)}`;
  }
  return `${issueId} is paused by its ${hold.kind} budget (${holdReasonText(hold.kind, hold.reason, hold.detail)}). `
    + `An operator resumes it from Needs you, or with: ${resumeCommand(hold)}`;
}
