/**
 * Indexes for hot `overdeck.db` queries (PAN-6436). The same DDL is in
 * `drizzle/overdeck/0000_overdeck_init.sql` for fresh databases; this list is
 * the runtime top-up for existing ones, applied by `ensureRuntimeIndexesSync`
 * after `ensureWorkspaceTablesSync` (which creates `workspaces`).
 *
 * Imports nothing from `infra.ts`, which imports this module.
 */
export const OVERDECK_PERFORMANCE_INDEX_DDL: readonly string[] = [
  // getConversationByTmuxSession / getSupervisedConversationByTmuxSession, every 3 s per pane.
  'CREATE INDEX IF NOT EXISTS `conversations_tmux_session_idx` ON `conversations` (`tmux_session`) WHERE `tmux_session` IS NOT NULL',
  // getWorkspaceForIssue on every EventStore emit. Same DDL as PAN-6439 — keep byte-identical.
  "CREATE INDEX IF NOT EXISTS `idx_workspace_issue_active` ON `workspaces` (`issue_id`) WHERE `kind` = 'issue' AND `is_archived` = 0",
  // EventStore.compact: DELETE FROM events WHERE timestamp < ?
  'CREATE INDEX IF NOT EXISTS `events_timestamp_idx` ON `events` (`timestamp`)',
  // EventStore queryByType / queryByTypesSince / latest-per-issue: WHERE type = ? … ORDER BY sequence
  'CREATE INDEX IF NOT EXISTS `events_type_seq_idx` ON `events` (`type`, `sequence`)',
  // EventStore.compact: DELETE FROM event_idempotency WHERE created_at < ?
  'CREATE INDEX IF NOT EXISTS `event_idempotency_created_at_idx` ON `event_idempotency` (`created_at`)',
];

export const OVERDECK_PERFORMANCE_INDEX_NAMES = [
  'conversations_tmux_session_idx',
  'idx_workspace_issue_active',
  'events_timestamp_idx',
  'events_type_seq_idx',
  'event_idempotency_created_at_idx',
] as const;
