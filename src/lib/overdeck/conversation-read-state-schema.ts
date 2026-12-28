/** PAN-7135: the read-state columns of `conversations`. infra.ts imports it, so it imports only DDL. */
import { CONVERSATION_QUESTIONS_TOP_UPS } from './conversation-questions-schema.js';

/** `app_settings` key: the first open with this version, in epoch ms. Everything older counts as read. */
export const READ_BASELINE_SETTING = 'conversations.read_baseline_at';

/**
 * Idempotent. `read_at` (epoch ms) is null until news was first seen; `marked_unread` is the
 * operator's own mark. `INSERT OR IGNORE` keeps the first baseline, so no row is rewritten.
 */
export const CONVERSATION_READ_STATE_TOP_UPS: readonly string[] = [
  'ALTER TABLE `conversations` ADD COLUMN `read_at` integer',
  'ALTER TABLE `conversations` ADD COLUMN `marked_unread` integer NOT NULL DEFAULT 0',
  `INSERT OR IGNORE INTO \`app_settings\` (\`key\`, \`value\`, \`updated_at\`) VALUES ('${READ_BASELINE_SETTING}', CAST(CAST(strftime('%s','now') AS INTEGER) * 1000 AS TEXT), CAST(strftime('%s','now') AS INTEGER) * 1000)`,
  ...CONVERSATION_QUESTIONS_TOP_UPS,
];
