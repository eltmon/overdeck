/**
 * PAN-8190: what the managed bots promised to do, in `overdeck.db` (docs/managed-bots/items.md). This is the only module
 * that writes these tables (a project key rename also updates `managed_bot_items`, see `project-key-rename.ts`).
 *
 * - `managed_bot_items`: one row for each item, with links to a chat, a thread, an issue and a pull request at one commit.
 *   What becomes of those is never copied here.
 * - `managed_bot_item_links`: its workers and its evidence. `managed_bot_item_destinations`: who else reads its summary.
 * - `managed_bot_item_notices`: what a bot still has to be told. It is written in the transaction of the change it is about, and
 *   settled in the transaction that puts it into a chat (`services/managed-bots/items-resume.ts`), so none is lost or told twice.
 * - `managed_bot_item_history`: every change, in order. Two triggers make the database refuse to alter or delete a line.
 *
 * An event from outside makes one item for each person at a bot; a unique index holds that, so a repeat after a restart
 * finds the same one. Every change is one transaction: it answers a repeated operation id with the stored item, compares the
 * version the caller looked at, and writes the row together with its line of history.
 *
 * Who may do any of this is decided in `services/managed-bots/items-commitments.ts` and `items-resume.ts`.
 */
import { createHash, randomBytes } from 'node:crypto';

import type { ManagedBotItemEvent, ManagedBotItemState, ManagedBotItemThreadDoor, ManagedBotItemWait, ManagedBotPrincipal, ManagedBotPrincipalKind } from '@overdeck/contracts';
import { MANAGED_BOT_ITEM_MAX_LINKS, MANAGED_BOT_ITEM_MAX_OPEN } from '@overdeck/contracts';

import type { SqliteDatabase } from '../database/driver.js';
import { claimAgentQuestion, endAgentQuestion, markAgentQuestionReceived } from './agent-question-records.js';
import { managedBotAuthorityDatabase } from './managed-bot-authority-records.js';
import type { ManagedBotOperation } from './managed-bot-records.js';

