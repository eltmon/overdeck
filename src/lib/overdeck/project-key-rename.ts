/**
 * PAN-6230 FR-2 (NFR-2): the overdeck.db half of a project key rename. It lives
 * in the database door directory so it may hold a raw handle.
 *
 * apply: BEGIN IMMEDIATE → PRAGMA defer_foreign_keys = ON → one UPDATE per
 * key column → the projects.yaml rewrite (inside the open transaction) →
 * COMMIT. An error before COMMIT rolls back and leaves the YAML unwritten; a
 * failed COMMIT restores the YAML text. Every UPDATE matches only the old key,
 * so a re-run after success (resume mode) changes no row, and the YAML write
 * is a no-op when the rename is already in it.
 *
 * `events.payload.projectKey` is append-only history and is never rewritten
 * (PRD decision 10). Tables a store creates lazily (the browser tables,
 * `managed_bot_projects`, `project_personal`, `project_tags`, `project_seen`) are skipped when absent.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { openDatabase, type SqliteDatabase } from '../database/driver.js';
import type { RegistryRewrite } from '../projects/rename-key/registry.js';
import type { RenameKeyContext, RenameKeyStep, RenameKeyStepPreflight } from '../projects/rename-key/types.js';
import { OVERDECK_DB_FILENAME } from './paths.js';

interface KeyColumn {
  table: string;
  column: string;
  /** Extra filter, for tables whose key column holds other kinds of ids too. */
  where?: string;
  /** True when a uniqueness rule includes the column: rows already under the new key refuse the rename. */
  unique?: boolean;
}

/** Every overdeck.db column keyed by a project's registration key (PRD section 6.B). */
export const PROJECT_KEY_COLUMNS: readonly KeyColumn[] = [
  { table: 'projects', column: 'id', unique: true },
  { table: 'workspaces', column: 'project_id' },
  { table: 'project_targets', column: 'project_id', unique: true },
  { table: 'pinned_docs', column: 'scope_id', where: "scope = 'project'", unique: true },
  { table: 'conversations', column: 'project_key' },
  { table: 'merge_queue', column: 'project_key' },
  { table: 'merge_sets', column: 'project_key' },
  { table: 'release_sets', column: 'project_key' },
  { table: 'pending_auto_merges', column: 'project_key' },
  { table: 'transcript_checkpoints', column: 'project_id' },
  { table: 'project_personal', column: 'project_key', unique: true },
  { table: 'project_tags', column: 'project_key', unique: true },
  { table: 'project_seen', column: 'project_key', unique: true },
  // PAN-8186: the grants of bots on this computer; a linked computer's project keys are its own.
  { table: 'managed_bot_projects', column: 'project_key', where: 'host_local = 1', unique: true },
  // PAN-8188: the project a chat of such a bot works on.
  { table: 'managed_bot_chats', column: 'project_key', where: 'host_local = 1' },
  // PAN-8189: the facts such a bot shares about a project.
  { table: 'managed_bot_memory', column: 'project_key', where: 'host_local = 1' },
  // PAN-8190: the project an item of such a bot is about.
  { table: 'managed_bot_items', column: 'project_key', where: 'host_local = 1' },
  // PAN-8191: the project of work that was sent to such a bot.
  { table: 'managed_bot_work', column: 'project_key', where: 'host_local = 1' },
  // PAN-8192: the project a rule of such a bot works on.
  { table: 'managed_bot_rules', column: 'project_key', where: 'host_local = 1' },
  // PAN-8193: what such a bot suggests to do next, and to change in its memory. Only bots of this computer do that.
  { table: 'managed_bot_next_steps', column: 'project_key' },
  { table: 'managed_bot_tidy_changes', column: 'project_key' },
  { table: 'managed_bot_tidy_seen', column: 'project_key', unique: true },
  // PAN-8189: the connected tools of bots, whose servers are those of a project of this computer.
  { table: 'managed_bot_accounts', column: 'project_key' },
  { table: 'managed_bot_tool_grants', column: 'project_key' },
  { table: 'managed_bot_suggestions', column: 'project_key' },
  { table: 'browser_history', column: 'project_key', unique: true },
  { table: 'browser_profiles', column: 'owner_ref', where: "owner_kind = 'project'" },
  { table: 'browser_profile_bindings', column: 'scope_ref', where: "scope_kind = 'project'", unique: true },
];

function dbPathOf(ctx: RenameKeyContext): string {
  return join(ctx.overdeckHome, OVERDECK_DB_FILENAME);
}

function tableExists(db: SqliteDatabase, table: string): boolean {
  return db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== undefined;
}

function filter(column: KeyColumn): string {
  return `\`${column.column}\` = ?${column.where ? ` AND ${column.where}` : ''}`;
}

function countRows(db: SqliteDatabase, column: KeyColumn, key: string): number {
  const row = db.prepare(`SELECT COUNT(*) AS n FROM \`${column.table}\` WHERE ${filter(column)}`).get<{ n: number }>(key);
  return Number(row?.n ?? 0);
}

export const DB_RENAME_STEP_NAME = 'overdeck.db + projects.yaml';

export function dbRenameStep(registry: RegistryRewrite): RenameKeyStep {
  return {
    name: DB_RENAME_STEP_NAME,
    async preflight(ctx): Promise<RenameKeyStepPreflight> {
      const step = DB_RENAME_STEP_NAME;
      const path = dbPathOf(ctx);
      if (!existsSync(path)) return { step, count: 0, detail: 'no overdeck.db' };
      const db = openDatabase(path, { readOnly: true });
      try {
        let count = 0;
        const conflicts: string[] = [];
        for (const column of PROJECT_KEY_COLUMNS) {
          if (!tableExists(db, column.table)) continue;
          const old = countRows(db, column, ctx.oldKey);
          count += old;
          // A resumed run's rows under the new key are the renamed ones; refuse only when both exist.
          if (column.unique && old > 0 && countRows(db, column, ctx.newKey) > 0) {
            conflicts.push(`${column.table}.${column.column} already has rows for "${ctx.newKey}"`);
          }
        }
        return conflicts.length > 0 ? { step, count, refusal: conflicts.join('; ') } : { step, count };
      } finally {
        db.close();
      }
    },
    async apply(ctx) {
      const path = dbPathOf(ctx);
      if (!existsSync(path)) {
        await registry.write();
        return;
      }
      const db = openDatabase(path);
      try {
        db.pragma('foreign_keys = ON');
        db.exec('BEGIN IMMEDIATE');
        try {
          db.exec('PRAGMA defer_foreign_keys = ON');
          for (const column of PROJECT_KEY_COLUMNS) {
            if (!tableExists(db, column.table)) continue;
            db.prepare(`UPDATE \`${column.table}\` SET \`${column.column}\` = ? WHERE ${filter(column)}`).run(ctx.newKey, ctx.oldKey);
          }
          await registry.write();
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
        try {
          db.exec('COMMIT');
        } catch (error) {
          try {
            db.exec('ROLLBACK');
          } catch {
            // SQLite may already have rolled the transaction back.
          }
          await registry.restore();
          throw error;
        }
      } finally {
        db.close();
      }
    },
  };
}
