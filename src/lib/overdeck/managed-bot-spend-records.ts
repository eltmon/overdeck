/**
 * PAN-8193: what the turns of the managed bots cost, in `overdeck.db`. This is the only module that writes these tables.
 *
 * - `managed_bot_budgets`: every version of the budget of a bot. The newest one counts.
 * - `managed_bot_spend`: one row for each turn of a bot and each of its workers, written before it starts. `reserved` is what is
 *   set aside for it. The key names one try, so a second look at the same try sets nothing aside twice.
 * - `managed_bot_spend_agents`: which session ran it, and from when on. The next turn of a session ends the one before.
 *
 * No amount that was really spent is stored here. It is summed from `cost_events` when somebody asks. That ledger has one row for
 * each receipt of a provider (`cost.ts`), and each receipt belongs to one row here by its session and its time. So a receipt that
 * is read again changes nothing, and one that comes late still counts for its own turn.
 */
import type { ManagedBotBudget, ManagedBotPrincipal, ManagedBotPrincipalKind, ManagedBotSpendKind } from '@overdeck/contracts';

import type { SqliteDatabase } from '../database/driver.js';
import { getOverdeckDatabase } from './infra.js';
import type { ManagedBotOperation } from './managed-bot-records.js';

export interface ManagedBotBudgetRecord extends ManagedBotBudget {
  readonly revision: number;
  readonly changedAtMs: number;
}

export type ManagedBotBudgetOutcome =
  | { readonly kind: 'saved'; readonly budget: ManagedBotBudgetRecord; readonly replayed: boolean }
  | { readonly kind: 'stale'; readonly revision: number }
  | { readonly kind: 'operation-reused' };

export interface NewManagedBotSpend {
  readonly id: string;
  /** Names one try of one turn. */
  readonly key: string;
  readonly botId: string;
  readonly hostId: string;
  readonly kind: ManagedBotSpendKind;
  readonly jobId: string | null;
  readonly requester: ManagedBotPrincipal;
  readonly installation: string;
  readonly source: string;
  readonly model: string;
  /** Nobody waits for it. */
  readonly unattended: boolean;
  /** The chat it is in; null for a worker and for upkeep. */
  readonly chatId: string | null;
  /** What it works on: a message, or `<work>/<task>`. */
  readonly subject: string;
  /** Which delivery of that message. */
  readonly attempt: number;
  readonly estimateUsd: number | null;
  readonly reservedUsd: number;
}

export interface ManagedBotSpendRecord extends NewManagedBotSpend {
  readonly openedAtMs: number;
  readonly closedAtMs: number | null;
  readonly code: string | null;
  /** From its receipts. */
  readonly actualUsd: number;
  readonly receipts: number;
  /** Receipts without a price. */
  readonly unpriced: number;
}

/** A row with what its receipts say for two moments. */
export interface ManagedBotSpendSince extends ManagedBotSpendRecord {
  readonly dayUsd: number;
  readonly monthUsd: number;
}

interface BudgetRow {
  daily_usd: number | null;
  monthly_usd: number | null;
  turn_usd: number | null;
  max_running: number | null;
  time_zone: string;
  revision: number;
  changed_at: number;
  fingerprint: string;
}

interface SpendRow {
  id: string;
  key: string;
  bot_id: string;
  host_id: string;
  kind: ManagedBotSpendKind;
  job_id: string | null;
  requester_kind: ManagedBotPrincipalKind;
  requester_id: string;
  requester_label: string;
  installation: string;
  source: string;
  model: string;
  unattended: number;
  chat_id: string | null;
  subject: string;
  attempt: number;
  estimate: number | null;
  reserved: number;
  opened_at: number;
  closed_at: number | null;
  code: string | null;
  actual: number;
  receipts: number;
  unpriced: number;
  day: number;
  month: number;
}

