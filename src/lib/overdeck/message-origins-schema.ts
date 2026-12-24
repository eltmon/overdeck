/**
 * DDL of `message_origins` (PAN-7204), applied by `infra.ts` to existing
 * databases. The same DDL is in `drizzle/overdeck/0000_overdeck_init.sql` for
 * fresh ones. Imports nothing, because `infra.ts` imports this module.
 */
export const MESSAGE_ORIGINS_DDL: readonly string[] = [
  'CREATE TABLE IF NOT EXISTS `message_origins` (`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL, `session` text NOT NULL, `preview` text NOT NULL, `origin` text NOT NULL, `sender` text, `sender_name` text, `sent_at` integer NOT NULL, `message_id` text)',
  'CREATE INDEX IF NOT EXISTS `idx_message_origins_preview` ON `message_origins` (`session`, `preview`, `sent_at`)',
  'CREATE INDEX IF NOT EXISTS `idx_message_origins_message` ON `message_origins` (`message_id`)',
];
