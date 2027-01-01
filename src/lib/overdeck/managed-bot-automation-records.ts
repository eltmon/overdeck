/**
 * PAN-8192: the rules that give a managed bot work, and their runs, in `overdeck.db` (docs/managed-bots/automation.md). This is the
 * only module that writes these tables (a project key rename also updates `managed_bot_rules`, see `project-key-rename.ts`).
 *
 * - `managed_bot_rules`: one row for each rule, as its newest version is. `approved_version` is the one the operator confirmed.
 * - `managed_bot_rule_history`: every change, with the whole rule as it was then. `managed_bot_rule_receipts`: every step of every
 *   run. Triggers make the database refuse to alter or delete a line of either.
 * - `managed_bot_rule_runs`: one row for each time a rule was due. A unique index over the computer, the bot, the rule, its version
 *   and the occurrence holds that one moment or event makes one run, however often it is seen.
 *
 * A rule moves its next time on in the transaction that stores the run, so a server that stops in between loses nothing and
 * repeats nothing. A run is `admitted` in the transaction that puts its message into a chat; from then on the chat driver
 * (`services/managed-bots/chats-resume.ts`) has it, and nothing here starts it again.
 *
 * The answer of a run that goes to a connected chat has its own state beside the run (`delivery`). It becomes `pending` in the step
 * that ends the run, and `sending` before anything is sent, so what a stop of the server left there is looked up and not sent again.
 *
 * Who may do any of this is decided in `services/managed-bots/automation-rules.ts`.
 */
import type {
  ManagedBotPrincipal,
  ManagedBotPrincipalKind,
  ManagedBotRuleAction,
  ManagedBotRuleDeliveryState,
  ManagedBotRuleDestination,
  ManagedBotRuleEvent,
  ManagedBotRuleEventSource,
  ManagedBotRuleFields,
  ManagedBotRulePrecheck,
  ManagedBotRuleRun,
  ManagedBotRuleRunState,
  ManagedBotRuleState,
  ManagedBotRuleSubject,
  ManagedBotRuleTrigger,
} from '@overdeck/contracts';
import { MANAGED_BOT_RULE_EVENTS_PER_HOUR, MANAGED_BOT_RULE_MAX } from '@overdeck/contracts';

import type { SqliteDatabase } from '../database/driver.js';
import { getConversationLedgerCosts } from './conversation-ledger-costs.js';
import { managedBotAuthorityDatabase, managedBotJobChain } from './managed-bot-authority-records.js';
import { inManagedBotChatTransaction } from './managed-bot-chat-records.js';
import type { ManagedBotOperation } from './managed-bot-records.js';

