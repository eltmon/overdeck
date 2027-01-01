/**
 * PAN-6363: the bot tasks Overdeck addresses to a connected bot, in
 * `overdeck.db` (`bot_tasks`, `bot_task_files`).
 *
 * This is the only module that reads or writes these two tables. The bot task
 * service (`src/dashboard/server/services/bot-tasks.ts`) calls it to send,
 * list, claim, report and expire tasks and to resolve a file link token.
 *
 * A file row never holds a link token, only the SHA-256 hex of the current one
 * (`token_hash`), and ending a task (report or expiry) clears every hash of
 * that task in the same transaction, so an old link stops resolving at once.
 *
 * Nothing here logs: task text, report text and file names never reach a log
 * line (PAN-6363 D-16).
 *
 * The tables are created here, idempotently, the first time each database
 * handle is used, rather than as a schema top-up in `infra.ts`: that file is at
 * its file-size ceiling (the `agent-request-records.ts` pattern).
 */
import { isManagedBotId } from '@overdeck/contracts';

import type { SqliteDatabase } from '../database/driver.js';
import { getOverdeckDatabase } from './infra.js';
import { managedBotDispatchStatus } from './managed-bot-records.js';

export type BotTaskStatus = 'queued' | 'claimed' | 'done' | 'failed' | 'expired';
export type BotTaskEndedStatus = 'done' | 'failed' | 'expired';
export type BotTaskSenderKind = 'agent' | 'conversation' | 'operator';
/**
 * `queued`: the agent message door wrote the message to the agent's mail (or
 * into a subagent, or injected it without a confirmed turn); it is not retried,
 * so the sender never gets the same report twice.
 */
export type BotTaskDeliveryState = 'pending' | 'delivered' | 'queued' | 'held' | 'failed' | 'none';

/** A held delivery is retried when its last attempt is at least this old (D-13). */
export const BOT_TASK_HELD_RETRY_INTERVAL_MS = 60_000;
/** A held delivery is retried only while its report (or expiry) is younger than this (D-13). */
export const BOT_TASK_HELD_RETRY_WINDOW_MS = 24 * 60 * 60 * 1000;

/** One file of a task as stored: the shown name and size, never a token. */
export interface BotTaskFileRecord {
  taskId: string;
  index: number;
  name: string;
  bytes: number;
}

/** The task fields written at send time. */
export interface NewBotTask {
  id: string;
  botClientId: string;
  botName: string;
  senderKind: BotTaskSenderKind;
  senderId: string | null;
  senderLabel: string;
  text: string;
  createdAtMs: number;
  expiresAtMs: number;
  deliveryState: BotTaskDeliveryState;
}

/** One stored task with its files, ordered by index. */
export interface BotTaskRecord extends NewBotTask {
  status: BotTaskStatus;
  claimedAtMs: number | null;
  reportedAtMs: number | null;
  reportText: string | null;
  reportLinks: string[] | null;
  reportReason: string | null;
  deliveryError: string | null;
  deliveryAttemptAtMs: number | null;
  files: BotTaskFileRecord[];
}

export interface BotTaskListFilter {
  botClientId?: string;
  senderKind?: BotTaskSenderKind;
  senderId?: string;
  status?: BotTaskStatus;
  limit: number;
}

/** The D-7 limits `insertBotTask` re-checks inside its transaction, so parallel sends cannot pass them together. */
export interface BotTaskInsertLimits {
  maxLiveForBot: number;
  maxLiveBytes: number;
}

export type BotTaskInsertOutcome = 'inserted' | 'inbox-full' | 'storage-full' | 'bot-unavailable';

/** `claimBotTask`'s answer (D-12). `unknown` covers a task of another client. */
export type BotTaskClaimOutcome = 'claimed' | 'reclaimed' | 'unknown' | { ended: BotTaskEndedStatus };
/** `reportBotTask`'s answer (D-12): the claim union with `reported` as the success member. */
export type BotTaskReportOutcome = 'reported' | 'unknown' | { ended: BotTaskEndedStatus };

