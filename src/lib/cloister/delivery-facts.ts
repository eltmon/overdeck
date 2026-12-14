/**
 * PAN-6519: delivery facts, the append-only measurement history behind Work →
 * Analytics delivery metrics, in `overdeck.db` (`delivery_facts`).
 *
 * A fact is recorded at the moment it happened, and no other store keeps it:
 *
 * - `reopened`: `reopenWorkspaceState` (`src/lib/reopen.ts`), the one door
 *   both `pan reopen` and `POST /api/issues/:id/reopen` use.
 * - `intervention`: {@link recordInterventionFact}, which the event store calls
 *   for every `operator.intervention` event it persists (`initEventStore`), so
 *   every producer counts; `actor` is the intervention kind.
 * - `decision-answered`: `answerOperatorDecision`
 *   (`src/lib/cloister/operator-decision.ts`), keyed by question id.
 * - `review-approved` / `review-changes-requested`: a review verdict, from the
 *   `review.verdict` journal entry the dashboard receives for every repository
 *   layout ({@link recordReviewVerdictFact}, called by
 *   `refreshOnPipelineJournalEntry`), keyed by review run. Single-repository
 *   reviews write no `review_run_records` verdict row, so this is the only
 *   durable record of their approval (PAN-6519 review). The work agent can
 *   write its own journal, so a forged approval could inflate this measure;
 *   it is measurement history only.
 * - `review-minute`: one minute of active human review on the issue drawer's
 *   Changes tab, posted by the dashboard
 *   (`POST /api/projects/:projectKey/delivery-metrics/review-activity`).
 *
 * The table is created by the schema top-up in `src/lib/overdeck/infra.ts`,
 * which also inserts one `capture-started` row (issue `*`) the first time the
 * table exists on this machine. Its `at` is the capture start: fact-based
 * measures for attempts that started earlier are unknown, never zero.
 *
 * Rows are inserted with `INSERT OR IGNORE` on a unique dedupe key, so a
 * repeated write adds nothing. Nothing updates or deletes them, and no
 * pipeline, merge or review code reads them: they are measurement history,
 * never pipeline state. A fact write never throws; it logs the issue id and
 * kind only.
 */
import { getOverdeckDatabase } from '../overdeck/infra.js';
import type { SqliteDatabase } from '../database/driver.js';

export type DeliveryFactKind =
  | 'reopened'
  | 'intervention'
  | 'decision-answered'
  | 'review-minute'
  | 'review-approved'
  | 'review-changes-requested';

export interface DeliveryFactInput {
  issueId: string;
  kind: DeliveryFactKind;
  /** `intervention`: the intervention kind. `review-minute`: who reviewed. */
  actor: string | null;
  /** Epoch ms. */
  at: number;
  /** `decision-answered` only: the answered question's id. */
  questionId?: string;
  /** `review-approved` / `review-changes-requested`: the review run id, when the verdict names one. */
  runId?: string;
}

export interface DeliveryFact {
  issueId: string;
  kind: DeliveryFactKind;
  actor: string | null;
  at: number;
}

const ID_BATCH = 200;

/** The unique key that makes a repeated write of the same fact add no row. */
export function deliveryFactDedupeKey(input: DeliveryFactInput): string {
  const issue = input.issueId.toUpperCase();
  switch (input.kind) {
    case 'reopened':
      return `reopened:${issue}:${input.at}`;
    case 'intervention':
      return `intervention:${issue}:${input.actor ?? ''}:${input.at}`;
    case 'decision-answered':
      return `decision-answered:${issue}:${input.questionId ?? input.at}`;
    case 'review-minute':
      return `review-minute:${issue}:${input.actor ?? ''}:${Math.floor(input.at / 60_000)}`;
    case 'review-approved':
    case 'review-changes-requested':
      return `${input.kind}:${issue}:${input.runId ?? input.at}`;
  }
}

/**
 * Record one fact. Returns true when a row was inserted, false when the fact
 * was already recorded or the write failed. Never throws.
 */
export function recordDeliveryFact(input: DeliveryFactInput, db?: SqliteDatabase): boolean {
  try {
    const handle = db ?? getOverdeckDatabase();
    const result = handle.prepare(
      'INSERT OR IGNORE INTO delivery_facts (issue_id, kind, actor, at, dedupe_key) VALUES (?, ?, ?, ?, ?)',
    ).run(input.issueId.toUpperCase(), input.kind, input.actor, input.at, deliveryFactDedupeKey(input));
    return Number(result.changes) > 0;
  } catch {
    console.warn(`[delivery-facts] could not record ${input.kind} for ${input.issueId.toUpperCase()}`);
    return false;
  }
}