export interface ManagedBotRuleRecord extends ManagedBotRuleFields {
  readonly id: string;
  readonly botId: string;
  readonly hostId: string;
  readonly state: ManagedBotRuleState;
  readonly version: number;
  readonly approvedVersion: number | null;
  /** For whom it runs, with the rights they have then. */
  readonly owner: ManagedBotPrincipal;
  readonly installation: string;
  readonly source: string;
  readonly proposedByBot: boolean;
  /** Who was in the chat of the destination when the operator confirmed it, as `<kind>:<id>`. Null for any other destination. */
  readonly audience: readonly string[] | null;
  /** From when an interval counts. */
  readonly anchorMs: number | null;
  /** Null when no time comes by itself. */
  readonly nextFireMs: number | null;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export type NewManagedBotRule = ManagedBotRuleFields & Pick<ManagedBotRuleRecord, 'id' | 'botId' | 'hostId' | 'owner' | 'installation' | 'source' | 'proposedByBot'> & { readonly hostIsLocal: boolean };

export interface ManagedBotRuleStep {
  readonly action: string;
  /** A new version of the rule. */
  readonly fields?: ManagedBotRuleFields;
  readonly patch?: Partial<Pick<ManagedBotRuleRecord, 'state' | 'approvedVersion' | 'audience' | 'anchorMs' | 'nextFireMs'>>;
  /** Stored in the same transaction. */
  readonly run?: NewManagedBotRuleRun;
}

export interface ManagedBotRuleActor {
  readonly principal: ManagedBotPrincipal;
  /** The bot whose session did it, for the person `principal`; null for a person. */
  readonly botId: string | null;
}

export type ManagedBotRuleOutcome<Refusal = never> =
  | { readonly kind: 'saved'; readonly rule: ManagedBotRuleRecord; readonly replayed: boolean }
  | { readonly kind: 'operation-reused' | 'unknown' | 'too-many' }
  | { readonly kind: 'stale'; readonly version: number }
  | { readonly kind: 'refused'; readonly refusal: Refusal };

export interface ManagedBotRuleRunRecord {
  readonly id: string;
  readonly ruleId: string;
  readonly ruleVersion: number;
  readonly botId: string;
  readonly hostId: string;
  /** What made it: `at:<time>`, `manual:<operation>`, `event:<key of the event>` or `rerun:<operation>`. */
  readonly occurrence: string;
  readonly cause: ManagedBotRuleRun['cause'];
  readonly state: ManagedBotRuleRunState;
  readonly code: string | null;
  readonly reason: string | null;
  readonly subject: ManagedBotRuleSubject | null;
  /** What the event said, redacted. Only until the run has begun or was skipped; then the message in the chat has it, or nobody. */
  readonly eventText: string | null;
  readonly dueAtMs: number;
  readonly chatId: string | null;
  readonly messageId: string | null;
  /** The thread its answer goes to. */
  readonly room: ManagedBotRuleRoomRef | null;
  /** Null until the run is finished, and for a run without a room. */
  readonly delivery: ManagedBotRuleDeliveryState | null;
  readonly deliveryCode: string | null;
  /** Tries that failed. */
  readonly deliveryTries: number;
  /** When it is looked at again; null for never. */
  readonly deliveryNextMs: number | null;
  /** When the answer was there. */
  readonly deliverySinceMs: number | null;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export type ManagedBotRuleRoomRef = Extract<ManagedBotRuleDestination, { kind: 'room' }>;

export type NewManagedBotRuleRun = Pick<ManagedBotRuleRunRecord, 'id' | 'occurrence' | 'cause' | 'dueAtMs'> & {
  /** Absent: `due`. A run that is skipped at once never was. */
  readonly skipped?: { readonly code: string; readonly reason: string };
  /** What happened, for a run of an event. */
  readonly event?: { readonly subject: ManagedBotRuleSubject; readonly text: string | null };
};

interface RuleRow {
  id: string;
  bot_id: string;
  host_id: string;
  name: string;
  state: ManagedBotRuleState;
  version: number;
  approved_version: number | null;
  project_key: string | null;
  owner_kind: ManagedBotPrincipalKind;
  owner_id: string;
  owner_label: string;
  installation: string;
  source: string;
  proposed_by_bot: number;
  trigger: string;
  task: string;
  precheck: string | null;
  actions: string;
  destination: string;
  audience: string | null;
  anchor_at: number | null;
  next_fire_at: number | null;
  created_at: number;
  updated_at: number;
}

interface RunRow {
  id: string;
  rule_id: string;
  rule_version: number;
  bot_id: string;
  host_id: string;
  occurrence: string;
  cause: ManagedBotRuleRun['cause'];
  state: ManagedBotRuleRunState;
  code: string | null;
  reason: string | null;
  subject: string | null;
  event_text: string | null;
  due_at: number;
  chat_id: string | null;
  message_id: string | null;
  room: string | null;
  delivery: ManagedBotRuleDeliveryState | null;
  delivery_code: string | null;
  delivery_tries: number;
  delivery_next_at: number | null;
  delivery_since: number | null;
  created_at: number;
  updated_at: number;
}

/** A rule `r` that is still as it was when its run `u` began. */
const LIVE_RULE = "(r.version = u.rule_version AND r.approved_version IS u.rule_version AND r.state IN ('enabled', 'done'))";
const OPEN_RUN = "state IN ('due', 'claimed', 'admitted')";
const OPEN_DELIVERY = "(delivery = 'sending' OR (delivery IN ('pending', 'unknown') AND delivery_next_at IS NOT NULL))";

const CREATE_TABLES = [
  'CREATE TABLE IF NOT EXISTS `managed_bot_rules` (`id` text PRIMARY KEY NOT NULL, `bot_id` text NOT NULL, `host_id` text NOT NULL, `host_local` integer NOT NULL, `name` text NOT NULL, `state` text NOT NULL, `version` integer NOT NULL, `approved_version` integer, `project_key` text, `owner_kind` text NOT NULL, `owner_id` text NOT NULL, `owner_label` text NOT NULL, `installation` text NOT NULL, `source` text NOT NULL, `proposed_by_bot` integer NOT NULL, `trigger` text NOT NULL, `task` text NOT NULL, `precheck` text, `actions` text NOT NULL, `destination` text NOT NULL, `audience` text, `anchor_at` integer, `next_fire_at` integer, `created_at` integer NOT NULL, `updated_at` integer NOT NULL)',
  "CREATE INDEX IF NOT EXISTS `managed_bot_rules_due` ON `managed_bot_rules` (`next_fire_at`) WHERE `state` = 'enabled' AND `next_fire_at` IS NOT NULL",
  'CREATE INDEX IF NOT EXISTS `managed_bot_rules_owner` ON `managed_bot_rules` (`owner_kind`, `owner_id`, `bot_id`)',
  'CREATE TABLE IF NOT EXISTS `managed_bot_rule_history` (`seq` integer PRIMARY KEY AUTOINCREMENT NOT NULL, `rule_id` text NOT NULL, `version` integer NOT NULL, `action` text NOT NULL, `to_state` text NOT NULL, `fields` text NOT NULL, `actor_kind` text NOT NULL, `actor_id` text NOT NULL, `actor_label` text NOT NULL, `actor_bot_id` text, `host_id` text NOT NULL, `bot_id` text NOT NULL, `operation_id` text NOT NULL, `fingerprint` text NOT NULL, `at` integer NOT NULL, UNIQUE (`host_id`, `bot_id`, `operation_id`))',
  'CREATE INDEX IF NOT EXISTS `managed_bot_rule_history_rule` ON `managed_bot_rule_history` (`rule_id`, `seq`)',
  'CREATE TABLE IF NOT EXISTS `managed_bot_rule_runs` (`id` text PRIMARY KEY NOT NULL, `rule_id` text NOT NULL, `rule_version` integer NOT NULL, `bot_id` text NOT NULL, `host_id` text NOT NULL, `occurrence` text NOT NULL, `cause` text NOT NULL, `state` text NOT NULL, `code` text, `reason` text, `subject` text, `event_text` text, `due_at` integer NOT NULL, `chat_id` text, `message_id` text, `room` text, `delivery` text, `delivery_code` text, `delivery_tries` integer NOT NULL DEFAULT 0, `delivery_next_at` integer, `delivery_since` integer, `created_at` integer NOT NULL, `updated_at` integer NOT NULL, UNIQUE (`host_id`, `bot_id`, `rule_id`, `rule_version`, `occurrence`))',
  'CREATE INDEX IF NOT EXISTS `managed_bot_rule_runs_rule` ON `managed_bot_rule_runs` (`rule_id`, `due_at`)',
  `CREATE INDEX IF NOT EXISTS \`managed_bot_rule_runs_open\` ON \`managed_bot_rule_runs\` (\`created_at\`) WHERE ${OPEN_RUN}`,
  `CREATE INDEX IF NOT EXISTS \`managed_bot_rule_runs_delivery\` ON \`managed_bot_rule_runs\` (\`created_at\`) WHERE ${OPEN_DELIVERY}`,
  'CREATE UNIQUE INDEX IF NOT EXISTS `managed_bot_rule_runs_message` ON `managed_bot_rule_runs` (`message_id`) WHERE `message_id` IS NOT NULL',
  'CREATE TABLE IF NOT EXISTS `managed_bot_rule_receipts` (`seq` integer PRIMARY KEY AUTOINCREMENT NOT NULL, `run_id` text NOT NULL, `rule_id` text NOT NULL, `stage` text NOT NULL, `code` text, `at` integer NOT NULL)',
  'CREATE INDEX IF NOT EXISTS `managed_bot_rule_receipts_run` ON `managed_bot_rule_receipts` (`run_id`, `seq`)',
  // The steps a run asked consent for.
  'CREATE TABLE IF NOT EXISTS `managed_bot_rule_effects` (`effect_id` text PRIMARY KEY NOT NULL, `run_id` text NOT NULL)',
  ...['managed_bot_rule_history', 'managed_bot_rule_receipts'].flatMap((table) => ['UPDATE', 'DELETE'].map((verb) =>
    `CREATE TRIGGER IF NOT EXISTS \`${table}_no_${verb.toLowerCase()}\` BEFORE ${verb} ON \`${table}\` BEGIN SELECT RAISE(ABORT, '${table} is append-only'); END`)),
].join(';\n');

const tableReady = new WeakSet<SqliteDatabase>();

function database(): SqliteDatabase {
  const db = managedBotAuthorityDatabase();
  if (!tableReady.has(db)) {
    // The queries below join the tables of the chats.
    inManagedBotChatTransaction(() => undefined);
    db.exec(CREATE_TABLES);
    tableReady.add(db);
  }
  return db;
}

const ruleFromRow = (row: RuleRow): ManagedBotRuleRecord => ({
  id: row.id, botId: row.bot_id, hostId: row.host_id, name: row.name, state: row.state, version: row.version, approvedVersion: row.approved_version,
  projectKey: row.project_key, owner: { kind: row.owner_kind, id: row.owner_id, label: row.owner_label }, installation: row.installation, source: row.source,
  proposedByBot: row.proposed_by_bot === 1, trigger: JSON.parse(row.trigger) as ManagedBotRuleTrigger, task: row.task,
  precheck: row.precheck === null ? null : JSON.parse(row.precheck) as ManagedBotRulePrecheck, actions: JSON.parse(row.actions) as ManagedBotRuleAction[],
  destination: JSON.parse(row.destination) as ManagedBotRuleDestination, audience: row.audience === null ? null : JSON.parse(row.audience) as string[],
  anchorMs: row.anchor_at, nextFireMs: row.next_fire_at, createdAtMs: row.created_at, updatedAtMs: row.updated_at,
});

const runFromRow = (row: RunRow): ManagedBotRuleRunRecord => ({
  id: row.id, ruleId: row.rule_id, ruleVersion: row.rule_version, botId: row.bot_id, hostId: row.host_id, occurrence: row.occurrence, cause: row.cause, state: row.state,
  code: row.code, reason: row.reason, subject: row.subject === null ? null : JSON.parse(row.subject) as ManagedBotRuleSubject, eventText: row.event_text, dueAtMs: row.due_at, chatId: row.chat_id, messageId: row.message_id,
  room: row.room === null ? null : JSON.parse(row.room) as ManagedBotRuleRoomRef, delivery: row.delivery, deliveryCode: row.delivery_code, deliveryTries: row.delivery_tries, deliveryNextMs: row.delivery_next_at, deliverySinceMs: row.delivery_since,
  createdAtMs: row.created_at, updatedAtMs: row.updated_at,
});

export const managedBotRuleFields = ({ name, trigger, task, projectKey, precheck, actions, destination }: ManagedBotRuleFields): ManagedBotRuleFields =>
  ({ name, trigger, task, projectKey, precheck, actions, destination });

export function getManagedBotRule(id: string): ManagedBotRuleRecord | null {
  const row = database().prepare('SELECT * FROM managed_bot_rules WHERE id = ?').get<RuleRow>(id);
  return row ? ruleFromRow(row) : null;
}

/** The rules of this person, all of them for null, without those that were removed. Last changed first. */
export function listManagedBotRules(who: Pick<ManagedBotPrincipal, 'kind' | 'id'> | null, limit: number): ManagedBotRuleRecord[] {
  const db = database();
  const rows = who === null
    ? db.prepare("SELECT * FROM managed_bot_rules WHERE state <> 'removed' ORDER BY updated_at DESC, id LIMIT ?").all<RuleRow>(limit)
    : db.prepare("SELECT * FROM managed_bot_rules WHERE state <> 'removed' AND owner_kind = ? AND owner_id = ? ORDER BY updated_at DESC, id LIMIT ?").all<RuleRow>(who.kind, who.id, limit);
  return rows.map(ruleFromRow);
}

/** Newest first. A bot is named by `nameOf`. */
export function listManagedBotRuleHistory(ruleId: string, limit: number, nameOf: (botId: string) => string): ManagedBotRuleEvent[] {
  return database().prepare('SELECT * FROM managed_bot_rule_history WHERE rule_id = ? ORDER BY seq DESC LIMIT ?')
    .all<{ seq: number; version: number; action: string; to_state: ManagedBotRuleState; actor_label: string; actor_bot_id: string | null; at: number }>(ruleId, limit)
    .map((row) => ({ seq: row.seq, version: row.version, action: row.action, to: row.to_state, by: row.actor_bot_id === null ? row.actor_label : nameOf(row.actor_bot_id), at: new Date(row.at).toISOString() }));
}

function replayOf(db: SqliteDatabase, at: Pick<ManagedBotRuleRecord, 'hostId' | 'botId'>, operation: ManagedBotOperation): ManagedBotRuleOutcome | null {
  const earlier = db.prepare('SELECT rule_id, fingerprint FROM managed_bot_rule_history WHERE host_id = ? AND bot_id = ? AND operation_id = ?')
    .get<{ rule_id: string; fingerprint: string }>(at.hostId, at.botId, operation.id);
  if (!earlier) return null;
  return earlier.fingerprint === operation.fingerprint ? { kind: 'saved', rule: getManagedBotRule(earlier.rule_id)!, replayed: true } : { kind: 'operation-reused' };
}

/** What this operation did at the bot already, or null. */
export const managedBotRuleReplay = (rule: Pick<ManagedBotRuleRecord, 'hostId' | 'botId'>, operation: ManagedBotOperation): ManagedBotRuleOutcome | null => replayOf(database(), rule, operation);

function addHistory(db: SqliteDatabase, rule: ManagedBotRuleRecord, action: string, by: ManagedBotRuleActor, operation: ManagedBotOperation, nowMs: number): void {
  db.prepare(`
    INSERT INTO managed_bot_rule_history (rule_id, version, action, to_state, fields, actor_kind, actor_id, actor_label, actor_bot_id, host_id, bot_id, operation_id, fingerprint, at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(rule.id, rule.version, action, rule.state, JSON.stringify(managedBotRuleFields(rule)), by.principal.kind, by.principal.id, by.principal.label, by.botId, rule.hostId, rule.botId, operation.id, operation.fingerprint, nowMs);
}

/** Saves a new rule as a draft. */
export function insertManagedBotRule(rule: NewManagedBotRule, by: ManagedBotRuleActor, operation: ManagedBotOperation, nowMs: number): ManagedBotRuleOutcome {
  const db = database();
  return db.transaction((): ManagedBotRuleOutcome => {
    const replay = replayOf(db, rule, operation);
    if (replay) return replay;
    const count = db.prepare("SELECT COUNT(*) AS n FROM managed_bot_rules WHERE bot_id = ? AND owner_kind = ? AND owner_id = ? AND state <> 'removed'").get<{ n: number }>(rule.botId, rule.owner.kind, rule.owner.id)!.n;
    if (count >= MANAGED_BOT_RULE_MAX) return { kind: 'too-many' };
    db.prepare(`
      INSERT INTO managed_bot_rules (
        id, bot_id, host_id, host_local, name, state, version, project_key, owner_kind, owner_id, owner_label, installation, source, proposed_by_bot,
        trigger, task, precheck, actions, destination, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'draft', 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      rule.id, rule.botId, rule.hostId, rule.hostIsLocal ? 1 : 0, rule.name, rule.projectKey, rule.owner.kind, rule.owner.id, rule.owner.label, rule.installation, rule.source, rule.proposedByBot ? 1 : 0,
      JSON.stringify(rule.trigger), rule.task, rule.precheck === null ? null : JSON.stringify(rule.precheck), JSON.stringify(rule.actions), JSON.stringify(rule.destination), nowMs, nowMs,
    );
    const saved = getManagedBotRule(rule.id)!;
    addHistory(db, saved, 'create', by, operation, nowMs);
    return { kind: 'saved', rule: saved, replayed: false };
  })();
}

/**
 * One change of the version the caller looked at. `decide` runs in the transaction, on the rule as it is then. New fields make a
 * new version, which is a draft and has no next time.
 */
export function changeManagedBotRule<Refusal = never>(
  id: string, version: number, by: ManagedBotRuleActor, operation: ManagedBotOperation, nowMs: number,
  decide: (rule: ManagedBotRuleRecord) => ManagedBotRuleStep | { readonly refusal: Refusal },
): ManagedBotRuleOutcome<Refusal> {
  const db = database();
  return db.transaction((): ManagedBotRuleOutcome<Refusal> => {
    const before = getManagedBotRule(id);
    if (!before) return { kind: 'unknown' };
    const replay = replayOf(db, before, operation);
    if (replay) return replay as ManagedBotRuleOutcome<Refusal>;
    if (before.version !== version) return { kind: 'stale', version: before.version };
    const step = decide(before);
    if ('refusal' in step) return { kind: 'refused', refusal: step.refusal };
    const isNew = step.fields !== undefined;
    const next: ManagedBotRuleRecord = { ...before, ...step.fields, ...(isNew ? { version: version + 1, state: 'draft', audience: null, anchorMs: null, nextFireMs: null } : {}), ...step.patch };
    db.prepare(`
      UPDATE managed_bot_rules SET name = ?, state = ?, version = ?, approved_version = ?, project_key = ?, trigger = ?, task = ?, precheck = ?, actions = ?, destination = ?,
        audience = ?, anchor_at = ?, next_fire_at = ?, updated_at = ? WHERE id = ?
    `).run(
      next.name, next.state, next.version, next.approvedVersion, next.projectKey, JSON.stringify(next.trigger), next.task, next.precheck === null ? null : JSON.stringify(next.precheck),
      JSON.stringify(next.actions), JSON.stringify(next.destination), next.audience === null ? null : JSON.stringify(next.audience), next.anchorMs, next.nextFireMs, nowMs, id,
    );
    const saved = getManagedBotRule(id)!;
    addHistory(db, saved, step.action, by, operation, nowMs);
    if (step.run) insertRun(db, saved, step.run, nowMs);
    return { kind: 'saved', rule: saved, replayed: false };
  })();
}

/** The confirmed rules whose time has come, the longest overdue first. */
export function listDueManagedBotRules(nowMs: number): ManagedBotRuleRecord[] {
  return database().prepare("SELECT * FROM managed_bot_rules WHERE state = 'enabled' AND next_fire_at IS NOT NULL AND next_fire_at <= ? ORDER BY next_fire_at, id").all<RuleRow>(nowMs).map(ruleFromRow);
}

/**
 * Moves a rule on from the time it was due and stores what that time led to, in one step. False when somebody else did so, or
 * changed the rule, since it was read. A null next time ends the rule.
 */
export function fireManagedBotRule(rule: ManagedBotRuleRecord, nextFireMs: number | null, runs: readonly NewManagedBotRuleRun[], nowMs: number): boolean {
  const db = database();
  return db.transaction(() => {
    const moved = db.prepare("UPDATE managed_bot_rules SET next_fire_at = ?, state = CASE WHEN ? IS NULL THEN 'done' ELSE state END WHERE id = ? AND version = ? AND state = 'enabled' AND next_fire_at = ?")
      .run(nextFireMs, nextFireMs, rule.id, rule.version, rule.nextFireMs).changes === 1;
    if (moved) for (const run of runs) insertRun(db, rule, run, nowMs);
    return moved;
  })();
}

function addReceipt(db: SqliteDatabase, run: Pick<ManagedBotRuleRunRecord, 'id' | 'ruleId'>, stage: string, code: string | null, nowMs: number): void {
  db.prepare('INSERT INTO managed_bot_rule_receipts (run_id, rule_id, stage, code, at) VALUES (?, ?, ?, ?, ?)').run(run.id, run.ruleId, stage, code, nowMs);
}

/** False when this occurrence has a run already. */
function insertRun(db: SqliteDatabase, rule: Pick<ManagedBotRuleRecord, 'id' | 'version' | 'botId' | 'hostId'>, run: NewManagedBotRuleRun, nowMs: number): boolean {
  const state: ManagedBotRuleRunState = run.skipped ? 'skipped' : 'due';
  const added = db.prepare(`
    INSERT INTO managed_bot_rule_runs (id, rule_id, rule_version, bot_id, host_id, occurrence, cause, state, code, reason, subject, event_text, due_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING
  `).run(run.id, rule.id, rule.version, rule.botId, rule.hostId, run.occurrence, run.cause, state, run.skipped?.code ?? null, run.skipped?.reason ?? null, run.event ? JSON.stringify(run.event.subject) : null, run.skipped ? null : run.event?.text ?? null, run.dueAtMs, nowMs, nowMs).changes === 1;
  if (added) addReceipt(db, { id: run.id, ruleId: rule.id }, state, run.skipped?.code ?? null, nowMs);
  return added;
}

/** The confirmed rules that wait for an event of this source. */
export function listManagedBotEventRules(source: ManagedBotRuleEventSource): ManagedBotRuleRecord[] {
  return database().prepare("SELECT * FROM managed_bot_rules WHERE state = 'enabled' AND approved_version = version AND json_extract(trigger, '$.kind') = 'event' AND json_extract(trigger, '$.source') = ? ORDER BY created_at, id")
    .all<RuleRow>(source).map(ruleFromRow);
}

/**
 * Stores what an event led to. The same event never makes a second run of a rule, also when the rule was edited and confirmed
 * again in between. Past the limit of an hour it is kept as skipped.
 */
export function addManagedBotEventRun(rule: Pick<ManagedBotRuleRecord, 'id' | 'version'>, run: NewManagedBotRuleRun, nowMs: number): 'stored' | 'duplicate' | 'changed' {
  const db = database();
  return db.transaction((): 'stored' | 'duplicate' | 'changed' => {
    const now = getManagedBotRule(rule.id);
    if (!now || now.state !== 'enabled' || now.version !== rule.version || now.approvedVersion !== rule.version) return 'changed';
    if (db.prepare('SELECT 1 FROM managed_bot_rule_runs WHERE rule_id = ? AND occurrence = ?').get(rule.id, run.occurrence)) return 'duplicate';
    const recent = db.prepare("SELECT COUNT(*) AS n FROM managed_bot_rule_runs WHERE rule_id = ? AND cause = 'event' AND created_at > ? AND code IS NOT 'too-many-events'").get<{ n: number }>(rule.id, nowMs - 3_600_000)!.n;
    const skipped = { code: 'too-many-events', reason: `This rule ran for ${MANAGED_BOT_RULE_EVENTS_PER_HOUR} events within an hour already.` };
    insertRun(db, now, recent >= MANAGED_BOT_RULE_EVENTS_PER_HOUR ? { ...run, skipped } : run, nowMs);
    return 'stored';
  })();
}

export function getManagedBotRuleRun(id: string): ManagedBotRuleRunRecord | null {
  const row = database().prepare('SELECT * FROM managed_bot_rule_runs WHERE id = ?').get<RunRow>(id);
  return row ? runFromRow(row) : null;
}

/** Newest first. */
export function listManagedBotRuleRuns(ruleId: string, limit: number): ManagedBotRuleRunRecord[] {
  return database().prepare('SELECT * FROM managed_bot_rule_runs WHERE rule_id = ? ORDER BY due_at DESC, rowid DESC LIMIT ?').all<RunRow>(ruleId, limit).map(runFromRow);
}

/** What is not over, oldest first. */
export function listOpenManagedBotRuleRuns(): ManagedBotRuleRunRecord[] {
  return database().prepare(`SELECT * FROM managed_bot_rule_runs WHERE ${OPEN_RUN} ORDER BY created_at, rowid`).all<RunRow>().map(runFromRow);
}

/** Whether a run of the rule is not over. */
export function hasOpenManagedBotRuleRun(ruleId: string): boolean {
  return database().prepare(`SELECT 1 FROM managed_bot_rule_runs WHERE rule_id = ? AND ${OPEN_RUN} LIMIT 1`).get(ruleId) !== undefined;
}

export interface ManagedBotRuleRunMove {
  readonly state: ManagedBotRuleRunState;
  readonly code?: string | null;
  readonly reason?: string | null;
  /** The message that carries it, when it is admitted, and the thread its answer is for. */
  readonly message?: { readonly chatId: string; readonly id: string; readonly room: ManagedBotRuleRoomRef | null };
}

/** Moves a run on when it still is where the caller saw it, and writes the receipt. A code that does not change writes none. */
export function moveManagedBotRuleRun(id: string, from: readonly ManagedBotRuleRunState[], to: ManagedBotRuleRunMove, nowMs: number): boolean {
  const db = database();
  return db.transaction(() => {
    const before = getManagedBotRuleRun(id);
    if (!before || !from.includes(before.state)) return false;
    const code = to.code ?? null;
    if (before.state === to.state && before.code === code) return true;
    db.prepare('UPDATE managed_bot_rule_runs SET state = ?, code = ?, reason = ?, event_text = CASE WHEN ? THEN event_text ELSE NULL END, chat_id = COALESCE(?, chat_id), message_id = COALESCE(?, message_id), room = COALESCE(?, room), updated_at = ? WHERE id = ?')
      .run(to.state, code, to.reason ?? null, to.state === 'due' || to.state === 'claimed' ? 1 : 0, to.message?.chatId ?? null, to.message?.id ?? null, to.message?.room ? JSON.stringify(to.message.room) : null, nowMs, id);
    addReceipt(db, before, to.state, code, nowMs);
    if (to.state === 'finished' && before.room !== null) {
      db.prepare("UPDATE managed_bot_rule_runs SET delivery = 'pending', delivery_next_at = ?, delivery_since = ? WHERE id = ?").run(nowMs, nowMs, id);
      addReceipt(db, before, 'delivery-pending', null, nowMs);
    }
    return true;
  })();
}

/** The answers that still have to go to a thread and whose time has come, oldest first. */
export function listDueManagedBotRuleDeliveries(nowMs: number): ManagedBotRuleRunRecord[] {
  return database().prepare(`SELECT * FROM managed_bot_rule_runs WHERE ${OPEN_DELIVERY} AND (delivery = 'sending' OR delivery_next_at <= ?) ORDER BY created_at, rowid`).all<RunRow>(nowMs).map(runFromRow);
}

export interface ManagedBotRuleDeliveryMove {
  readonly state: ManagedBotRuleDeliveryState;
  readonly code?: string | null;
  readonly tries?: number;
  /** When to look again; absent for never. */
  readonly nextMs?: number;
}

/** Moves an answer on when it still is where the caller saw it, and writes the receipt. The run keeps its state. */
export function moveManagedBotRuleDelivery(id: string, from: readonly ManagedBotRuleDeliveryState[], to: ManagedBotRuleDeliveryMove, nowMs: number): boolean {
  const db = database();
  return db.transaction(() => {
    const before = getManagedBotRuleRun(id);
    if (!before || before.delivery === null || !from.includes(before.delivery)) return false;
    const code = to.code ?? null;
    db.prepare('UPDATE managed_bot_rule_runs SET delivery = ?, delivery_code = ?, delivery_tries = ?, delivery_next_at = ?, updated_at = ? WHERE id = ?')
      .run(to.state, code, to.tries ?? before.deliveryTries, to.nextMs ?? null, nowMs, id);
    if (before.delivery !== to.state || before.deliveryCode !== code) addReceipt(db, before, `delivery-${to.state}`, code, nowMs);
    return true;
  })();
}

/** The confirmed rules that answer in a thread of a connected chat. */
export function listManagedBotRoomRules(): ManagedBotRuleRecord[] {
  return database().prepare("SELECT * FROM managed_bot_rules WHERE state = 'enabled' AND json_extract(destination, '$.kind') = 'room'").all<RuleRow>().map(ruleFromRow);
}

export function listManagedBotRuleReceipts(runId: string): { stage: string; code: string | null; at: string }[] {
  return database().prepare('SELECT stage, code, at FROM managed_bot_rule_receipts WHERE run_id = ? ORDER BY seq').all<{ stage: string; code: string | null; at: number }>(runId)
    .map(({ stage, code, at }) => ({ stage, code, at: new Date(at).toISOString() }));
}

interface LiveRun {
  readonly runId: string;
  readonly actions: readonly ManagedBotRuleAction[];
}

/** The runs the session of this job works on now. The actions are empty when the rule was changed, paused or removed since. */
function runsOfJob(jobId: string): LiveRun[] {
  // A job that another bot asked for has the limits of the one at its root.
  const root = managedBotJobChain(jobId)[0]?.jobId ?? jobId;
  return database().prepare(`
    SELECT u.id, r.actions, ${LIVE_RULE} AS live
    FROM managed_bot_rule_runs u
    JOIN managed_bot_chat_messages m ON m.id = u.message_id
    JOIN managed_bot_chats c ON c.id = m.chat_id AND c.job_id = ?
    JOIN managed_bot_rules r ON r.id = u.rule_id
    WHERE m.status IN ('sending', 'running')
      OR (m.status = 'unknown' AND NOT EXISTS (SELECT 1 FROM managed_bot_chat_messages l WHERE l.chat_id = m.chat_id AND l.id <> m.id AND l.sent_at >= m.sent_at))
  `).all<{ id: string; actions: string; live: number }>(root)
    .map(({ id, actions, live }) => ({ runId: id, actions: live === 1 ? JSON.parse(actions) as ManagedBotRuleAction[] : [] }));
}

/** What the session of this job may do now beside answering, because it works on a run; null when it works on none. */
export function managedBotAutomationLimit(jobId: string): readonly ManagedBotRuleAction[] | null {
  const runs = runsOfJob(jobId);
  // More than one when somebody sent a second one into the same turn: then only what each of them allows.
  return runs.length === 0 ? null : runs.slice(1).reduce((left, { actions }) => left.filter((action) => actions.includes(action)), runs[0]!.actions);
}

/** Notes that a run asks for this step, so that no later consent outlives the rule. */
export function noteManagedBotRuleEffect(effectId: string, jobId: string): void {
  const [run] = runsOfJob(jobId);
  if (run) database().prepare('INSERT INTO managed_bot_rule_effects (effect_id, run_id) VALUES (?, ?) ON CONFLICT DO NOTHING').run(effectId, run.runId);
}

/** Whether a run asked for this step under a rule that was changed, paused or removed since. */
export function isManagedBotRuleEffectStale(effectId: string): boolean {
  const row = database().prepare(`
    SELECT ${LIVE_RULE} AS live FROM managed_bot_rule_effects e JOIN managed_bot_rule_runs u ON u.id = e.run_id JOIN managed_bot_rules r ON r.id = u.rule_id WHERE e.effect_id = ?
  `).get<{ live: number }>(effectId);
  return row !== undefined && row.live !== 1;
}

/** Whether this message carries a run of a rule that was changed, paused or removed since. */
export const isManagedBotRuleMessageStale = (messageId: string): boolean => database().prepare(`
  SELECT 1 FROM managed_bot_rule_runs u JOIN managed_bot_rules r ON r.id = u.rule_id WHERE u.message_id = ? AND NOT ${LIVE_RULE}
`).get(messageId) !== undefined;

/** What an answer of this bot has cost on average, in the sessions its chats have now; null while nobody knows. */
export function managedBotUsdPerAnswer(botId: string): number | null {
  const rows = database().prepare(`
    SELECT v.rowid AS cid, COUNT(m.id) AS answers FROM managed_bot_chats c
    JOIN conversations v ON v.name = c.conversation
    JOIN managed_bot_jobs j ON j.id = c.job_id
    JOIN managed_bot_chat_messages m ON m.chat_id = c.id AND m.status = 'answered' AND m.sent_at >= j.started_at
    WHERE c.bot_id = ? GROUP BY v.rowid
  `).all<{ cid: number; answers: number }>(botId);
  if (rows.length === 0) return null;
  const costs = getConversationLedgerCosts();
  const known = rows.filter(({ cid }) => costs.has(String(cid)));
  const answers = known.reduce((sum, row) => sum + row.answers, 0);
  return answers === 0 ? null : known.reduce((sum, { cid }) => sum + costs.get(String(cid))!.cost, 0) / answers;
}
