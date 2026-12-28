/** PAN-7670: what "My questions" stores in overdeck.db. Imports nothing: infra.ts loads it. */

/** `app_settings` key: the first open with this version, in epoch ms. Every older answer counts as seen. */
export const ANSWERS_BASELINE_SETTING = 'conversations.answers_baseline_at';

/** Records of the time before the baseline that name an agent as the operator. */
const WRONG_SENDERS = `NOT EXISTS (SELECT 1 FROM \`app_settings\` WHERE \`key\` = '${ANSWERS_BASELINE_SETTING}')
      AND \`origin\` = 'typed'
      AND \`sender\` IN (SELECT \`sender\` FROM \`message_origins\` WHERE \`sender\` GLOB 'conv-operator-*' GROUP BY \`sender\` HAVING COUNT(*) = 1)
      AND (\`preview\` GLOB '*[0-9][0-9][0-9][0-9]*' OR \`preview\` GLOB '*#[0-9]*')
      AND instr(\`preview\`, '?') = 0`;

/**
 * `conversation_seen_answers` has the answers that the operator has seen (`conversation-seen-answers.ts`), and
 * `conversation_done_questions` the questions back that were marked Done (`conversation-done-questions.ts`, PAN-7734).
 *
 * Idempotent, and the order matters: the correction runs only while the baseline is missing.
 *
 * Agents that cleared `OVERDECK_AGENT_ID` were recorded as the operator. Each of their `pan tell`
 * processes sent one message, which names an issue or a pull request and asks nothing. The sender
 * id stays on the row, so a corrected record can be traced.
 */
export const CONVERSATION_QUESTIONS_TOP_UPS: readonly string[] = [
  `UPDATE \`message_origins\` SET \`origin\` = 'agent', \`sender_name\` = 'Another agent' WHERE ${WRONG_SENDERS}`,
  // After a correction that failed there is no baseline, so the next open tries again.
  `INSERT OR IGNORE INTO \`app_settings\` (\`key\`, \`value\`, \`updated_at\`)
    SELECT '${ANSWERS_BASELINE_SETTING}', CAST(CAST(strftime('%s','now') AS INTEGER) * 1000 AS TEXT), CAST(strftime('%s','now') AS INTEGER) * 1000
    WHERE NOT EXISTS (SELECT 1 FROM \`message_origins\` WHERE ${WRONG_SENDERS})`,
  'CREATE TABLE IF NOT EXISTS `conversation_seen_answers` (`conversation_id` text NOT NULL, `message_id` text NOT NULL, `seen_at` integer NOT NULL, PRIMARY KEY(`conversation_id`, `message_id`), FOREIGN KEY (`conversation_id`) REFERENCES `conversations`(`id`) ON UPDATE no action ON DELETE cascade)',
  'CREATE TABLE IF NOT EXISTS `conversation_done_questions` (`conversation_id` text NOT NULL, `message_id` text NOT NULL, `done_at` integer NOT NULL, PRIMARY KEY(`conversation_id`, `message_id`), FOREIGN KEY (`conversation_id`) REFERENCES `conversations`(`id`) ON UPDATE no action ON DELETE cascade)',
];
