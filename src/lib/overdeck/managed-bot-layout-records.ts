/**
 * PAN-8200: how each person arranged their bots, in `overdeck.db` (`managed_bot_layouts`). This is the only module that writes the table.
 *
 * One row for each person, with the newest layout and the operation that saved it. A layout holds ids, names of folders and icons. It
 * gives no access, and nothing else in Overdeck reads it, so a layout that is lost costs nobody a bot or a chat.
 */
import { EMPTY_MANAGED_BOT_LAYOUT, type ManagedBotLayout, type ManagedBotLayoutView, type ManagedBotPrincipal } from '@overdeck/contracts';

import type { SqliteDatabase } from '../database/driver.js';
import { getOverdeckDatabase } from './infra.js';
import type { ManagedBotOperation } from './managed-bot-records.js';

export type ManagedBotLayoutOutcome =
  | { readonly kind: 'saved'; readonly view: ManagedBotLayoutView; readonly replayed: boolean }
  /** Somebody saved another one meanwhile, such as the same person in another window. */
  | { readonly kind: 'stale'; readonly view: ManagedBotLayoutView }
  | { readonly kind: 'operation-reused' };

type Person = Pick<ManagedBotPrincipal, 'kind' | 'id'>;
interface LayoutRow { layout: string; revision: number; operation_id: string; fingerprint: string }

const CREATE_TABLE = 'CREATE TABLE IF NOT EXISTS `managed_bot_layouts` (`person_kind` text NOT NULL, `person_id` text NOT NULL, `layout` text NOT NULL, `revision` integer NOT NULL, `operation_id` text NOT NULL, `fingerprint` text NOT NULL, `updated_at` integer NOT NULL, PRIMARY KEY (`person_kind`, `person_id`))';
const tableReady = new WeakSet<SqliteDatabase>();

function database(): SqliteDatabase {
  const db = getOverdeckDatabase();
  if (!tableReady.has(db)) {
    db.exec(CREATE_TABLE);
    tableReady.add(db);
  }
  return db;
}

const rowOf = ({ kind, id }: Person): LayoutRow | undefined =>
  database().prepare('SELECT layout, revision, operation_id, fingerprint FROM managed_bot_layouts WHERE person_kind = ? AND person_id = ?').get<LayoutRow>(kind, id);
const viewOf = (row: LayoutRow | undefined): ManagedBotLayoutView => (row ? { layout: JSON.parse(row.layout) as ManagedBotLayout, revision: row.revision } : { layout: EMPTY_MANAGED_BOT_LAYOUT, revision: 0 });

export const getManagedBotLayout = (person: Person): ManagedBotLayoutView => viewOf(rowOf(person));

export function saveManagedBotLayout(person: Person, revision: number, layout: ManagedBotLayout, operation: ManagedBotOperation, nowMs: number): ManagedBotLayoutOutcome {
  const db = database();
  return db.transaction((): ManagedBotLayoutOutcome => {
    const row = rowOf(person);
    if (row?.operation_id === operation.id) return row.fingerprint === operation.fingerprint ? { kind: 'saved', view: viewOf(row), replayed: true } : { kind: 'operation-reused' };
    const current = viewOf(row);
    if (current.revision !== revision) return { kind: 'stale', view: current };
    db.prepare(`
      INSERT INTO managed_bot_layouts (person_kind, person_id, layout, revision, operation_id, fingerprint, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (person_kind, person_id) DO UPDATE SET layout = excluded.layout, revision = excluded.revision, operation_id = excluded.operation_id, fingerprint = excluded.fingerprint, updated_at = excluded.updated_at
    `).run(person.kind, person.id, JSON.stringify(layout), revision + 1, operation.id, operation.fingerprint, nowMs);
    return { kind: 'saved', view: { layout, revision: revision + 1 }, replayed: false };
  })();
}
