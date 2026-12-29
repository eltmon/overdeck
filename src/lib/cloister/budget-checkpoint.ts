/**
 * The checkpoint request at a run's deadline (PAN-7866).
 *
 * When a run's or a book's `max_minutes` has passed, no launch is admitted any
 * more, but a worker that already runs keeps running. Overdeck asks each live
 * worker of the scope once to commit its work and report, and never stops it.
 * The work agent is the run itself and a review cut short gives no verdict, so
 * neither is asked (D-10).
 *
 * The request is recorded on the reservation (`checkpoint_for`, `checkpoint_at`)
 * before it is sent, so many ticks and a restart still ask once. A delivery that
 * fails is tried again on later ticks, three times in all. An operator grant of
 * more minutes gives a new deadline, and so one new request.
 */
import { emitActivityEntry } from '../activity-logger.js';
import { deliverAgentMessage } from '../agents/delivery.js';
import { isAlive, isConfirmedDead, type LivenessVerdict } from '../agents/liveness.js';
import { runWithMessageOrigin } from '../agents/message-origin.js';
import { listWorkerReports } from '../agents/worker/report.js';
import { type LaunchRow, openLaunches } from './budget-launches.js';
import { budgetsEnforced } from './factory-limits-scopes.js';
import { budgetDatabase, scopeDeadline } from './factory-limits-store.js';

/** Deliveries of one request before Overdeck stops trying. */
export const CHECKPOINT_TRIES = 3;

export type CheckpointState = 'not-due' | 'requested' | 'undelivered' | 'reported' | 'stopped';

export interface CheckpointDeps {
  probe?: (agentId: string) => Promise<LivenessVerdict>;
  /** Sends the request; the reason when it did not arrive, else null. */
  deliver?: (agentId: string, message: string) => Promise<string | null>;
}

export interface LaunchDeadline { at: number; kind: 'run' | 'book'; scopeKey: string }

/** When the time of this launch's run or book ends, whichever is earlier; null without a time limit. */
export function deadlineOf(row: Pick<LaunchRow, 'run_key' | 'book_key'>): LaunchDeadline | null {
  const db = budgetDatabase();
  const deadlines = ([['run', row.run_key], ['book', row.book_key]] as const).flatMap(([kind, scopeKey]) => {
    const at = scopeKey === null ? undefined : scopeDeadline(db, scopeKey);
    return at === undefined || scopeKey === null ? [] : [{ at, kind, scopeKey }];
  });
  return deadlines.sort((a, b) => a.at - b.at)[0] ?? null;
}

export function checkpointMessage(issueId: string, agentId: string): string {
  return `The time budget of ${issueId} is used up. Commit your work now, then run: pan worker report ${agentId} --file <file> --status blocked, `
    + 'with what is done and what is left. Then stop. Overdeck does not stop you.';
}

async function deliverCheckpoint(agentId: string, message: string): Promise<string | null> {
  const delivery = await runWithMessageOrigin({ origin: 'system', senderId: null }, () =>
    deliverAgentMessage(agentId, message, 'deacon-lite:requestBudgetCheckpoints'));
  return delivery.ok ? null : delivery.failure ?? 'the message was not delivered';
}

async function reportedSince(agentId: string, since: number): Promise<boolean> {
  return (await listWorkerReports(agentId)).some((report) => Date.parse(report.at) >= since);
}

/** What became of the request, for the views that show a reservation. */
export async function checkpointState(row: LaunchRow, liveness: LivenessVerdict): Promise<CheckpointState> {
  if (row.checkpoint_at === null) return 'not-due';
  // A grant moved the deadline of a worker that still runs: the earlier request is history.
  if (row.status === 'open' && deadlineOf(row)?.at !== row.checkpoint_for) return 'not-due';
  if (await reportedSince(row.agent_id, row.checkpoint_at)) return 'reported';
  if (isConfirmedDead(liveness)) return 'stopped';
  return row.checkpoint_error === null ? 'requested' : 'undelivered';
}

/** One feed entry for a scope and deadline, at its first request. */
function announce(row: LaunchRow, deadline: LaunchDeadline): void {
  const column = deadline.kind === 'run' ? 'run_key' : 'book_key';
  const asked = budgetDatabase().prepare(`SELECT 1 FROM budget_launches WHERE checkpoint_for = ? AND ${column} = ?`).get(deadline.at, deadline.scopeKey);
  if (asked) return;
  emitActivityEntry({
    source: 'cloister', level: 'warn', audience: 'feed', issueId: row.issue_id,
    message: `The time budget of ${deadline.kind === 'run' ? row.issue_id : `the order book that runs ${row.issue_id}`} is used up. Overdeck asks its live workers to commit and report, and stops none of them.`,
  });
}

/** Asks each live worker whose deadline has passed for a checkpoint; returns one line per request. */
export async function requestBudgetCheckpoints(now: number = Date.now(), deps: CheckpointDeps = {}): Promise<string[]> {
  if (!budgetsEnforced()) return [];
  const db = budgetDatabase();
  const actions: string[] = [];
  for (const row of openLaunches(db)) {
    if (row.role !== 'worker' || row.launched_at === null) continue;
    const deadline = deadlineOf(row);
    if (deadline === null || deadline.at > now) continue;
    const asked = row.checkpoint_for === deadline.at;
    if (asked && (row.checkpoint_error === null || row.checkpoint_tries >= CHECKPOINT_TRIES)) continue;
    // A worker that reported has finished; a message would only start it again.
    if (await reportedSince(row.agent_id, row.reserved_at)) continue;
    if (!(await (deps.probe ?? isAlive)(row.agent_id)).alive) continue;

    announce(row, deadline);
    const tries = asked ? row.checkpoint_tries + 1 : 1;
    const claimed = db.prepare(`UPDATE budget_launches SET checkpoint_for = ?, checkpoint_at = ?, checkpoint_tries = ?, checkpoint_error = NULL
      WHERE id = ? AND status = 'open' AND checkpoint_for IS ? AND checkpoint_tries = ?`)
      .run(deadline.at, now, tries, row.id, row.checkpoint_for, row.checkpoint_tries);
    if (claimed.changes === 0) continue;

    const failure = await (deps.deliver ?? deliverCheckpoint)(row.agent_id, checkpointMessage(row.issue_id, row.agent_id))
      .catch((err: unknown) => (err instanceof Error ? err.message : String(err)));
    if (failure !== null) {
      db.prepare('UPDATE budget_launches SET checkpoint_error = ? WHERE id = ?').run(failure, row.id);
      actions.push(`budget: could not ask ${row.agent_id} for a checkpoint (try ${tries} of ${CHECKPOINT_TRIES}): ${failure}`);
      continue;
    }
    actions.push(`budget: asked ${row.agent_id} for a checkpoint; the time budget of its ${deadline.kind} is used up`);
  }
  return actions;
}