export type BotTaskReport =
  | { status: 'done'; text: string | null; links: readonly string[] }
  | { status: 'failed'; reason: string };

interface BotTaskRow {
  id: string;
  bot_client_id: string;
  bot_name: string;
  sender_kind: BotTaskSenderKind;
  sender_id: string | null;
  sender_label: string;
  text: string;
  status: BotTaskStatus;
  created_at: number;
  expires_at: number;
  claimed_at: number | null;
  reported_at: number | null;
  report_text: string | null;
  report_links: string | null;
  report_reason: string | null;
  delivery_state: BotTaskDeliveryState;
  delivery_error: string | null;
  delivery_attempt_at: number | null;
}

interface BotTaskFileRow {
  task_id: string;
  idx: number;
  name: string;
  bytes: number;
}

const CREATE_TABLES = [
  'CREATE TABLE IF NOT EXISTS `bot_tasks` (`id` text PRIMARY KEY NOT NULL, `bot_client_id` text NOT NULL, `bot_name` text NOT NULL, `sender_kind` text NOT NULL, `sender_id` text, `sender_label` text NOT NULL, `text` text NOT NULL, `status` text NOT NULL, `created_at` integer NOT NULL, `expires_at` integer NOT NULL, `claimed_at` integer, `reported_at` integer, `report_text` text, `report_links` text, `report_reason` text, `delivery_state` text NOT NULL, `delivery_error` text, `delivery_attempt_at` integer)',
  'CREATE INDEX IF NOT EXISTS `bot_tasks_bot_status` ON `bot_tasks` (`bot_client_id`, `status`)',
  'CREATE TABLE IF NOT EXISTS `bot_task_files` (`task_id` text NOT NULL, `idx` integer NOT NULL, `name` text NOT NULL, `bytes` integer NOT NULL, `token_hash` text, PRIMARY KEY (`task_id`, `idx`))',
  'CREATE UNIQUE INDEX IF NOT EXISTS `bot_task_files_token` ON `bot_task_files` (`token_hash`)',
].join(';\n');

const LIVE = "('queued', 'claimed')";

const tableReady = new WeakSet<SqliteDatabase>();

/**
 * The database at call time (a test's `OVERDECK_HOME` switch is honoured), with
 * the tables created. A failed creation throws to the caller and leaves the
 * handle unmarked, so the next call tries again.
 */
function database(): SqliteDatabase {
  const db = getOverdeckDatabase();
  if (!tableReady.has(db)) {
    db.exec(CREATE_TABLES);
    tableReady.add(db);
  }
  return db;
}

function parseLinks(raw: string | null): string[] | null {
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((link): link is string => typeof link === 'string') : [];
  } catch {
    return [];
  }
}

function fromRow(row: BotTaskRow, files: BotTaskFileRecord[]): BotTaskRecord {
  return {
    id: row.id,
    botClientId: row.bot_client_id,
    botName: row.bot_name,
    senderKind: row.sender_kind,
    senderId: row.sender_id,
    senderLabel: row.sender_label,
    text: row.text,
    status: row.status,
    createdAtMs: row.created_at,
    expiresAtMs: row.expires_at,
    claimedAtMs: row.claimed_at,
    reportedAtMs: row.reported_at,
    reportText: row.report_text,
    reportLinks: parseLinks(row.report_links),
    reportReason: row.report_reason,
    deliveryState: row.delivery_state,
    deliveryError: row.delivery_error,
    deliveryAttemptAtMs: row.delivery_attempt_at,
    files,
  };
}

function fileFromRow(row: BotTaskFileRow): BotTaskFileRecord {
  return { taskId: row.task_id, index: row.idx, name: row.name, bytes: row.bytes };
}