const CREATE_TABLES = [
  'CREATE TABLE IF NOT EXISTS `managed_bot_budgets` (`host_id` text NOT NULL, `bot_id` text NOT NULL, `revision` integer NOT NULL, `daily_usd` real, `monthly_usd` real, `turn_usd` real, `max_running` integer, `time_zone` text NOT NULL, `changed_at` integer NOT NULL, `changed_by` text NOT NULL, `operation_id` text NOT NULL, `fingerprint` text NOT NULL, PRIMARY KEY (`bot_id`, `revision`), UNIQUE (`host_id`, `bot_id`, `operation_id`))',
  'CREATE TABLE IF NOT EXISTS `managed_bot_spend` (`id` text PRIMARY KEY NOT NULL, `key` text NOT NULL, `bot_id` text NOT NULL, `host_id` text NOT NULL, `kind` text NOT NULL, `job_id` text, `requester_kind` text NOT NULL, `requester_id` text NOT NULL, `requester_label` text NOT NULL, `installation` text NOT NULL, `source` text NOT NULL, `model` text NOT NULL, `unattended` integer NOT NULL, `chat_id` text, `subject` text NOT NULL, `attempt` integer NOT NULL, `estimate` real, `reserved` real NOT NULL, `opened_at` integer NOT NULL, `closed_at` integer, `code` text, UNIQUE (`host_id`, `bot_id`, `key`))',
  'CREATE INDEX IF NOT EXISTS `managed_bot_spend_bot` ON `managed_bot_spend` (`bot_id`, `opened_at`)',
  'CREATE INDEX IF NOT EXISTS `managed_bot_spend_chat` ON `managed_bot_spend` (`chat_id`) WHERE `chat_id` IS NOT NULL',
  'CREATE INDEX IF NOT EXISTS `managed_bot_spend_open` ON `managed_bot_spend` (`bot_id`) WHERE `closed_at` IS NULL',
  'CREATE TABLE IF NOT EXISTS `managed_bot_spend_agents` (`spend_id` text NOT NULL, `agent_id` text NOT NULL, `from_ms` integer NOT NULL, `until_ms` integer, PRIMARY KEY (`spend_id`, `agent_id`))',
  'CREATE INDEX IF NOT EXISTS `managed_bot_spend_agents_agent` ON `managed_bot_spend_agents` (`agent_id`) WHERE `until_ms` IS NULL',
].join(';\n');

const tableReady = new WeakSet<SqliteDatabase>();

function database(): SqliteDatabase {
  const db = getOverdeckDatabase();
  if (!tableReady.has(db)) {
    db.exec(CREATE_TABLES);
    tableReady.add(db);
  }
  return db;
}

/** Runs `decide` alone: nobody else sets something aside between what it reads and what it writes. */
export const inManagedBotSpendTransaction = <T>(decide: () => T): T => database().transaction(decide)();

// The budget.

const budgetFromRow = (row: BudgetRow): ManagedBotBudgetRecord => ({
  dailyUsd: row.daily_usd, monthlyUsd: row.monthly_usd, turnUsd: row.turn_usd, maxRunning: row.max_running, timeZone: row.time_zone, revision: row.revision, changedAtMs: row.changed_at,
});

export function getManagedBotBudget(botId: string): ManagedBotBudgetRecord | null {
  const row = database().prepare('SELECT * FROM managed_bot_budgets WHERE bot_id = ? ORDER BY revision DESC LIMIT 1').get<BudgetRow>(botId);
  return row ? budgetFromRow(row) : null;
}

