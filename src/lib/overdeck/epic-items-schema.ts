/**
 * DDL of `epic_items` (PAN-7138), applied by `infra.ts` to existing databases.
 * The same DDL is in `drizzle/overdeck/0000_overdeck_init.sql` for fresh ones.
 * Imports nothing, because `infra.ts` imports this module.
 *
 * `target` is '' when a kind has none: SQLite never finds two NULLs equal, so a
 * NULL there would let the same row in twice.
 */
export const EPIC_ITEMS_DDL: readonly string[] = [
  'CREATE TABLE IF NOT EXISTS `epic_items` (`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL, `epic_key` text NOT NULL, `kind` text NOT NULL, `subject` text NOT NULL, `target` text NOT NULL DEFAULT \'\', `until` text, `confirmed_at` integer, `merge_commit` text, `snapshot_json` text, `created_at` integer NOT NULL, UNIQUE (`epic_key`, `kind`, `subject`, `target`))',
  'CREATE INDEX IF NOT EXISTS `idx_epic_items_pair` ON `epic_items` (`kind`, `subject`, `target`)',
];