/** The rows with their files, read with one file query. */
function withFiles(db: SqliteDatabase, rows: BotTaskRow[]): BotTaskRecord[] {
  if (rows.length === 0) return [];
  const fileRows = db.prepare(
    `SELECT task_id, idx, name, bytes FROM bot_task_files WHERE task_id IN (${rows.map(() => '?').join(', ')}) ORDER BY task_id, idx`,
  ).all<BotTaskFileRow>(...rows.map((row) => row.id));
  const byTask = new Map<string, BotTaskFileRecord[]>();
  for (const fileRow of fileRows) {
    const list = byTask.get(fileRow.task_id) ?? [];
    list.push(fileFromRow(fileRow));
    byTask.set(fileRow.task_id, list);
  }
  return rows.map((row) => fromRow(row, byTask.get(row.id) ?? []));
}

function selectTask(db: SqliteDatabase, id: string): BotTaskRow | undefined {
  return db.prepare('SELECT * FROM bot_tasks WHERE id = ?').get<BotTaskRow>(id);
}

function clearTokenHashes(db: SqliteDatabase, taskId: string): void {
  db.prepare('UPDATE bot_task_files SET token_hash = NULL WHERE task_id = ?').run(taskId);
}

/**
 * Why a conditional update on a task of `botClientId` changed nothing: another
 * client's (or a missing) task is `unknown`, an ended task is `ended`, and a
 * live task past its expiry is `expired` (the sweep marks it next).
 */
function notChanged(row: BotTaskRow | undefined, botClientId: string, nowMs: number): 'unknown' | 'live' | { ended: BotTaskEndedStatus } {
  if (!row || row.bot_client_id !== botClientId) return 'unknown';
  if (row.status === 'done' || row.status === 'failed' || row.status === 'expired') return { ended: row.status };
  if (nowMs >= row.expires_at) return { ended: 'expired' };
  return 'live';
}

/**
 * Inserts a `queued` task and its files. With `limits`, the open-task count for
 * the bot and the open snapshot total are checked in the same transaction, and a
 * task that would pass either is not inserted. A managed bot (PAN-8186) gets a
 * task only while it is active: the check is in the transaction, so a pause or
 * an archive that commits first always wins.
 */
export function insertBotTask(
  task: NewBotTask,
  files: readonly Omit<BotTaskFileRecord, 'taskId'>[],
  limits?: BotTaskInsertLimits,
): BotTaskInsertOutcome {
  const db = database();
  return db.transaction((): BotTaskInsertOutcome => {
    if (isManagedBotId(task.botClientId) && managedBotDispatchStatus(task.botClientId) !== 'active') return 'bot-unavailable';
    if (limits) {
      if (countLiveForBot(task.botClientId) >= limits.maxLiveForBot) return 'inbox-full';
      const bytes = files.reduce((sum, file) => sum + file.bytes, 0);
      if (liveSnapshotBytes() + bytes > limits.maxLiveBytes) return 'storage-full';
    }
    db.prepare(`
      INSERT INTO bot_tasks (
        id, bot_client_id, bot_name, sender_kind, sender_id, sender_label, text, status,
        created_at, expires_at, claimed_at, reported_at, report_text, report_links, report_reason,
        delivery_state, delivery_error, delivery_attempt_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, NULL, NULL, NULL, NULL, NULL, ?, NULL, NULL)
    `).run(
      task.id,
      task.botClientId,
      task.botName,
      task.senderKind,
      task.senderId,
      task.senderLabel,
      task.text,
      task.createdAtMs,
      task.expiresAtMs,
      task.deliveryState,
    );
    const insertFile = db.prepare('INSERT INTO bot_task_files (task_id, idx, name, bytes, token_hash) VALUES (?, ?, ?, ?, NULL)');
    for (const file of files) insertFile.run(task.id, file.index, file.name, file.bytes);
    return 'inserted';
  })();
}

export function getBotTask(id: string): BotTaskRecord | null {
  const db = database();
  const row = selectTask(db, id);
  return row ? withFiles(db, [row])[0] ?? null : null;
}

