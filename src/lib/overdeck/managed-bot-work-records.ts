/**
 * PAN-8191: the work that people sent to managed bots, in `overdeck.db` (docs/managed-bots/work.md). This is the only module
 * that writes `managed_bot_work` (a project key rename also updates it, see `project-key-rename.ts`).
 *
 * One row is one request. It is stored before anything is handed on, and `sent_at` is set once the chat or the agent has it.
 * A repeated operation id finds the row again, so a request that was cut off goes on where it was and starts nothing twice.
 *
 * The row says what was asked for and where it went. It holds no text of the request, and never what became of the issue, the
 * pull request or the agent: those are read from their own records.
 *
 * `managed_bot_work_tasks` holds the workers the operator approved for it, one row each, written before any of them starts.
 * `launched_at` is set by one conditional update right before the start, so a task starts once. What a worker does and says is in
 * its own folder; `over` only says that nobody has to look at the task again.
 *
 * Who may do any of this is decided in `services/managed-bots/work-dispatch.ts` and `work-supervise.ts`.
 */
import type { ManagedBotPrincipal, ManagedBotPrincipalKind, ManagedBotWork, ManagedBotWorkMode, ManagedBotWorkTarget, ManagedBotWorkTask } from '@overdeck/contracts';

import type { SqliteDatabase } from '../database/driver.js';
import { managedBotAuthorityDatabase } from './managed-bot-authority-records.js';
import type { ManagedBotOperation } from './managed-bot-records.js';

export interface ManagedBotWorkRecord extends Omit<ManagedBotWork, 'createdAt'> {
  readonly hostId: string;
  readonly owner: ManagedBotPrincipal;
  /** The provider with the repository or the site and the number, so that equal numbers stay apart. */
  readonly targetKey: string;
  readonly createdAtMs: number;
  /** Null until it was handed on. */
  readonly sentAtMs: number | null;
  /** The job it belongs to when it has no chat. */
  readonly jobId: string | null;
  /** When a yes of the operator started the agent of its issue. */
  readonly startedAtMs: number | null;
  readonly stoppedAtMs: number | null;
}

export interface ManagedBotWorkTaskRecord extends ManagedBotWorkTask {
  readonly workId: string;
  /** The job whose step the operator approved. */
  readonly jobId: string;
  /** When its worker first lacked a capability. */
  readonly lacksSinceMs: number | null;
  readonly launchedAtMs: number | null;
  /** When its worker was gone without a report and its session was opened again. That happens once. */
  readonly resumedAtMs: number | null;
  /** Not before this time, after a start that found no room. */
  readonly retryAtMs: number | null;
  readonly workerId: string | null;
  readonly code: string | null;
  /** The newest report that was passed on. */
  readonly toldSeq: number;
  readonly isOver: boolean;
}

export type NewManagedBotWork = Omit<ManagedBotWorkRecord, 'chatId' | 'jobId' | 'createdAtMs' | 'sentAtMs' | 'startedAtMs' | 'stoppedAtMs'> & { readonly hostIsLocal: boolean; readonly jobId?: string };

export type ManagedBotWorkOutcome =
  | { readonly kind: 'stored'; readonly work: ManagedBotWorkRecord; readonly replayed: boolean }
  | { readonly kind: 'operation-reused' };

interface WorkRow {
  id: string;
  bot_id: string;
  host_id: string;
  owner_kind: ManagedBotPrincipalKind;
  owner_id: string;
  owner_label: string;
  target_key: string;
  target: string;
  project_key: string;
  issue_id: string | null;
  mode: ManagedBotWorkMode;
  route: ManagedBotWork['route'];
  chat_id: string | null;
  agent_id: string | null;
  fingerprint: string;
  created_at: number;
  sent_at: number | null;
  workers: number;
  track: number;
  job_id: string | null;
  started_at: number | null;
  stopped_at: number | null;
}

interface TaskRow {
  work_id: string;
  name: string;
  job_id: string;
  spec: string;
  lacks_since: number | null;
  launched_at: number | null;
  resumed_at: number | null;
  retry_at: number | null;
  worker_id: string | null;
  code: string | null;
  told_seq: number;
  over: number;
}

