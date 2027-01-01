/**
 * How many jobs one target does at once, and who waits for it (PAN-8212, FR-1), in `overdeck.db` (`delegation_queue`,
 * `delegation_limits`, `delegation_limit_history`). This is the only module that writes them. `queue-drain.ts` decides when.
 *
 * A target is known by its key, whatever name, project or caller a request comes with: the address of an external agent, or the
 * role `worker` of this computer. An external agent does one job at a time until the operator says otherwise. Local workers have
 * no limit until the operator sets one. Work from a linked computer passes `startWorker` here, so the limit of this computer holds for it.
 *
 * `admitQueue` takes a place or joins the line, in one transaction, just before the budget. So whoever waits holds a row here, its
 * brief and its worker id, and nothing else: no reservation, no credential, no worktree and no process. A row goes one way:
 *
 *     waiting -> leased -> active -> ended
 *
 * `leased` has a place and is being started, `active` was started. Both count against the limit. Local work without a limit has a
 * row too, so a limit that is set later knows what runs. `seq` is the order of the line and no clock can change it. A lower limit
 * stops nothing that runs.
 *
 * The row names its delegation (PAN-8211). Both change in the same transaction, so a log that says "waiting" has a place in the line.
 *
 * `cancelQueue` and a start have one winner. A waiting row is ended in one statement. A leased one can be canceled as long as the log has
 * not admitted it: the start then finds the delegation canceled, and starts nothing.
 *
 * Whoever stood in line and is never started has an `end_reason` until `queue-drain.ts` has written it as the report of that worker.
 *
 * Nothing here is a grant. A place in the line says only whose turn it is.
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';

import type { DelegationLimitChange, DelegationQueueTicket, TargetLoad } from '@overdeck/contracts';

import type { AccessTokenKind } from '../access-tokens.js';
import type { SqliteDatabase } from '../database/driver.js';
import { getOverdeckDatabase } from '../overdeck/infra.js';
import { getOverdeckDatabasePath } from '../overdeck/paths.js';
import { redactSensitiveText } from '../secret-redaction.js';
import type { A2aAgent } from './client-transport.js';
import { type CancelResult, ledgerLog } from './log-ledger.js';
import type { MatchAgain } from './match-guard.js';
import type { TagEditor } from './tags-catalog.js';

export const A2A_LIMIT_DEFAULT = 1;
export const QUEUE_LIMIT_MAX = 100;
export const QUEUE_WAIT_MINUTES_DEFAULT = 15;
export const QUEUE_WAIT_MINUTES_MAX = 24 * 60;
/** How long a row that is over stays, for whoever asks how it ended. */
const ENDED_KEPT_MS = 24 * 3_600_000;
const HISTORY_MAX = 50;
const MINUTE_MS = 60_000;

export type QueueKind = 'local' | 'a2a';

export interface QueueTarget {
  /** Who it is, whatever it is called. */
  readonly key: string;
  readonly kind: QueueKind;
  /** The name that people read. */
  readonly label: string;
}

export const LOCAL_WORKERS: QueueTarget = { key: 'role:worker', kind: 'local', label: 'the workers of this computer' };