export function saveManagedBotBudget(
  bot: { readonly id: string; readonly hostId: string }, revision: number, budget: ManagedBotBudget, by: ManagedBotPrincipal, operation: ManagedBotOperation, nowMs: number,
): ManagedBotBudgetOutcome {
  const db = database();
  return db.transaction((): ManagedBotBudgetOutcome => {
    const earlier = db.prepare('SELECT * FROM managed_bot_budgets WHERE host_id = ? AND bot_id = ? AND operation_id = ?').get<BudgetRow>(bot.hostId, bot.id, operation.id);
    if (earlier) return earlier.fingerprint === operation.fingerprint ? { kind: 'saved', budget: budgetFromRow(earlier), replayed: true } : { kind: 'operation-reused' };
    const current = getManagedBotBudget(bot.id)?.revision ?? 0;
    if (current !== revision) return { kind: 'stale', revision: current };
    db.prepare(`
      INSERT INTO managed_bot_budgets (host_id, bot_id, revision, daily_usd, monthly_usd, turn_usd, max_running, time_zone, changed_at, changed_by, operation_id, fingerprint)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(bot.hostId, bot.id, current + 1, budget.dailyUsd, budget.monthlyUsd, budget.turnUsd, budget.maxRunning, budget.timeZone, nowMs, `${by.kind}:${by.id}`, operation.id, operation.fingerprint);
    return { kind: 'saved', budget: getManagedBotBudget(bot.id)!, replayed: false };
  })();
}

// The turns.

const spendFromRow = (row: SpendRow): ManagedBotSpendSince => ({
  id: row.id, key: row.key, botId: row.bot_id, hostId: row.host_id, kind: row.kind, jobId: row.job_id,
  requester: { kind: row.requester_kind, id: row.requester_id, label: row.requester_label }, installation: row.installation, source: row.source, model: row.model,
  unattended: row.unattended === 1, chatId: row.chat_id, subject: row.subject, attempt: row.attempt, estimateUsd: row.estimate, reservedUsd: row.reserved,
  openedAtMs: row.opened_at, closedAtMs: row.closed_at, code: row.code, actualUsd: row.actual, receipts: row.receipts, unpriced: row.unpriced, dayUsd: row.day, monthUsd: row.month,
});

/** A call with tokens and an amount of 0, and no word about where that comes from, has no price either (`delegation-usage.ts`). */
const UNPRICED = `(e.id IS NOT NULL AND (e.cost_basis IS 'unknown' OR e.cost IS NULL
  OR (e.cost_basis IS NULL AND e.cost = 0 AND COALESCE(e.input, 0) + COALESCE(e.output, 0) + COALESCE(e.cache_read, 0) + COALESCE(e.cache_write, 0) > 0)))`;
const USD = `CASE WHEN ${UNPRICED} THEN 0 ELSE COALESCE(e.cost, 0) END`;

/** The rows for which `where` holds, the newest first. Its parameters come after the two moments. */
function select(where: string, params: readonly (string | number)[], dayMs = 0, monthMs = 0): ManagedBotSpendSince[] {
  return database().prepare(`
    SELECT s.*, COALESCE(SUM(${USD}), 0) AS actual, COUNT(e.id) AS receipts, COALESCE(SUM(${UNPRICED}), 0) AS unpriced,
      COALESCE(SUM(CASE WHEN e.ts >= ? THEN ${USD} ELSE 0 END), 0) AS day, COALESCE(SUM(CASE WHEN e.ts >= ? THEN ${USD} ELSE 0 END), 0) AS month
    FROM managed_bot_spend s
    LEFT JOIN managed_bot_spend_agents b ON b.spend_id = s.id
    LEFT JOIN cost_events e ON e.agent_id = b.agent_id AND e.ts >= b.from_ms AND (b.until_ms IS NULL OR e.ts < b.until_ms)
    WHERE ${where}
    GROUP BY s.id ORDER BY s.opened_at DESC, s.rowid DESC
  `).all<SpendRow>(dayMs, monthMs, ...params).map(spendFromRow);
}

/** Everything of the bot that runs, began since `monthMs`, or can still have got a receipt since then. */
export const managedBotSpendSince = (botId: string, dayMs: number, monthMs: number): ManagedBotSpendSince[] => select(
  's.bot_id = ? AND (s.closed_at IS NULL OR s.opened_at >= ? OR s.id IN (SELECT spend_id FROM managed_bot_spend_agents WHERE until_ms IS NULL OR until_ms > ?))', [botId, monthMs, monthMs], dayMs, monthMs,
);

export const getManagedBotSpend = (id: string): ManagedBotSpendRecord | null => select('s.id = ?', [id])[0] ?? null;

export const findManagedBotSpend = (hostId: string, botId: string, key: string): ManagedBotSpendRecord | null => select('s.host_id = ? AND s.bot_id = ? AND s.key = ?', [hostId, botId, key])[0] ?? null;

/** The questions of one run of upkeep. Their keys are the id of the run with a number. */
export const listManagedBotSpendOfRun = ({ id, botId, hostId }: { readonly id: string; readonly botId: string; readonly hostId: string }): ManagedBotSpendRecord[] =>
  select("s.host_id = ? AND s.bot_id = ? AND s.key > ? AND s.key < ?", [hostId, botId, `${id}.`, `${id}/`]);

/** What has not ended: of one chat, or of every worker. */
export const listOpenManagedBotSpend = (of: { readonly chatId: string } | 'workers'): ManagedBotSpendRecord[] =>
  (of === 'workers' ? select("s.closed_at IS NULL AND s.kind = 'worker'", []) : select('s.closed_at IS NULL AND s.chat_id = ?', [of.chatId]));

/** What all turns of this chat have cost until now, also those that are over. */
export const managedBotChatSpentUsd = (chatId: string): number => select('s.chat_id = ?', [chatId]).reduce((sum, { actualUsd }) => sum + actualUsd, 0);

export const listManagedBotChatsWithOpenSpend = (): string[] =>
  database().prepare('SELECT DISTINCT chat_id AS id FROM managed_bot_spend WHERE closed_at IS NULL AND chat_id IS NOT NULL').all<{ id: string }>().map(({ id }) => id);

/** Writes the row, or opens the one of the same key again when its earlier start came to nothing. */
export function openManagedBotSpend(spend: NewManagedBotSpend, nowMs: number): void {
  database().prepare(`
    INSERT INTO managed_bot_spend (
      id, key, bot_id, host_id, kind, job_id, requester_kind, requester_id, requester_label, installation, source, model, unattended, chat_id, subject, attempt, estimate, reserved, opened_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (host_id, bot_id, key) DO UPDATE SET
      job_id = excluded.job_id, model = excluded.model, estimate = excluded.estimate, reserved = excluded.reserved, opened_at = excluded.opened_at, closed_at = NULL, code = NULL
  `).run(
    spend.id, spend.key, spend.botId, spend.hostId, spend.kind, spend.jobId, spend.requester.kind, spend.requester.id, spend.requester.label, spend.installation, spend.source, spend.model,
    spend.unattended ? 1 : 0, spend.chatId, spend.subject, spend.attempt, spend.estimateUsd, spend.reservedUsd, nowMs,
  );
}

export function raiseManagedBotSpend(id: string, byUsd: number): void {
  database().prepare('UPDATE managed_bot_spend SET reserved = reserved + ? WHERE id = ? AND closed_at IS NULL').run(byUsd, id);
}

/** From the start of the row on, the receipts of this session belong to it. A session it has already is left as it is. */
export function bindManagedBotSpend(id: string, { agentId, jobId }: { readonly agentId: string | null; readonly jobId: string | null }): void {
  const db = database();
  db.transaction(() => {
    const row = db.prepare('UPDATE managed_bot_spend SET job_id = COALESCE(?, job_id) WHERE id = ? RETURNING opened_at').get<{ opened_at: number }>(jobId, id);
    if (!row || agentId === null || db.prepare('SELECT 1 FROM managed_bot_spend_agents WHERE spend_id = ? AND agent_id = ?').get(id, agentId)) return;
    db.prepare('UPDATE managed_bot_spend_agents SET until_ms = ? WHERE agent_id = ? AND until_ms IS NULL').run(row.opened_at, agentId);
    db.prepare('INSERT INTO managed_bot_spend_agents (spend_id, agent_id, from_ms) VALUES (?, ?, ?)').run(id, agentId, row.opened_at);
  })();
}

/** Ends the row. `unused`: surely nothing ran, so nothing stays set aside. What a receipt says counts either way. */
export function closeManagedBotSpend(id: string, end: { readonly unused: boolean; readonly code?: string | null }, nowMs: number): void {
  database().prepare('UPDATE managed_bot_spend SET closed_at = ?, code = ?, reserved = CASE WHEN ? THEN 0 ELSE reserved END WHERE id = ? AND closed_at IS NULL')
    .run(nowMs, end.code ?? null, end.unused ? 1 : 0, id);
}