/** Tasks newest first, at most `filter.limit`. */
export function listBotTasks(filter: BotTaskListFilter): BotTaskRecord[] {
  const db = database();
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (filter.botClientId !== undefined) { where.push('bot_client_id = ?'); params.push(filter.botClientId); }
  if (filter.senderKind !== undefined) { where.push('sender_kind = ?'); params.push(filter.senderKind); }
  if (filter.senderId !== undefined) { where.push('sender_id = ?'); params.push(filter.senderId); }
  if (filter.status !== undefined) { where.push('status = ?'); params.push(filter.status); }
  const rows = db.prepare(`
    SELECT * FROM bot_tasks
    ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY created_at DESC, id DESC
    LIMIT ?
  `).all<BotTaskRow>(...params, filter.limit);
  return withFiles(db, rows);
}

/** The client's `queued` and `claimed` tasks that have not expired, oldest first. */
export function listInbox(botClientId: string, nowMs: number): BotTaskRecord[] {
  const db = database();
  const rows = db.prepare(`
    SELECT * FROM bot_tasks
    WHERE bot_client_id = ? AND status IN ${LIVE} AND expires_at > ?
    ORDER BY created_at ASC, id ASC
  `).all<BotTaskRow>(botClientId, nowMs);
  return withFiles(db, rows);
}

/**
 * Claims a task for its own client with one conditional update (D-12). A
 * second claim of the client's own unexpired `claimed` task is `reclaimed`.
 */
export function claimBotTask(id: string, botClientId: string, nowMs: number): BotTaskClaimOutcome {
  const db = database();
  return db.transaction((): BotTaskClaimOutcome => {
    const changed = db.prepare(`
      UPDATE bot_tasks SET status = 'claimed', claimed_at = ?
      WHERE id = ? AND bot_client_id = ? AND status = 'queued' AND expires_at > ?
    `).run(nowMs, id, botClientId, nowMs).changes;
    if (changed === 1) return 'claimed';
    const outcome = notChanged(selectTask(db, id), botClientId, nowMs);
    // A live task that the update did not claim is already `claimed`.
    return outcome === 'live' ? 'reclaimed' : outcome;
  })();
}

/**
 * Replaces the link token hash of each file of a `claimed` task: `hashes[i]`
 * belongs to file index `i`. A task that ended in the meantime keeps no hash.
 * Returns the number of files updated.
 */
export function setFileTokenHashes(taskId: string, hashes: readonly string[]): number {
  const db = database();
  return db.transaction((): number => {
    const update = db.prepare(`
      UPDATE bot_task_files SET token_hash = ?
      WHERE task_id = ? AND idx = ? AND EXISTS (SELECT 1 FROM bot_tasks WHERE id = ? AND status = 'claimed')
    `);
    let changed = 0;
    hashes.forEach((hash, index) => { changed += update.run(hash, taskId, index, taskId).changes; });
    return changed;
  })();
}

/** The task and file a link token hash belongs to, whatever the task's status. */
export function findFileByTokenHash(hash: string): { task: BotTaskRecord; file: BotTaskFileRecord } | null {
  const db = database();
  const fileRow = db.prepare('SELECT task_id, idx, name, bytes FROM bot_task_files WHERE token_hash = ?').get<BotTaskFileRow>(hash);
  if (!fileRow) return null;
  const task = getBotTask(fileRow.task_id);
  return task ? { task, file: fileFromRow(fileRow) } : null;
}

/**
 * Ends a live, unexpired task of `botClientId` with its report (D-12). A report
 * without a claim is recorded with `claimed_at = reported_at`. Every link token
 * hash of the task is cleared in the same transaction.
 */
export function reportBotTask(id: string, botClientId: string, nowMs: number, report: BotTaskReport): BotTaskReportOutcome {
  const db = database();
  return db.transaction((): BotTaskReportOutcome => {
    const changed = db.prepare(`
      UPDATE bot_tasks
      SET status = ?, reported_at = ?, claimed_at = COALESCE(claimed_at, ?),
          report_text = ?, report_links = ?, report_reason = ?
      WHERE id = ? AND bot_client_id = ? AND status IN ${LIVE} AND expires_at > ?
    `).run(
      report.status,
      nowMs,
      nowMs,
      report.status === 'done' ? report.text : null,
      report.status === 'done' ? JSON.stringify(report.links) : null,
      report.status === 'failed' ? report.reason : null,
      id,
      botClientId,
      nowMs,
    ).changes;
    if (changed === 1) {
      clearTokenHashes(db, id);
      return 'reported';
    }
    const outcome = notChanged(selectTask(db, id), botClientId, nowMs);
    // Unreachable in practice: a live task the update skipped would have matched it.
    return outcome === 'live' ? 'unknown' : outcome;
  })();
}