const CREATE_TABLES = [
  'CREATE TABLE IF NOT EXISTS `managed_bot_work` (`id` text PRIMARY KEY NOT NULL, `bot_id` text NOT NULL, `host_id` text NOT NULL, `host_local` integer NOT NULL, `owner_kind` text NOT NULL, `owner_id` text NOT NULL, `owner_label` text NOT NULL, `target_key` text NOT NULL, `target` text NOT NULL, `project_key` text NOT NULL, `issue_id` text, `mode` text NOT NULL, `route` text NOT NULL, `chat_id` text, `agent_id` text, `operation_id` text NOT NULL, `fingerprint` text NOT NULL, `created_at` integer NOT NULL, `sent_at` integer, `workers` integer NOT NULL, `track` integer NOT NULL, `job_id` text, `started_at` integer, `stopped_at` integer, UNIQUE (`host_id`, `bot_id`, `operation_id`))',
  'CREATE INDEX IF NOT EXISTS `managed_bot_work_chat` ON `managed_bot_work` (`chat_id`) WHERE `chat_id` IS NOT NULL',
  'CREATE TABLE IF NOT EXISTS `managed_bot_work_tasks` (`work_id` text NOT NULL, `name` text NOT NULL, `job_id` text NOT NULL, `spec` text NOT NULL, `created_at` integer NOT NULL, `launched_at` integer, `resumed_at` integer, `lacks_since` integer, `retry_at` integer, `worker_id` text, `code` text, `told_seq` integer NOT NULL DEFAULT 0, `over` integer NOT NULL DEFAULT 0, PRIMARY KEY (`work_id`, `name`))',
  'CREATE INDEX IF NOT EXISTS `managed_bot_work_tasks_live` ON `managed_bot_work_tasks` (`work_id`) WHERE `over` = 0',
].join(';\n');

const tableReady = new WeakSet<SqliteDatabase>();

function database(): SqliteDatabase {
  const db = managedBotAuthorityDatabase();
  if (!tableReady.has(db)) {
    db.exec(CREATE_TABLES);
    tableReady.add(db);
  }
  return db;
}

const workFromRow = (row: WorkRow): ManagedBotWorkRecord => ({
  id: row.id, botId: row.bot_id, hostId: row.host_id, owner: { kind: row.owner_kind, id: row.owner_id, label: row.owner_label },
  targetKey: row.target_key, target: JSON.parse(row.target) as ManagedBotWorkTarget, projectKey: row.project_key, issueId: row.issue_id,
  mode: row.mode, route: row.route, chatId: row.chat_id, agentId: row.agent_id, createdAtMs: row.created_at, sentAtMs: row.sent_at,
  workers: row.workers === 1, track: row.track === 1, jobId: row.job_id, startedAtMs: row.started_at, stoppedAtMs: row.stopped_at,
});

const taskFromRow = (row: TaskRow): ManagedBotWorkTaskRecord => ({
  ...JSON.parse(row.spec) as ManagedBotWorkTask, name: row.name, workId: row.work_id, jobId: row.job_id, lacksSinceMs: row.lacks_since, launchedAtMs: row.launched_at, resumedAtMs: row.resumed_at, retryAtMs: row.retry_at,
  workerId: row.worker_id, code: row.code, toldSeq: row.told_seq, isOver: row.over === 1,
});

export function getManagedBotWork(id: string): ManagedBotWorkRecord | null {
  const row = database().prepare('SELECT * FROM managed_bot_work WHERE id = ?').get<WorkRow>(id);
  return row ? workFromRow(row) : null;
}

/** What this operation stored already; null when it is new. */
export function managedBotWorkReplay(bot: { readonly botId: string; readonly hostId: string }, operation: ManagedBotOperation): ManagedBotWorkOutcome | null {
  const row = database().prepare('SELECT * FROM managed_bot_work WHERE host_id = ? AND bot_id = ? AND operation_id = ?').get<WorkRow>(bot.hostId, bot.botId, operation.id);
  if (!row) return null;
  return row.fingerprint === operation.fingerprint ? { kind: 'stored', work: workFromRow(row), replayed: true } : { kind: 'operation-reused' };
}