export interface ManagedBotItemRecord {
  readonly id: string;
  /** The bot that made the promise. It stays the same when somebody else takes the item over. */
  readonly botId: string;
  readonly hostId: string;
  readonly title: string;
  readonly state: ManagedBotItemState;
  readonly version: number;
  readonly urgent: boolean;
  readonly dueAtMs: number | null;
  readonly projectKey: string | null;
  readonly owner: ManagedBotPrincipal;
  readonly installation: string;
  readonly source: string;
  /** The bot that has to go on with it; null when the operator has to. */
  readonly assigneeBotId: string | null;
  /** The chat it came from. */
  readonly chatId: string | null;
  /** The job that filed it, when a bot did so outside a chat. */
  readonly jobId: string | null;
  readonly thread: { readonly door: ManagedBotItemThreadDoor; readonly key: string } | null;
  readonly event: string | null;
  readonly issueId: string | null;
  readonly pullRequest: ManagedBotItemPullRequestRef | null;
  /** `seen`: how the source looked when the wait began, so that only news wakes the item. */
  readonly wait: (ManagedBotItemWait & { readonly seen: string | null }) | null;
  /** The record that decides it: an `agent_questions` row, or a step in `managed_bot_effects`. */
  readonly decision: { readonly kind: 'question' | 'effect'; readonly id: string } | null;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export interface ManagedBotItemPullRequestRef {
  readonly host: string;
  readonly repository: string;
  readonly number: number;
  readonly url: string;
  readonly head: string;
}

export type NewManagedBotItem = Omit<ManagedBotItemRecord, 'state' | 'version' | 'assigneeBotId' | 'wait' | 'decision' | 'createdAtMs' | 'updatedAtMs'> & { readonly hostIsLocal: boolean };

/** The fields a change can replace. */
export type ManagedBotItemPatch = Partial<Pick<ManagedBotItemRecord, 'title' | 'urgent' | 'dueAtMs' | 'issueId' | 'pullRequest' | 'state' | 'wait' | 'decision' | 'assigneeBotId'>>;

/** Nobody in particular: a time that came, a check that finished. */
const OVERDECK = { kind: 'overdeck', id: 'overdeck', label: 'Overdeck' } as const;
export const OVERDECK_ITEM_ACTOR: ManagedBotItemActor = { principal: OVERDECK, botId: null };

export interface ManagedBotItemActor {
  readonly principal: ManagedBotPrincipal | typeof OVERDECK;
  /** The bot whose session did it, for the person `principal`; null for a person. */
  readonly botId: string | null;
}

export interface ManagedBotItemStep {
  readonly action: string;
  readonly patch?: ManagedBotItemPatch;
  /** A comment or a reason. */
  readonly text?: string | null;
  /** What the bot that has the item now is told about it. */
  readonly notice?: string;
}

export interface ManagedBotItemNotice {
  readonly id: string;
  readonly itemId: string;
  readonly botId: string;
  readonly text: string;
  /** Why it could not be told yet. */
  readonly code: string | null;
}

export type ManagedBotItemOutcome<Refusal = never> =
  | { readonly kind: 'saved'; readonly item: ManagedBotItemRecord; readonly replayed: boolean }
  | { readonly kind: 'operation-reused' | 'unknown' | 'too-many' }
  | { readonly kind: 'stale'; readonly version: number }
  | { readonly kind: 'refused'; readonly refusal: Refusal };

export type ManagedBotItemLinkKind = 'worker' | 'evidence';

interface ItemRow {
  id: string;
  bot_id: string;
  host_id: string;
  title: string;
  state: ManagedBotItemState;
  version: number;
  urgent: number;
  due_at: number | null;
  project_key: string | null;
  owner_kind: ManagedBotPrincipalKind;
  owner_id: string;
  owner_label: string;
  installation: string;
  source: string;
  assignee_bot_id: string | null;
  chat_id: string | null;
  job_id: string | null;
  thread_door: ManagedBotItemThreadDoor | null;
  thread_key: string | null;
  source_event: string | null;
  issue_id: string | null;
  pull_request: string | null;
  wait: string | null;
  decision_kind: 'question' | 'effect' | null;
  decision_id: string | null;
  created_at: number;
  updated_at: number;
}

interface HistoryRow {
  seq: number;
  item_id: string;
  version: number;
  action: string;
  from_state: ManagedBotItemState | null;
  to_state: ManagedBotItemState;
  actor_label: string;
  actor_bot_id: string | null;
  text: string | null;
  fingerprint: string;
  at: number;
}

const CREATE_TABLES = [
  'CREATE TABLE IF NOT EXISTS `managed_bot_items` (`id` text PRIMARY KEY NOT NULL, `bot_id` text NOT NULL, `host_id` text NOT NULL, `host_local` integer NOT NULL, `title` text NOT NULL, `state` text NOT NULL, `version` integer NOT NULL, `urgent` integer NOT NULL, `due_at` integer, `project_key` text, `owner_kind` text NOT NULL, `owner_id` text NOT NULL, `owner_label` text NOT NULL, `installation` text NOT NULL, `source` text NOT NULL, `assignee_bot_id` text, `chat_id` text, `job_id` text, `thread_door` text, `thread_key` text, `source_event` text, `issue_id` text, `pull_request` text, `wait` text, `decision_kind` text, `decision_id` text, `created_at` integer NOT NULL, `updated_at` integer NOT NULL)',
  'CREATE UNIQUE INDEX IF NOT EXISTS `managed_bot_items_event` ON `managed_bot_items` (`host_id`, `bot_id`, `owner_kind`, `owner_id`, `source_event`) WHERE `source_event` IS NOT NULL',
  // One question or step belongs to one item.
  'CREATE UNIQUE INDEX IF NOT EXISTS `managed_bot_items_decision` ON `managed_bot_items` (`decision_id`) WHERE `decision_id` IS NOT NULL',
  'CREATE TABLE IF NOT EXISTS `managed_bot_item_notices` (`seq` integer PRIMARY KEY AUTOINCREMENT NOT NULL, `id` text NOT NULL UNIQUE, `item_id` text NOT NULL, `bot_id` text NOT NULL, `text` text NOT NULL, `code` text, `created_at` integer NOT NULL, `settled_at` integer)',
  'CREATE INDEX IF NOT EXISTS `managed_bot_item_notices_open` ON `managed_bot_item_notices` (`seq`) WHERE `settled_at` IS NULL',
  'CREATE INDEX IF NOT EXISTS `managed_bot_items_state` ON `managed_bot_items` (`state`, `updated_at`)',
  'CREATE TABLE IF NOT EXISTS `managed_bot_item_links` (`item_id` text NOT NULL, `kind` text NOT NULL, `ref` text NOT NULL, `at` integer NOT NULL, PRIMARY KEY (`item_id`, `kind`, `ref`))',
  'CREATE TABLE IF NOT EXISTS `managed_bot_item_destinations` (`item_id` text NOT NULL, `kind` text NOT NULL, `id` text NOT NULL, `label` text NOT NULL, `summary` text NOT NULL, `at` integer NOT NULL, PRIMARY KEY (`item_id`, `kind`, `id`))',
  'CREATE INDEX IF NOT EXISTS `managed_bot_item_destinations_who` ON `managed_bot_item_destinations` (`kind`, `id`)',
  'CREATE TABLE IF NOT EXISTS `managed_bot_item_history` (`seq` integer PRIMARY KEY AUTOINCREMENT NOT NULL, `item_id` text NOT NULL, `version` integer NOT NULL, `action` text NOT NULL, `from_state` text, `to_state` text NOT NULL, `actor_kind` text NOT NULL, `actor_id` text NOT NULL, `actor_label` text NOT NULL, `actor_bot_id` text, `text` text, `host_id` text NOT NULL, `bot_id` text NOT NULL, `operation_id` text NOT NULL, `fingerprint` text NOT NULL, `at` integer NOT NULL, UNIQUE (`host_id`, `bot_id`, `operation_id`))',
  'CREATE INDEX IF NOT EXISTS `managed_bot_item_history_item` ON `managed_bot_item_history` (`item_id`, `seq`)',
  "CREATE TRIGGER IF NOT EXISTS `managed_bot_item_history_no_update` BEFORE UPDATE ON `managed_bot_item_history` BEGIN SELECT RAISE(ABORT, 'managed_bot_item_history is append-only'); END",
  "CREATE TRIGGER IF NOT EXISTS `managed_bot_item_history_no_delete` BEFORE DELETE ON `managed_bot_item_history` BEGIN SELECT RAISE(ABORT, 'managed_bot_item_history is append-only'); END",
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

const itemFromRow = (row: ItemRow): ManagedBotItemRecord => ({
  id: row.id, botId: row.bot_id, hostId: row.host_id, title: row.title, state: row.state, version: row.version, urgent: row.urgent === 1, dueAtMs: row.due_at,
  projectKey: row.project_key, owner: { kind: row.owner_kind, id: row.owner_id, label: row.owner_label }, installation: row.installation, source: row.source,
  assigneeBotId: row.assignee_bot_id, chatId: row.chat_id, jobId: row.job_id,
  thread: row.thread_door === null || row.thread_key === null ? null : { door: row.thread_door, key: row.thread_key },
  event: row.source_event, issueId: row.issue_id, pullRequest: row.pull_request === null ? null : JSON.parse(row.pull_request) as ManagedBotItemPullRequestRef,
  wait: row.wait === null ? null : JSON.parse(row.wait) as ManagedBotItemRecord['wait'],
  decision: row.decision_kind === null || row.decision_id === null ? null : { kind: row.decision_kind, id: row.decision_id },
  createdAtMs: row.created_at, updatedAtMs: row.updated_at,
});

export function getManagedBotItem(id: string): ManagedBotItemRecord | null {
  const row = database().prepare('SELECT * FROM managed_bot_items WHERE id = ?').get<ItemRow>(id);
  return row ? itemFromRow(row) : null;
}

const OPEN_FIRST = "state IN ('done', 'canceled'), updated_at DESC, id";

/** The items of this person and those that report to them; all of them for null. Open ones first, then the last changed. */
export function listManagedBotItems(who: Pick<ManagedBotPrincipal, 'kind' | 'id'> | null, limit: number): ManagedBotItemRecord[] {
  const db = database();
  const rows = who === null
    ? db.prepare(`SELECT * FROM managed_bot_items ORDER BY ${OPEN_FIRST} LIMIT ?`).all<ItemRow>(limit)
    : db.prepare(`
        SELECT * FROM managed_bot_items WHERE (owner_kind = ? AND owner_id = ?) OR id IN (SELECT item_id FROM managed_bot_item_destinations WHERE kind = ? AND id = ?)
        ORDER BY ${OPEN_FIRST} LIMIT ?
      `).all<ItemRow>(who.kind, who.id, who.kind, who.id, limit);
  return rows.map(itemFromRow);
}

/** The items a session of a bot works on: those its own job filed, those of its chat, and the one its chat is about. */
export function listManagedBotItemsOfJob(botId: string, jobId: string, chatId: string | null, itemId: string | null, limit: number): ManagedBotItemRecord[] {
  return database().prepare(`SELECT * FROM managed_bot_items WHERE assignee_bot_id = ? AND (job_id = ? OR chat_id = ? OR id = ?) ORDER BY ${OPEN_FIRST} LIMIT ?`)
    .all<ItemRow>(botId, jobId, chatId, itemId, limit).map(itemFromRow);
}

/** The items that wait for something, or for a decision. */
export function listStandingManagedBotItems(): ManagedBotItemRecord[] {
  return database().prepare("SELECT * FROM managed_bot_items WHERE state = 'waiting' OR (decision_id IS NOT NULL AND state = 'needs-you') ORDER BY updated_at, id").all<ItemRow>().map(itemFromRow);
}

/** The items somebody handed to the operator, without a question or a step that has a card of its own. */
export function listManagedBotItemsOfOperator(): ManagedBotItemRecord[] {
  return database().prepare("SELECT * FROM managed_bot_items WHERE state = 'needs-you' AND decision_id IS NULL ORDER BY updated_at, id").all<ItemRow>().map(itemFromRow);
}

export function managedBotItemOfDecision(id: string): ManagedBotItemRecord | null {
  const row = database().prepare('SELECT * FROM managed_bot_items WHERE decision_id = ?').get<ItemRow>(id);
  return row ? itemFromRow(row) : null;
}

/** What a bot still has to be told, oldest first. */
export function listOpenManagedBotItemNotices(): ManagedBotItemNotice[] {
  return database().prepare('SELECT id, item_id, bot_id, text, code FROM managed_bot_item_notices WHERE settled_at IS NULL ORDER BY seq')
    .all<{ id: string; item_id: string; bot_id: string; text: string; code: string | null }>().map(({ id, item_id, bot_id, text, code }) => ({ id, itemId: item_id, botId: bot_id, text, code }));
}

/** It is over: told, or for nobody any more. */
export function settleManagedBotItemNotice(id: string, nowMs: number): void {
  database().prepare('UPDATE managed_bot_item_notices SET settled_at = ?, code = NULL WHERE id = ?').run(nowMs, id);
}

export function holdManagedBotItemNotice(id: string, code: string): void {
  database().prepare('UPDATE managed_bot_item_notices SET code = ? WHERE id = ? AND settled_at IS NULL').run(code, id);
}

/** Why the bot was not told the last news of this item yet; null when it was, or when that is only a matter of seconds. */
export function managedBotItemUndelivered(itemId: string): string | null {
  return database().prepare('SELECT code FROM managed_bot_item_notices WHERE item_id = ? AND settled_at IS NULL AND code IS NOT NULL ORDER BY seq LIMIT 1').get<{ code: string }>(itemId)?.code ?? null;
}

export function listManagedBotItemLinks(itemId: string, kind: ManagedBotItemLinkKind): string[] {
  return database().prepare('SELECT ref FROM managed_bot_item_links WHERE item_id = ? AND kind = ? ORDER BY at, rowid').all<{ ref: string }>(itemId, kind).map(({ ref }) => ref);
}

export function listManagedBotItemDestinations(itemId: string): { principal: ManagedBotPrincipal; summary: string }[] {
  return database().prepare('SELECT kind, id, label, summary FROM managed_bot_item_destinations WHERE item_id = ? ORDER BY at, rowid')
    .all<{ kind: ManagedBotPrincipalKind; id: string; label: string; summary: string }>(itemId).map(({ kind, id, label, summary }) => ({ principal: { kind, id, label }, summary }));
}

/** Newest first. A bot is named by `nameOf`. */
export function listManagedBotItemHistory(itemId: string, nameOf: (botId: string) => string): ManagedBotItemEvent[] {
  return database().prepare('SELECT * FROM managed_bot_item_history WHERE item_id = ? ORDER BY seq DESC').all<HistoryRow>(itemId).map((row) => ({
    seq: row.seq, version: row.version, action: row.action, from: row.from_state, to: row.to_state,
    by: row.actor_bot_id === null ? row.actor_label : nameOf(row.actor_bot_id), text: row.text, at: new Date(row.at).toISOString(),
  }));
}

function replayOf(db: SqliteDatabase, at: Pick<ManagedBotItemRecord, 'hostId' | 'botId'>, operation: ManagedBotOperation): ManagedBotItemOutcome | null {
  const earlier = db.prepare('SELECT item_id, fingerprint FROM managed_bot_item_history WHERE host_id = ? AND bot_id = ? AND operation_id = ?')
    .get<Pick<HistoryRow, 'item_id' | 'fingerprint'>>(at.hostId, at.botId, operation.id);
  if (!earlier) return null;
  return earlier.fingerprint === operation.fingerprint ? { kind: 'saved', item: getManagedBotItem(earlier.item_id)!, replayed: true } : { kind: 'operation-reused' };
}

function addHistory(db: SqliteDatabase, item: ManagedBotItemRecord, from: ManagedBotItemState | null, step: Pick<ManagedBotItemStep, 'action' | 'text'>, by: ManagedBotItemActor, operation: ManagedBotOperation, nowMs: number): void {
  db.prepare(`
    INSERT INTO managed_bot_item_history (item_id, version, action, from_state, to_state, actor_kind, actor_id, actor_label, actor_bot_id, text, host_id, bot_id, operation_id, fingerprint, at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    item.id, item.version, step.action, from, item.state, by.principal.kind, by.principal.id, by.principal.label, by.botId, step.text ?? null,
    item.hostId, item.botId, operation.id, operation.fingerprint, nowMs,
  );
}

/** Files an item. An event that has made one for this person at this bot finds that one again, whatever else is said now. */
export function insertManagedBotItem(item: NewManagedBotItem, by: ManagedBotItemActor, operation: ManagedBotOperation, nowMs: number): ManagedBotItemOutcome {
  const db = database();
  return db.transaction((): ManagedBotItemOutcome => {
    const replay = replayOf(db, item, operation);
    if (replay) return replay;
    if (item.event !== null) {
      const known = db.prepare('SELECT * FROM managed_bot_items WHERE host_id = ? AND bot_id = ? AND owner_kind = ? AND owner_id = ? AND source_event = ?')
        .get<ItemRow>(item.hostId, item.botId, item.owner.kind, item.owner.id, item.event);
      if (known) return { kind: 'saved', item: itemFromRow(known), replayed: true };
    }
    const open = db.prepare("SELECT COUNT(*) AS n FROM managed_bot_items WHERE bot_id = ? AND owner_kind = ? AND owner_id = ? AND state NOT IN ('done', 'canceled')").get<{ n: number }>(item.botId, item.owner.kind, item.owner.id)!.n;
    if (open >= MANAGED_BOT_ITEM_MAX_OPEN) return { kind: 'too-many' };
    db.prepare(`
      INSERT INTO managed_bot_items (
        id, bot_id, host_id, host_local, title, state, version, urgent, due_at, project_key, owner_kind, owner_id, owner_label, installation, source,
        assignee_bot_id, chat_id, job_id, thread_door, thread_key, source_event, issue_id, pull_request, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'planned', 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      item.id, item.botId, item.hostId, item.hostIsLocal ? 1 : 0, item.title, item.urgent ? 1 : 0, item.dueAtMs, item.projectKey,
      item.owner.kind, item.owner.id, item.owner.label, item.installation, item.source, item.botId, item.chatId, item.jobId,
      item.thread?.door ?? null, item.thread?.key ?? null, item.event, item.issueId, item.pullRequest === null ? null : JSON.stringify(item.pullRequest), nowMs, nowMs,
    );
    const saved = getManagedBotItem(item.id)!;
    addHistory(db, saved, null, { action: 'create' }, by, operation, nowMs);
    return { kind: 'saved', item: saved, replayed: false };
  })();
}

/**
 * One change. `version` is the one the caller looked at; null adds a line to the history only. `decide` runs in the
 * transaction on the item as it is then. What it answers with `refusal` is not written, and neither is anything else.
 */
export function changeManagedBotItem<Refusal = never>(
  id: string, version: number | null, by: ManagedBotItemActor, operation: ManagedBotOperation, nowMs: number,
  decide: (item: ManagedBotItemRecord) => ManagedBotItemStep | { readonly refusal: Refusal } | 'too-many',
): ManagedBotItemOutcome<Refusal> {
  const db = database();
  return db.transaction((): ManagedBotItemOutcome<Refusal> => {
    const before = getManagedBotItem(id);
    if (!before) return { kind: 'unknown' };
    const replay = replayOf(db, before, operation);
    if (replay) return replay as ManagedBotItemOutcome<Refusal>;
    if (version !== null && before.version !== version) return { kind: 'stale', version: before.version };
    const step = decide(before);
    if (step === 'too-many') return { kind: 'too-many' };
    if ('refusal' in step) return { kind: 'refused', refusal: step.refusal };
    if (version !== null) {
      const next = { ...before, ...step.patch };
      db.prepare('UPDATE managed_bot_items SET title = ?, state = ?, urgent = ?, due_at = ?, issue_id = ?, pull_request = ?, wait = ?, decision_kind = ?, decision_id = ?, assignee_bot_id = ?, version = version + 1, updated_at = ? WHERE id = ?')
        .run(next.title, next.state, next.urgent ? 1 : 0, next.dueAtMs, next.issueId, next.pullRequest === null ? null : JSON.stringify(next.pullRequest),
          next.wait === null ? null : JSON.stringify(next.wait), next.decision?.kind ?? null, next.decision?.id ?? null, next.assigneeBotId, nowMs, id);
    }
    const saved = getManagedBotItem(id)!;
    addHistory(db, saved, before.state, step, by, operation, nowMs);
    if (step.notice !== undefined && saved.assigneeBotId !== null) {
      db.prepare('INSERT INTO managed_bot_item_notices (id, item_id, bot_id, text, created_at) VALUES (?, ?, ?, ?, ?)').run(`mbi_note_${randomBytes(12).toString('hex')}`, id, saved.assigneeBotId, step.notice, nowMs);
    }
    return { kind: 'saved', item: saved, replayed: false };
  })();
}

/** What this operation did to the item already, or null. */
export const managedBotItemReplay = (item: ManagedBotItemRecord, operation: ManagedBotOperation): ManagedBotItemOutcome | null => replayOf(database(), item, operation);

/** Notes how the source of a wait looks now. That is no change of the item, so it has no version and no line in the history. */
export function setManagedBotItemSeen(id: string, version: number, wait: NonNullable<ManagedBotItemRecord['wait']>): void {
  database().prepare("UPDATE managed_bot_items SET wait = ? WHERE id = ? AND version = ? AND state = 'waiting'").run(JSON.stringify(wait), id, version);
}

/** Operation ids of Overdeck hold a colon, which nobody else may use, so that nobody can take one first. */
export const managedBotItemAnswerId = (questionId: string): string => `answer:${questionId}`;

/**
 * Takes the one answer a question of an item can get. The question is over, the item goes on and the bot has to be told, all
 * in one transaction, so it does not matter whether the agent that asked still runs. Null when no item hangs on the question;
 * `taken` when somebody was first.
 */
export function answerManagedBotItemQuestion(questionId: string, answer: string, notice: string, by: ManagedBotItemActor, nowMs: number): 'answered' | 'taken' | null {
  return database().transaction(() => {
    const item = managedBotItemOfDecision(questionId);
    if (!item) return null;
    if (!claimAgentQuestion(questionId, answer, nowMs)) return 'taken';
    markAgentQuestionReceived(questionId, nowMs);
    const operation = { id: managedBotItemAnswerId(questionId), fingerprint: createHash('sha256').update(answer).digest('hex') };
    const outcome = changeManagedBotItem(item.id, item.version, by, operation, nowMs, ({ assigneeBotId }) =>
      ({ action: 'answer', text: answer, patch: { state: assigneeBotId === null ? 'needs-you' : 'working', decision: null }, notice }));
    // Nothing is written then, so the question stays open.
    if (outcome.kind !== 'saved' || outcome.replayed) throw new Error(`the item ${item.id} did not take the answer: ${outcome.kind}`);
    return 'answered';
  })();
}

/** Whether this item got exactly this answer to that question, so that a retry is no second one. */
export function wasManagedBotItemAnswered(itemId: string, questionId: string, answer: string): boolean {
  return database().prepare('SELECT 1 FROM managed_bot_item_history WHERE item_id = ? AND operation_id = ? AND text = ?').get(itemId, managedBotItemAnswerId(questionId), answer) !== undefined;
}

/** Only inside `changeManagedBotItem`: nobody has to answer the question of an item that is over. */
export function endManagedBotItemQuestion({ decision }: Pick<ManagedBotItemRecord, 'decision'>, nowMs: number): void {
  if (decision?.kind === 'question') endAgentQuestion(decision.id, 'resolved', nowMs);
}

/** Only inside `changeManagedBotItem`. False when the item has all the links it can have. */
export function addManagedBotItemLink(itemId: string, kind: ManagedBotItemLinkKind, ref: string, nowMs: number): boolean {
  const known = listManagedBotItemLinks(itemId, kind);
  if (known.includes(ref)) return true;
  if (known.length >= MANAGED_BOT_ITEM_MAX_LINKS) return false;
  database().prepare('INSERT INTO managed_bot_item_links (item_id, kind, ref, at) VALUES (?, ?, ?, ?)').run(itemId, kind, ref, nowMs);
  return true;
}

/** Only inside `changeManagedBotItem`. A person who is there already gets the new summary. */
export function setManagedBotItemDestination(itemId: string, who: ManagedBotPrincipal, summary: string, nowMs: number): boolean {
  const known = listManagedBotItemDestinations(itemId);
  const isThere = known.some(({ principal }) => principal.kind === who.kind && principal.id === who.id);
  if (!isThere && known.length >= MANAGED_BOT_ITEM_MAX_LINKS) return false;
  database().prepare('INSERT INTO managed_bot_item_destinations (item_id, kind, id, label, summary, at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (item_id, kind, id) DO UPDATE SET label = excluded.label, summary = excluded.summary')
    .run(itemId, who.kind, who.id, who.label, summary, nowMs);
  return true;
}

/** Only inside `changeManagedBotItem`. */
export function removeManagedBotItemDestination(itemId: string, who: Pick<ManagedBotPrincipal, 'kind' | 'id'>): void {
  database().prepare('DELETE FROM managed_bot_item_destinations WHERE item_id = ? AND kind = ? AND id = ?').run(itemId, who.kind, who.id);
}