/**
 * Marks every `queued` or `claimed` task whose expiry has passed as `expired`,
 * clears its link token hashes, and returns the expired tasks.
 */
export function expireDue(nowMs: number): BotTaskRecord[] {
  const db = database();
  const selectDue = db.prepare(`SELECT * FROM bot_tasks WHERE status IN ${LIVE} AND expires_at <= ?`);
  // Every bot task route calls this, and usually nothing is due: answer without the write lock (PAN-7044).
  if (!selectDue.get(nowMs)) return [];
  return db.transaction((): BotTaskRecord[] => {
    const due = selectDue.all<BotTaskRow>(nowMs);
    if (due.length === 0) return [];
    const expire = db.prepare("UPDATE bot_tasks SET status = 'expired' WHERE id = ?");
    for (const row of due) {
      expire.run(row.id);
      clearTokenHashes(db, row.id);
    }
    return withFiles(db, due.map((row) => ({ ...row, status: 'expired' as const })));
  })();
}

export function setDelivery(id: string, state: BotTaskDeliveryState, error: string | null, attemptAtMs: number | null): void {
  database().prepare(`
    UPDATE bot_tasks SET delivery_state = ?, delivery_error = ?, delivery_attempt_at = ? WHERE id = ?
  `).run(state, error, attemptAtMs, id);
}

/**
 * Held deliveries due a retry (D-13): last attempt at least
 * `BOT_TASK_HELD_RETRY_INTERVAL_MS` ago, and the report (or, for an expiry
 * notice, the expiry) younger than `BOT_TASK_HELD_RETRY_WINDOW_MS`.
 */
export function listHeldDeliveries(nowMs: number): BotTaskRecord[] {
  const db = database();
  const rows = db.prepare(`
    SELECT * FROM bot_tasks
    WHERE delivery_state = 'held'
      AND COALESCE(delivery_attempt_at, 0) <= ?
      AND COALESCE(reported_at, expires_at) > ?
    ORDER BY created_at ASC, id ASC
  `).all<BotTaskRow>(nowMs - BOT_TASK_HELD_RETRY_INTERVAL_MS, nowMs - BOT_TASK_HELD_RETRY_WINDOW_MS);
  return withFiles(db, rows);
}

/** Expired tasks whose sender has not been told yet (`delivery_state = 'pending'`), oldest first. */
export function listPendingExpiryNotices(): BotTaskRecord[] {
  const db = database();
  const rows = db.prepare(`
    SELECT * FROM bot_tasks WHERE status = 'expired' AND delivery_state = 'pending' ORDER BY expires_at ASC, id ASC
  `).all<BotTaskRow>();
  return withFiles(db, rows);
}

/** Total bytes of the files of every `queued` or `claimed` task (D-7). */
export function liveSnapshotBytes(): number {
  const row = database().prepare(`
    SELECT COALESCE(SUM(f.bytes), 0) AS total
    FROM bot_task_files f JOIN bot_tasks t ON t.id = f.task_id
    WHERE t.status IN ${LIVE}
  `).get<{ total: number }>();
  return row?.total ?? 0;
}

/** Number of the client's `queued` or `claimed` tasks (D-7 inbox limit). */
export function countLiveForBot(botClientId: string): number {
  const row = database().prepare(`
    SELECT COUNT(*) AS count FROM bot_tasks WHERE bot_client_id = ? AND status IN ${LIVE}
  `).get<{ count: number }>(botClientId);
  return row?.count ?? 0;
}