/** Two registrations of the same address are one agent. */
export function a2aQueueTarget({ id, endpoint, tenant }: Pick<A2aAgent, 'id' | 'endpoint' | 'tenant'>): QueueTarget {
  return { key: `a2a:${new URL(endpoint).href.replace(/\/+$/, '')}${tenant ? `#${tenant}` : ''}`, kind: 'a2a', label: id };
}

export type QueueState = 'waiting' | 'leased' | 'active' | 'ended';

export interface QueueEntry {
  readonly seq: number;
  readonly workerId: string;
  readonly delegationId: string | null;
  readonly target: QueueTarget;
  readonly state: QueueState;
  /** What is started when its turn comes; null once it was started or is over. */
  readonly request: unknown;
  /** Whether it stood in the line. */
  readonly waited: boolean;
  /** The process that starts it. */
  readonly leasedBy: string | null;
  readonly queuedAt: number;
  readonly deadlineAt: number;
  readonly leasedAt: number | null;
  readonly endCode: string | null;
}

interface QueueRow {
  seq: number; worker_id: string; delegation_id: string | null; target: string; target_label: string; kind: QueueKind; request: string | null; state: QueueState;
  waited: number; leased_by: string | null; queued_at: number; deadline_at: number; leased_at: number | null; ended_at: number | null; end_code: string | null; end_reason: string | null;
}

const CREATE = [
  "CREATE TABLE IF NOT EXISTS `delegation_queue` (`seq` integer PRIMARY KEY AUTOINCREMENT NOT NULL, `worker_id` text NOT NULL UNIQUE, `delegation_id` text UNIQUE, `target` text NOT NULL, `target_label` text NOT NULL, `kind` text NOT NULL, `request` text, `state` text NOT NULL CHECK (`state` IN ('waiting', 'leased', 'active', 'ended')), `waited` integer NOT NULL, `leased_by` text, `queued_at` integer NOT NULL, `deadline_at` integer NOT NULL, `leased_at` integer, `ended_at` integer, `end_code` text, `end_reason` text)",
  'CREATE INDEX IF NOT EXISTS `delegation_queue_target_idx` ON `delegation_queue` (`target`, `state`, `seq`)',
  `CREATE TABLE IF NOT EXISTS \`delegation_limits\` (\`target\` text PRIMARY KEY NOT NULL, \`max_active\` integer CHECK (\`max_active\` BETWEEN 1 AND ${QUEUE_LIMIT_MAX}), \`wait_minutes\` integer NOT NULL CHECK (\`wait_minutes\` BETWEEN 1 AND ${QUEUE_WAIT_MINUTES_MAX}), \`revision\` integer NOT NULL)`,
  'CREATE TABLE IF NOT EXISTS `delegation_limit_history` (`seq` integer PRIMARY KEY AUTOINCREMENT NOT NULL, `at` integer NOT NULL, `target` text NOT NULL, `target_label` text NOT NULL, `revision` integer NOT NULL, `author` text NOT NULL, `max_active` integer, `wait_minutes` integer NOT NULL)',
].join(';\n');

const ready = new WeakSet<SqliteDatabase>();

export function queueDatabase(): SqliteDatabase {
  const db = getOverdeckDatabase();
  if (!ready.has(db)) {
    db.exec(CREATE);
    ready.add(db);
  }
  return db;
}

/** This process, to tell its own starts from those of one that ended. */
export const QUEUE_PROCESS = `${process.pid}:${randomUUID()}`;

const listeners = new Set<(targetKey: string) => void>();

/** Called in this process when a place may have become free or the line has changed. */
export function onQueueChange(listener: (targetKey: string) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

const changed = (targetKey: string): void => listeners.forEach((listener) => listener(targetKey));

export interface QueueLimit {
  /** Null is any number. */
  readonly limit: number | null;
  readonly waitMinutes: number;
  /** 0 while nobody has changed it. */
  readonly revision: number;
  /** Whether the operator has chosen the number. */
  readonly isSet: boolean;
}

const standardOf = (kind: QueueKind): number | null => (kind === 'a2a' ? A2A_LIMIT_DEFAULT : null);

export function queueLimitOf({ key, kind }: Pick<QueueTarget, 'key' | 'kind'>): QueueLimit {
  const row = queueDatabase().prepare('SELECT max_active, wait_minutes, revision FROM delegation_limits WHERE target = ?').get<{ max_active: number | null; wait_minutes: number; revision: number }>(key);
  return {
    limit: row?.max_active ?? standardOf(kind),
    waitMinutes: row?.wait_minutes ?? QUEUE_WAIT_MINUTES_DEFAULT,
    revision: row?.revision ?? 0,
    isSet: (row?.max_active ?? null) !== null,
  };
}

export type QueueLimitErrorCode = 'not-allowed' | 'kept-elsewhere' | 'invalid-limit' | 'invalid-wait' | 'stale-revision';

/** A refusal whose text is safe to show. */
export class QueueLimitError extends Error {
  constructor(readonly code: QueueLimitErrorCode, message: string, /** For `stale-revision`: the revision of now. */ readonly revision?: number) {
    super(message);
    this.name = 'QueueLimitError';
  }
}

const isWhole = (value: unknown, max: number): value is number => Number.isInteger(value) && (value as number) >= 1 && (value as number) <= max;

function requireOperator(editor: TagEditor | null): asserts editor is TagEditor {
  if (!editor?.administers) throw new QueueLimitError('not-allowed', 'Only the operator can see who changed a limit, and change it, from their own sign-in.');
}

/** The operator in person sets the limit of a target. `limit: null` goes back to the default of its kind. `target` is null for one whose limit is not kept here. */
export function setQueueLimit(editor: TagEditor | null, target: QueueTarget | null, { limit, waitMinutes, revision }: { limit: unknown; waitMinutes: unknown; revision: unknown }, now: number = Date.now()): QueueLimit {
  requireOperator(editor);
  if (target === null) throw new QueueLimitError('kept-elsewhere', 'This computer does not keep the limit of this agent. A bot has its limit in its own settings, where it runs.');
  if (limit !== null && !isWhole(limit, QUEUE_LIMIT_MAX)) throw new QueueLimitError('invalid-limit', `The limit is a whole number from 1 to ${QUEUE_LIMIT_MAX}, or empty for the default.`);
  if (!isWhole(waitMinutes, QUEUE_WAIT_MINUTES_MAX)) throw new QueueLimitError('invalid-wait', `The longest wait is a whole number of minutes from 1 to ${QUEUE_WAIT_MINUTES_MAX}.`);
  const db = queueDatabase();
  const after = db.transaction((): QueueLimit => {
    const before = queueLimitOf(target);
    if (before.revision !== revision) throw new QueueLimitError('stale-revision', 'Somebody changed this limit since you opened it. Look at it again, then save.', before.revision);
    db.prepare('INSERT INTO delegation_limits (target, max_active, wait_minutes, revision) VALUES (?, ?, ?, ?) ON CONFLICT (target) DO UPDATE SET max_active = excluded.max_active, wait_minutes = excluded.wait_minutes, revision = excluded.revision')
      .run(target.key, limit, waitMinutes, before.revision + 1);
    db.prepare('INSERT INTO delegation_limit_history (at, target, target_label, revision, author, max_active, wait_minutes) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(now, target.key, target.label, before.revision + 1, editor.label, limit, waitMinutes);
    return queueLimitOf(target);
  })();
  changed(target.key);
  return after;
}

/** Newest first. It names authors, so it is for the operator only. */
export function queueLimitHistory(editor: TagEditor | null, target: QueueTarget | null): DelegationLimitChange[] {
  requireOperator(editor);
  if (target === null) return [];
  return queueDatabase().prepare('SELECT at, revision, author, max_active, wait_minutes FROM delegation_limit_history WHERE target = ? ORDER BY seq DESC LIMIT ?')
    .all<{ at: number; revision: number; author: string; max_active: number | null; wait_minutes: number }>(target.key, HISTORY_MAX)
    .map(({ at, revision, author, max_active, wait_minutes }) => ({ at: new Date(at).toISOString(), revision, author, limit: max_active, waitMinutes: wait_minutes }));
}

function entryOf(row: QueueRow): QueueEntry {
  return {
    seq: row.seq, workerId: row.worker_id, delegationId: row.delegation_id, target: { key: row.target, kind: row.kind, label: row.target_label }, state: row.state,
    request: row.request === null ? null : JSON.parse(row.request), waited: row.waited === 1, leasedBy: row.leased_by, queuedAt: row.queued_at, deadlineAt: row.deadline_at, leasedAt: row.leased_at, endCode: row.end_code,
  };
}

const runningAt = (key: string): number =>
  queueDatabase().prepare("SELECT COUNT(*) AS count FROM delegation_queue WHERE target = ? AND state IN ('leased', 'active')").get<{ count: number }>(key)!.count;

/** How busy a target is, for everybody who may see the target. */
export function queueLoadOf(target: QueueTarget): TargetLoad {
  const line = queueDatabase().prepare("SELECT COUNT(*) AS waiting, MIN(queued_at) AS since FROM delegation_queue WHERE target = ? AND state = 'waiting'").get<{ waiting: number; since: number | null }>(target.key)!;
  return { ...queueLimitOf(target), standard: standardOf(target.kind), active: runningAt(target.key), waiting: line.waiting, waitingSince: line.since === null ? null : new Date(line.since).toISOString() };
}

/** The place of a waiting entry now. */
function ticketOf({ seq, target, queuedAt, deadlineAt }: QueueEntry): DelegationQueueTicket {
  return {
    target: target.label, limit: queueLimitOf(target).limit, active: runningAt(target.key),
    position: queueDatabase().prepare("SELECT COUNT(*) + 1 AS position FROM delegation_queue WHERE target = ? AND state = 'waiting' AND seq < ?").get<{ position: number }>(target.key, seq)!.position,
    queuedAt: new Date(queuedAt).toISOString(), deadlineAt: new Date(deadlineAt).toISOString(),
  };
}

/** One line for whoever waits. */
export function ticketText({ target, limit, active, position, deadlineAt }: DelegationQueueTicket): string {
  const busy = limit === null ? 'it is its turn soon' : `${active} of ${limit} ${limit === 1 ? 'place is' : 'places are'} taken`;
  return `waits for ${target}: ${busy}, position ${position} in the line, until ${deadlineAt}. Nothing was started yet`;
}

export interface QueueRequest {
  readonly workerId: string;
  readonly delegationId: string | null;
  readonly target: QueueTarget;
  /** What `queue-drain.ts` needs to start it later. Plain data, and no secret of Overdeck. */
  readonly request: unknown;
  /** For a step of Overdeck that cannot wait, such as the members of a council. It counts, also above the limit. */
  readonly mustStart?: boolean;
}

/** What `queue-drain.ts` asks again when the turn of a job comes. A door fills it in from what it checked itself, and never from a body. */
export interface QueueRecheck {
  /** Which credential asked, by its id and never by its key; null for the operator's own. */
  readonly grant: QueueGrant | null;
  /** For a job that was matched by its capabilities (PAN-8208). */
  readonly match?: QueueMatch;
}

/** Written and read by `src/dashboard/server/queue-grant.ts`. */
export interface QueueGrant {
  readonly kind: AccessTokenKind;
  readonly tokenId: string;
  readonly agentId?: string;
  readonly agentKind?: 'agent' | 'conversation';
  readonly oauthClientId?: string;
  /** Who of a linked computer asked. */
  readonly actor?: 'operator' | { agentId: string };
}

export interface QueueMatch extends MatchAgain {
  readonly localOptions: readonly string[];
  readonly freshContext: boolean;
}

export type QueueAdmission = { readonly state: 'leased' } | { readonly state: 'waiting'; readonly ticket: DelegationQueueTicket };

/** Takes a place at the target, or the last position in its line. */
export function admitQueue({ workerId, delegationId, target, request, mustStart = false }: QueueRequest, now: number = Date.now()): QueueAdmission {
  const db = queueDatabase();
  return db.transaction((): QueueAdmission => {
    db.prepare("DELETE FROM delegation_queue WHERE state = 'ended' AND end_reason IS NULL AND ended_at < ?").run(now - ENDED_KEPT_MS);
    // A worker id is free again after a start that failed, and a request that comes again keeps its delegation.
    db.prepare("DELETE FROM delegation_queue WHERE worker_id = ? OR (delegation_id = ? AND state = 'ended')").run(workerId, delegationId);
    const { limit, waitMinutes } = queueLimitOf(target);
    const isLineEmpty = db.prepare("SELECT 1 FROM delegation_queue WHERE target = ? AND state = 'waiting' LIMIT 1").get(target.key) === undefined;
    const hasPlace = mustStart || limit === null || (isLineEmpty && runningAt(target.key) < limit);
    const { lastInsertRowid } = db.prepare(`
      INSERT INTO delegation_queue (worker_id, delegation_id, target, target_label, kind, request, state, waited, leased_by, queued_at, deadline_at, leased_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(workerId, delegationId, target.key, target.label, target.kind, hasPlace ? null : JSON.stringify(request), hasPlace ? 'leased' : 'waiting', hasPlace ? 0 : 1, hasPlace ? QUEUE_PROCESS : null,
      now, now + waitMinutes * MINUTE_MS, hasPlace ? now : null);
    if (hasPlace) return { state: 'leased' };
    const ticket = ticketOf(entryOf(db.prepare('SELECT * FROM delegation_queue WHERE seq = ?').get<QueueRow>(lastInsertRowid)!));
    ledgerLog.waits(delegationId, `${ticket.active} of ${limit} at work at ${target.label}, position ${ticket.position}`);
    return { state: 'waiting', ticket };
  })();
}

/** Gives the next free place of a target to the first in its line. Null when there is no place or nobody waits. */
export function claimNext(targetKey: string, now: number = Date.now()): QueueEntry | null {
  const db = queueDatabase();
  return db.transaction((): QueueEntry | null => {
    const first = db.prepare("SELECT * FROM delegation_queue WHERE target = ? AND state = 'waiting' AND deadline_at > ? ORDER BY seq LIMIT 1").get<QueueRow>(targetKey, now);
    if (!first) return null;
    const entry = entryOf(first);
    const { limit } = queueLimitOf(entry.target);
    if (limit !== null && runningAt(targetKey) >= limit) return null;
    db.prepare("UPDATE delegation_queue SET state = 'leased', leased_by = ?, leased_at = ? WHERE seq = ?").run(QUEUE_PROCESS, now, entry.seq);
    return { ...entry, state: 'leased', leasedBy: QUEUE_PROCESS, leasedAt: now };
  })();
}

/** The work was started. Its brief is not needed here any more. */
export function startedQueue(workerId: string): void {
  queueDatabase().prepare("UPDATE delegation_queue SET state = 'active', request = NULL WHERE worker_id = ? AND state = 'leased'").run(workerId);
}

/** Frees the place of work that is over. A second call changes nothing. Never throws: a report must not fail because of it. */
export function releaseQueue(workerId: string, code = 'ended', now: number = Date.now()): boolean {
  return quietEnd(workerId, ['leased', 'active'], code, now);
}

/** The start failed before anything ran, so the request leaves the line too. `reason` is for whoever waits for a worker that stood in it. */
export function abandonQueue(workerId: string, reason: string, now: number = Date.now()): void {
  // One that has just joined the line has a caller who gets the error.
  if (!quietEnd(workerId, ['waiting'], 'not-started', now)) quietEnd(workerId, ['leased'], 'not-started', now, reason);
}

function quietEnd(workerId: string, from: readonly QueueState[], code: string, now: number, reason: string | null = null): boolean {
  try {
    // A process that only reports, such as a worker's own command, must not create the database.
    if (!existsSync(getOverdeckDatabasePath())) return false;
    return end(workerId, from, code, now, reason);
  } catch (error) {
    // `queue-drain.ts` sees the report or the dead worker at its next look.
    console.warn(`[delegation-queue] could not free the place of ${workerId}: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

function end(workerId: string, from: readonly QueueState[], code: string, now: number, reason: string | null = null): boolean {
  const ended = queueDatabase().prepare(`
    UPDATE delegation_queue SET state = 'ended', request = NULL, ended_at = ?, end_code = ?, end_reason = CASE waited WHEN 1 THEN ? END
    WHERE worker_id = ? AND state IN (${from.map(() => '?').join(', ')}) RETURNING target
  `).get<{ target: string }>(now, code, reason && redactSensitiveText(reason), workerId, ...from);
  if (ended) changed(ended.target);
  return ended !== undefined;
}

/** Ends a job that stood in line or has just got its place, and was never started. Its row in the log gets the same reason. */
export function refuseQueue({ workerId, delegationId }: Pick<QueueEntry, 'workerId' | 'delegationId'>, code: string, reason: string, now: number = Date.now()): boolean {
  return queueDatabase().transaction((): boolean => {
    const ended = end(workerId, ['waiting', 'leased'], code, now, reason);
    if (ended) ledgerLog.refuse(delegationId, code, reason);
    return ended;
  })();
}

/** Ends everybody whose time in the line is over. */
export function expireQueue(now: number = Date.now()): void {
  const late = queueDatabase().prepare("SELECT * FROM delegation_queue WHERE state = 'waiting' AND deadline_at <= ?").all<QueueRow>(now).map(entryOf);
  for (const entry of late) {
    const { limit } = queueLimitOf(entry.target);
    const minutes = Math.round((entry.deadlineAt - entry.queuedAt) / MINUTE_MS);
    refuseQueue(entry, 'queue-timeout', `It waited ${minutes} minute${minutes === 1 ? '' : 's'} for ${entry.target.label}, which does ${limit ?? 'any number of'} job${limit === 1 ? '' : 's'} at once, and no place became free. Nothing was started or sent.`, now);
  }
}

/** `starting`: its turn has come, and nobody can say any more that it does not run. */
export type QueueCancel = 'canceled' | 'starting' | 'started' | 'ended' | 'unknown';

const canceledText = ({ target }: QueueEntry): string => `Canceled while it waited for ${target.label}. Nothing was started or sent.`;

/** Takes one job out of the line. The caller has checked whose it is. */
export function cancelQueue(workerId: string, now: number = Date.now()): QueueCancel {
  return queueDatabase().transaction((): QueueCancel => {
    const entry = queueEntryOf(workerId);
    if (entry === null) return 'unknown';
    if (entry.state === 'ended') return 'ended';
    if (entry.state === 'active') return 'started';
    const isCanceled = ledgerLog.cancelUnstarted(entry.delegationId);
    if (entry.state === 'leased') return isCanceled ? 'canceled' : 'starting';
    end(workerId, ['waiting'], 'canceled', now, canceledText(entry));
    return 'canceled';
  })();
}

/** Cancels a delegation in the log (PAN-8211) and, in the same step, its place in the line. */
export function cancelDelegation(id: string, revision: number, ownerId: string | null, now: number = Date.now()): CancelResult {
  const db = queueDatabase();
  return db.transaction((): CancelResult => {
    const result = ledgerLog.cancel(id, revision, ownerId);
    const row = result.kind === 'canceled' ? db.prepare("SELECT * FROM delegation_queue WHERE delegation_id = ? AND state = 'waiting'").get<QueueRow>(id) : undefined;
    if (row) end(row.worker_id, ['waiting'], 'canceled', now, canceledText(entryOf(row)));
    return result;
  })();
}

/** Gives the place back and keeps the position, for a start that did not begin. */
export function returnQueue(workerId: string): void {
  queueDatabase().prepare("UPDATE delegation_queue SET state = 'waiting', leased_by = NULL, leased_at = NULL WHERE worker_id = ? AND state = 'leased' AND request IS NOT NULL").run(workerId);
}

/** All that wait or run, first come first. */
export function openQueue(): QueueEntry[] {
  return queueDatabase().prepare("SELECT * FROM delegation_queue WHERE state <> 'ended' ORDER BY seq").all<QueueRow>().map(entryOf);
}

/** The jobs that were never started and whose worker has not said so yet. */
export function untoldEnds(): Array<{ workerId: string; reason: string }> {
  return queueDatabase().prepare('SELECT worker_id AS workerId, end_reason AS reason FROM delegation_queue WHERE end_reason IS NOT NULL ORDER BY seq').all<{ workerId: string; reason: string }>();
}

export function toldEnd(workerId: string): void {
  queueDatabase().prepare('UPDATE delegation_queue SET end_reason = NULL WHERE worker_id = ?').run(workerId);
}

export function queueEntryOf(workerId: string): QueueEntry | null {
  const row = queueDatabase().prepare('SELECT * FROM delegation_queue WHERE worker_id = ?').get<QueueRow>(workerId);
  return row ? entryOf(row) : null;
}

/** By its row in the delegation log, whatever became of it. */
export function queueEntryOfDelegation(delegationId: string): QueueEntry | null {
  const row = queueDatabase().prepare('SELECT * FROM delegation_queue WHERE delegation_id = ?').get<QueueRow>(delegationId);
  return row ? entryOf(row) : null;
}

/** What somebody who waits may read; null when it does not wait. */
export function queueTicketOf(workerId: string): DelegationQueueTicket | null {
  const entry = queueEntryOf(workerId);
  return entry?.state === 'waiting' ? ticketOf(entry) : null;
}

/** The same for whoever reads the log. */
export function queueTicketOfDelegation(delegationId: string): DelegationQueueTicket | null {
  const row = queueDatabase().prepare("SELECT * FROM delegation_queue WHERE delegation_id = ? AND state = 'waiting'").get<QueueRow>(delegationId);
  return row ? ticketOf(entryOf(row)) : null;
}
