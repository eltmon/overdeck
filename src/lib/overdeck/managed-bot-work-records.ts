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
 * Who may do any of this is decided in `services/managed-bots/work-dispatch.ts`.
 */
import type { ManagedBotPrincipal, ManagedBotPrincipalKind, ManagedBotWork, ManagedBotWorkMode, ManagedBotWorkTarget } from '@overdeck/contracts';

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
}

export type NewManagedBotWork = Omit<ManagedBotWorkRecord, 'chatId' | 'createdAtMs' | 'sentAtMs'> & { readonly hostIsLocal: boolean };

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
}

const CREATE_TABLES = [
  'CREATE TABLE IF NOT EXISTS `managed_bot_work` (`id` text PRIMARY KEY NOT NULL, `bot_id` text NOT NULL, `host_id` text NOT NULL, `host_local` integer NOT NULL, `owner_kind` text NOT NULL, `owner_id` text NOT NULL, `owner_label` text NOT NULL, `target_key` text NOT NULL, `target` text NOT NULL, `project_key` text NOT NULL, `issue_id` text, `mode` text NOT NULL, `route` text NOT NULL, `chat_id` text, `agent_id` text, `operation_id` text NOT NULL, `fingerprint` text NOT NULL, `created_at` integer NOT NULL, `sent_at` integer, UNIQUE (`host_id`, `bot_id`, `operation_id`))',
  'CREATE INDEX IF NOT EXISTS `managed_bot_work_chat` ON `managed_bot_work` (`chat_id`) WHERE `chat_id` IS NOT NULL',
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
      INSERT INTO managed_bot_work (id, bot_id, host_id, host_local, owner_kind, owner_id, owner_label, target_key, target, project_key, issue_id, mode, route, agent_id, operation_id, fingerprint, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      work.id, work.botId, work.hostId, work.hostIsLocal ? 1 : 0, work.owner.kind, work.owner.id, work.owner.label, work.targetKey, JSON.stringify(work.target),
      work.projectKey, work.issueId, work.mode, work.route, work.agentId, operation.id, operation.fingerprint, nowMs,
    );
    return { kind: 'stored', work: getManagedBotWork(work.id)!, replayed: false };
  })();
}

/** The chat or the agent has it. */
export function markManagedBotWorkSent(id: string, chatId: string | null, nowMs: number): ManagedBotWorkRecord {
  database().prepare('UPDATE managed_bot_work SET chat_id = ?, sent_at = ? WHERE id = ? AND sent_at IS NULL').run(chatId, nowMs, id);
  return getManagedBotWork(id)!;
}