export function insertManagedBotWork(work: NewManagedBotWork, operation: ManagedBotOperation, nowMs: number): ManagedBotWorkOutcome {
  const db = database();
  return db.transaction((): ManagedBotWorkOutcome => {
    const replay = managedBotWorkReplay(work, operation);
    if (replay) return replay;
    db.prepare(`
      INSERT INTO managed_bot_work (id, bot_id, host_id, host_local, owner_kind, owner_id, owner_label, target_key, target, project_key, issue_id, mode, route, agent_id, operation_id, fingerprint, created_at, workers, track, job_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      work.id, work.botId, work.hostId, work.hostIsLocal ? 1 : 0, work.owner.kind, work.owner.id, work.owner.label, work.targetKey, JSON.stringify(work.target),
      work.projectKey, work.issueId, work.mode, work.route, work.agentId, operation.id, operation.fingerprint, nowMs,
      work.workers ? 1 : 0, work.track ? 1 : 0, work.jobId ?? null,
    );
    return { kind: 'stored', work: getManagedBotWork(work.id)!, replayed: false };
  })();
}

/** The chat or the agent has it. */
export function markManagedBotWorkSent(id: string, chatId: string | null, nowMs: number): ManagedBotWorkRecord {
  database().prepare('UPDATE managed_bot_work SET chat_id = ?, sent_at = ? WHERE id = ? AND sent_at IS NULL').run(chatId, nowMs, id);
  return getManagedBotWork(id)!;
}

/** Another way for work that nobody got yet: to the agent that runs now, or null for a chat. */
export function rerouteManagedBotWork(id: string, agentId: string | null): ManagedBotWorkRecord {
  database().prepare('UPDATE managed_bot_work SET route = ?, agent_id = ? WHERE id = ? AND sent_at IS NULL').run(agentId === null ? 'chat' : 'agent', agentId, id);
  return getManagedBotWork(id)!;
}

/** The work of a chat, or of a job without one, newest first. */
export function listManagedBotWorkOf(place: { readonly chatId: string } | { readonly jobId: string }): ManagedBotWorkRecord[] {
  const [column, id] = 'chatId' in place ? ['chat_id', place.chatId] : ['job_id', place.jobId];
  return database().prepare(`SELECT * FROM managed_bot_work WHERE ${column} = ? ORDER BY created_at DESC, id`).all<WorkRow>(id).map(workFromRow);
}

export function listManagedBotWork(limit: number): ManagedBotWorkRecord[] {
  return database().prepare('SELECT * FROM managed_bot_work ORDER BY created_at DESC, id LIMIT ?').all<WorkRow>(limit).map(workFromRow);
}

/** Null takes it back, when the start did not happen. */
export function markManagedBotWorkStarted(id: string, atMs: number | null): void {
  database().prepare('UPDATE managed_bot_work SET started_at = ? WHERE id = ?').run(atMs, id);
}

/** Its workers are stopped by the next look at it. False when it was stopped before. */
export function stopManagedBotWork(id: string, nowMs: number): boolean {
  return database().prepare('UPDATE managed_bot_work SET stopped_at = ? WHERE id = ? AND stopped_at IS NULL').run(nowMs, id).changes === 1;
}

/** All of them or, when a name is taken, none. */
export function insertManagedBotWorkTasks(workId: string, jobId: string, tasks: readonly ManagedBotWorkTask[], nowMs: number): boolean {
  const db = database();
  return db.transaction((): boolean => {
    const taken = new Set(listManagedBotWorkTasks(workId).map(({ name }) => name));
    if (tasks.some(({ name }) => taken.has(name))) return false;
    for (const task of tasks) db.prepare('INSERT INTO managed_bot_work_tasks (work_id, name, job_id, spec, created_at) VALUES (?, ?, ?, ?, ?)').run(workId, task.name, jobId, JSON.stringify(task), nowMs);
    return true;
  })();
}

export function listManagedBotWorkTasks(workId: string): ManagedBotWorkTaskRecord[] {
  return database().prepare('SELECT * FROM managed_bot_work_tasks WHERE work_id = ? ORDER BY rowid').all<TaskRow>(workId).map(taskFromRow);
}

/** The work that has a task somebody still has to look at. */
export function listLiveManagedBotWork(): ManagedBotWorkRecord[] {
  return database().prepare('SELECT * FROM managed_bot_work WHERE id IN (SELECT work_id FROM managed_bot_work_tasks WHERE over = 0) ORDER BY created_at, id').all<WorkRow>().map(workFromRow);
}

/** Takes the task for one start. False when somebody else has, or the work was stopped. */
export function claimManagedBotWorkTask(workId: string, name: string, nowMs: number): boolean {
  return database().prepare(`
    UPDATE managed_bot_work_tasks SET launched_at = ?, retry_at = NULL, code = NULL
    WHERE work_id = ? AND name = ? AND launched_at IS NULL AND over = 0 AND EXISTS (SELECT 1 FROM managed_bot_work WHERE id = work_id AND stopped_at IS NULL)
  `).run(nowMs, workId, name).changes === 1;
}

/** Takes the one resume of its worker. False when it was used, or the work was stopped. */
export function claimManagedBotWorkResume(workId: string, name: string, nowMs: number): boolean {
  return database().prepare(`
    UPDATE managed_bot_work_tasks SET resumed_at = ?
    WHERE work_id = ? AND name = ? AND resumed_at IS NULL AND over = 0 AND EXISTS (SELECT 1 FROM managed_bot_work WHERE id = work_id AND stopped_at IS NULL)
  `).run(nowMs, workId, name).changes === 1;
}

/** Nothing was started, so it can be tried again from `retryAtMs` on. */
export function releaseManagedBotWorkTask(workId: string, name: string, code: string, retryAtMs: number, lacksSinceMs: number | null = null): void {
  database().prepare('UPDATE managed_bot_work_tasks SET launched_at = NULL, retry_at = ?, code = ?, lacks_since = COALESCE(lacks_since, ?) WHERE work_id = ? AND name = ? AND worker_id IS NULL').run(retryAtMs, code, lacksSinceMs, workId, name);
}

export function changeManagedBotWorkTask(workId: string, name: string, change: { readonly workerId?: string; readonly code?: string; readonly toldSeq?: number; readonly isOver?: true }): void {
  database().prepare('UPDATE managed_bot_work_tasks SET worker_id = COALESCE(?, worker_id), code = COALESCE(?, code), told_seq = COALESCE(?, told_seq), over = COALESCE(?, over) WHERE work_id = ? AND name = ?')
    .run(change.workerId ?? null, change.code ?? null, change.toldSeq ?? null, change.isOver ? 1 : null, workId, name);
}