interface DeliveryFactRow {
  issue_id: string;
  kind: string;
  actor: string | null;
  at: number;
}

const fromRow = (row: DeliveryFactRow): DeliveryFact => ({
  issueId: row.issue_id,
  kind: row.kind as DeliveryFactKind,
  actor: row.actor,
  at: row.at,
});

/**
 * Facts recorded at or after `sinceMs`, oldest first, optionally only for
 * `issueIds` (read in batches of 200). The capture-start row is never listed.
 */
export function listDeliveryFacts(
  options: { issueIds?: readonly string[]; sinceMs: number },
  db: SqliteDatabase = getOverdeckDatabase(),
): DeliveryFact[] {
  const columns = 'SELECT issue_id, kind, actor, at FROM delivery_facts';
  if (options.issueIds === undefined) {
    const rows = db.prepare(`${columns} WHERE kind != 'capture-started' AND at >= ? ORDER BY at, id`)
      .all<DeliveryFactRow>(options.sinceMs);
    return rows.map(fromRow);
  }
  const ids = [...new Set(options.issueIds.map((id) => id.toUpperCase()))];
  const facts: DeliveryFact[] = [];
  for (let start = 0; start < ids.length; start += ID_BATCH) {
    const batch = ids.slice(start, start + ID_BATCH);
    const placeholders = batch.map(() => '?').join(', ');
    const rows = db.prepare(
      `${columns} WHERE kind != 'capture-started' AND at >= ? AND issue_id IN (${placeholders}) ORDER BY at, id`,
    ).all<DeliveryFactRow>(options.sinceMs, ...batch);
    facts.push(...rows.map(fromRow));
  }
  return facts.sort((a, b) => a.at - b.at);
}

/** When fact capture started on this machine (epoch ms), or null when unknown. */
export function deliveryCaptureStartedAt(db: SqliteDatabase = getOverdeckDatabase()): number | null {
  const row = db.prepare("SELECT at FROM delivery_facts WHERE dedupe_key = 'capture-started'").get<{ at: number }>();
  return row ? Number(row.at) : null;
}

/**
 * Record the `intervention` fact of an `operator.intervention` event; any other
 * event, or one without an issue or a valid time, is ignored. The dedupe key
 * (issue, kind, time) makes a second call for the same event add nothing.
 * Never throws.
 */
export function recordInterventionFact(event: { type: string; timestamp: string; payload?: unknown }): void {
  if (event.type !== 'operator.intervention') return;
  const payload = (event.payload ?? {}) as { issueId?: unknown; kind?: unknown };
  if (typeof payload.issueId !== 'string' || payload.issueId === '') return;
  const at = Date.parse(event.timestamp);
  if (!Number.isFinite(at)) return;
  recordDeliveryFact({
    issueId: payload.issueId,
    kind: 'intervention',
    actor: typeof payload.kind === 'string' ? payload.kind : null,
    at,
  });
}

/**
 * Record the verdict fact of a `review.verdict` pipeline journal entry
 * (`data.verdict` `APPROVED` or `CHANGES_REQUESTED`); any other entry is
 * ignored. Keyed by `data.runId` when present, else by the entry time, so a
 * replayed entry adds nothing. Never throws.
 */
export function recordReviewVerdictFact(
  entry: { type: string; issueId: string; at?: string; data?: Record<string, unknown> },
  db?: SqliteDatabase,
): void {
  if (entry.type !== 'review.verdict' || !entry.issueId) return;
  const verdict = entry.data?.['verdict'];
  if (verdict !== 'APPROVED' && verdict !== 'CHANGES_REQUESTED') return;
  const at = entry.at ? Date.parse(entry.at) : Number.NaN;
  if (!Number.isFinite(at)) return;
  const runId = entry.data?.['runId'];
  recordDeliveryFact({
    issueId: entry.issueId,
    kind: verdict === 'APPROVED' ? 'review-approved' : 'review-changes-requested',
    actor: null,
    at,
    ...(typeof runId === 'string' && runId !== '' ? { runId } : {}),
  }, db);
}
