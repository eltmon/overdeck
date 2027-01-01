/** Shared list/detail projection, including immutable successor provenance. */
export interface LegacyConversationRow {
  legacy_id: number;
  id: string;
  name: string;
  cwd: string;
  issue_id: string | null;
  harness: string | null;
  model: string | null;
  effort: string | null;
  title: string | null;
  title_source: string | null;
  created_at: number | Date;
  archived_at: number | Date | null;
  handoff_doc_path: string | null;
  handoff_target_conv_id: string | null;
  cleared_to_conv_id: string | null;
  claude_session_id: string | null;
  tmux_session: string | null;
  status: string | null;
  ended_at: number | null;
  last_attached_at: number | null;
  session_file: string | null;
  total_cost: number | null;
  total_tokens: number | null;
  fork_status: string | null;
  fork_error: string | null;
  fork_retry_count: number | null;
  fork_request: string | null;
  fork_fallback_reason: string | null;
  delivery_method: string | null;
  spawn_error: string | null;
  workspace_id: string | null;
  project_key: string | null;
  bare_context: number | null;
  skip_claude_md: number | null;
  skill_overrides: string | null;
  parent_conversation_id: string | null;
  parent_legacy_id: number | null;
  parent_name: string | null;
  direct_successor_count: number;
  /** PAN-7110 D-7: archived direct children, with the list's own name and origin filter. */
  archived_child_count: number;
  original_parent_conversation_id: string | null;
  original_parent_legacy_id: number | null;
  original_parent_label: string | null;
  gauntlet_run: string | null;
  lane_key: string | null;
  lane_role: string | null;
  critic_of_legacy_id: number | null;
  critic_of_name: string | null;
  origin: string | null;
  vault_owner_label: string | null;
  environment_id: string | null;
  released_to: string | null;
  started_by: string | null;
  awaiting_start: string | null;
}

/**
 * PAN-7110 D-7: archived direct children of `c`, with the list's own name and
 * origin filter. A correlated count on `conversations_parent_idx`.
 */
export const ARCHIVED_CHILD_COUNT_SQL = `(SELECT COUNT(*) FROM conversations a
      WHERE a.parent_conversation_id = c.id AND a.archived_at IS NOT NULL AND a.origin <> 'vault'
        AND a.name NOT LIKE 'agent-%' AND a.name NOT LIKE 'planning-%' AND a.name NOT LIKE 'specialist-%')`;

export const LEGACY_CONVERSATION_SELECT = `
  SELECT
    c.rowid AS legacy_id,
    c.id,
    c.name,
    c.cwd,
    c.issue_id,
    c.harness,
    c.model,
    c.effort,
    c.title,
    c.title_source,
    c.created_at,
    c.archived_at,
    c.handoff_doc_path,
    c.handoff_target_conv_id,
    c.cleared_to_conv_id,
    c.tmux_session,
    c.status,
    c.ended_at,
    c.last_attached_at,
    c.session_file,
    c.total_cost,
    c.total_tokens,
    c.fork_status,
    c.fork_error,
    c.fork_retry_count,
    c.fork_request,
    c.fork_fallback_reason,
    c.delivery_method,
    c.spawn_error,
    c.workspace_id,
    c.project_key,
    c.bare_context,
    c.skip_claude_md,
    c.skill_overrides,
    c.parent_conversation_id,
    p.rowid AS parent_legacy_id,
    p.name AS parent_name,
    (SELECT COUNT(*) FROM conversations child WHERE child.parent_conversation_id = c.id AND child.lane_key IS NULL) AS direct_successor_count,
    ${ARCHIVED_CHILD_COUNT_SQL} AS archived_child_count,
    c.original_parent_conversation_id,
    c.original_parent_label,
    original.rowid AS original_parent_legacy_id,
    c.gauntlet_run,
    c.lane_key,
    c.lane_role,
    b.rowid AS critic_of_legacy_id,
    b.name AS critic_of_name,
    c.origin,
    c.vault_owner_label,
    c.environment_id,
    c.released_to,
    c.started_by,
    c.awaiting_start,
    (
      SELECT cf.locator
      FROM conversation_files cf
      WHERE cf.conversation_id = c.id
      ORDER BY (cf.harness = 'claude-code') DESC, cf.created_at DESC, cf.id DESC
      LIMIT 1
    ) AS claude_session_id
  FROM conversations c
  LEFT JOIN conversations original ON original.id = c.original_parent_conversation_id
  LEFT JOIN conversations p ON p.id = c.parent_conversation_id
  LEFT JOIN conversations b ON b.id = c.critic_of_conversation_id
`;
