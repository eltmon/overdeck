/**
 * PAN-7338: delivery timelines, one row per merged pull request in
 * `overdeck.db` (`delivery_timelines`): when it started, opened and merged,
 * and how many milliseconds went to each of the nine steps (`DELIVERY_STEPS`).
 *
 * The one writer is the dashboard's builder
 * (`src/dashboard/server/services/delivery-timeline-builder.ts`), once per
 * merge, in the background. Work → Analytics reads the rows through
 * `delivery-attempts.ts`.
 *
 * A row is unique by repository and number, inserted with `INSERT OR IGNORE`,
 * and never updated or deleted. NULL means unknown, never zero. No pipeline,
 * merge or review code reads this table: it is measurement history, never
 * pipeline state. The times on issue rows (PAN-7616) and the news of a project
 * (PAN-7685) read it, for display only. A write never throws; a failed one logs the issue id only.
 */
import type { DeliveryStep, DeliveryTimeline, DeliveryWay } from '@overdeck/contracts';

import type { SqliteDatabase } from '../database/driver.js';
import { getOverdeckDatabase } from '../overdeck/infra.js';

export interface DeliveryTimelineRow extends DeliveryTimeline {
  issueId: string;
  projectKey: string;
  repository: string;
  /** Time of the `merge.completed` journal entry, epoch ms. */
  journaledAt: number;
}

const STEP_COLUMNS: Record<DeliveryStep, string> = {
  reviewer: 'reviewer_ms',
  model: 'model_ms',
  tool: 'tool_ms',
  gateRunning: 'gate_running_ms',
  gateWaiting: 'gate_waiting_ms',
  ciRunning: 'ci_running_ms',
  runnerWait: 'runner_wait_ms',
  reviewWait: 'review_wait_ms',
  still: 'still_ms',
};
const STEPS = Object.entries(STEP_COLUMNS) as Array<[DeliveryStep, string]>;

/** `duplicate`: the pull request has a row. `failed`: nothing was written, and a later try may work. */
export type TimelineWrite = 'recorded' | 'duplicate' | 'failed';

/** Record one timeline. Never throws. */
export function recordDeliveryTimeline(row: DeliveryTimelineRow, db?: SqliteDatabase): TimelineWrite {
  try {
    const values: Record<string, string | number | null> = {
      issue_id: row.issueId.toUpperCase(),
      project_key: row.projectKey,
      repository: row.repository,
      pr_number: row.prNumber,
      way: row.way,
      started_at: row.startedAt,
      work_started_at: row.workStartedAt,
      opened_at: row.openedAt,
      merged_at: row.mergedAt,
      journaled_at: row.journaledAt,
      recorded_at: Date.now(),
      gate_ms: row.gateMs,
    };
    for (const [step, column] of STEPS) values[column] = row.steps[step];
    const columns = Object.keys(values);
    const result = (db ?? getOverdeckDatabase()).prepare(
      `INSERT OR IGNORE INTO delivery_timelines (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
    ).run(...Object.values(values));
    return Number(result.changes) > 0 ? 'recorded' : 'duplicate';
  } catch {
    console.warn(`[delivery-timelines] could not record a timeline for ${row.issueId.toUpperCase()}`);
    return 'failed';
  }
}

/** Whether the merge journaled at `journaledAt` already has its row. */
export function hasDeliveryTimeline(issueId: string, journaledAt: number, db: SqliteDatabase = getOverdeckDatabase()): boolean {
  return db.prepare('SELECT 1 AS found FROM delivery_timelines WHERE issue_id = ? AND journaled_at = ? LIMIT 1')
    .get<{ found: number }>(issueId.toUpperCase(), journaledAt) !== undefined;
}

/** When an issue's work began and its pull request opened. */
export type DeliveryStart = Pick<DeliveryTimelineRow, 'way' | 'startedAt' | 'workStartedAt' | 'openedAt'>;

/** PAN-7616: the starts of an issue's merged pull requests, newest merge first. For the times on issue rows only. */
export function deliveryStartsOfIssue(issueId: string, db: SqliteDatabase = getOverdeckDatabase()): DeliveryStart[] {
  return db.prepare('SELECT way, started_at, work_started_at, opened_at FROM delivery_timelines WHERE issue_id = ? ORDER BY journaled_at DESC')
    .all<{ way: string; started_at: number | null; work_started_at: number | null; opened_at: number }>(issueId.toUpperCase())
    .map((row) => ({ way: row.way as DeliveryWay, startedAt: row.started_at, workStartedAt: row.work_started_at, openedAt: row.opened_at }));
}

/** A pull request that Overdeck merged. */
export type RecordedMerge = Pick<DeliveryTimelineRow, 'repository' | 'prNumber' | 'mergedAt'>;

/** PAN-7685: the merges of all projects after `sinceMs`. For the news of a project only. */
export function listMergesSince(sinceMs: number, db: SqliteDatabase = getOverdeckDatabase()): RecordedMerge[] {
  return db.prepare('SELECT repository, pr_number, merged_at FROM delivery_timelines WHERE merged_at > ? ORDER BY merged_at, id')
    .all<{ repository: string; pr_number: number; merged_at: number }>(sinceMs)
    .map((row) => ({ repository: row.repository, prNumber: row.pr_number, mergedAt: row.merged_at }));
}

type StoredRow = Record<string, number | null> & { issue_id: string; project_key: string; repository: string; way: string };

/** Timelines of one project merged from `startMs` to `endMs`, oldest merge first. */
export function listDeliveryTimelines(
  query: { projectKey: string; startMs: number; endMs: number },
  db: SqliteDatabase = getOverdeckDatabase(),
): DeliveryTimelineRow[] {
  return db.prepare('SELECT * FROM delivery_timelines WHERE project_key = ? AND merged_at BETWEEN ? AND ? ORDER BY merged_at, id')
    .all<StoredRow>(query.projectKey, query.startMs, query.endMs)
    .map((row) => ({
      issueId: row.issue_id,
      projectKey: row.project_key,
      repository: row.repository,
      journaledAt: row.journaled_at!,
      prNumber: row.pr_number!,
      way: row.way as DeliveryWay,
      startedAt: row.started_at!,
      workStartedAt: row.work_started_at!,
      openedAt: row.opened_at!,
      mergedAt: row.merged_at!,
      gateMs: row.gate_ms!,
      steps: Object.fromEntries(STEPS.map(([step, column]) => [step, row[column]])) as DeliveryTimeline['steps'],
    }));
}
