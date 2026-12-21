/**
 * PAN-6966: the lean read behind `pan conv tree`. One statement returns every
 * conversation row's link columns, archived rows included (the tree walks
 * through them), Session Vault browse copies excluded. The scope rule itself is
 * the pure `conversations/conversation-scope-tree.ts`. Read-only.
 */
import type { ScopeTreeRow } from '../conversations/conversation-scope-tree.js';
import { toIso } from './conversations.js';
import { getOverdeckDatabase } from './infra.js';

interface ScopeTreeDbRow {
  number: number;
  uuid: string;
  name: string;
  title: string | null;
  status: string;
  archived_at: number | null;
  created_at: number;
  cwd: string;
  project_key: string | null;
  issue_id: string | null;
  harness: string | null;
  tmux_session: string | null;
  lane_key: string | null;
  lane_role: string | null;
  parent_conversation_id: string | null;
  original_parent_conversation_id: string | null;
  cleared_to_conv_id: string | null;
  handoff_target_conv_id: string | null;
  critic_of_conversation_id: string | null;
  started_by_conversation_id: string | null;
}

export function listScopeTreeRows(): ScopeTreeRow[] {
  const rows = getOverdeckDatabase()
    .prepare(
      `SELECT c.rowid AS number, c.id AS uuid, c.name, c.title, c.status, c.archived_at, c.created_at, c.cwd,
              c.project_key, c.issue_id, c.harness, c.tmux_session, c.lane_key, c.lane_role,
              c.parent_conversation_id, c.original_parent_conversation_id, c.cleared_to_conv_id,
              c.handoff_target_conv_id, c.critic_of_conversation_id, c.started_by_conversation_id
       FROM conversations c
       WHERE c.origin <> 'vault'
       ORDER BY c.created_at ASC, c.rowid ASC`,
    )
    .all() as ScopeTreeDbRow[];
  return rows.map((row) => ({
    number: row.number,
    uuid: row.uuid,
    name: row.name,
    title: row.title,
    status: row.status,
    archivedAt: toIso(row.archived_at),
    createdAt: toIso(row.created_at) ?? '',
    cwd: row.cwd,
    projectKey: row.project_key,
    issueId: row.issue_id,
    harness: row.harness,
    tmuxSession: row.tmux_session,
    laneKey: row.lane_key,
    laneRole: row.lane_role,
    parentUuid: row.parent_conversation_id,
    originalParentUuid: row.original_parent_conversation_id,
    clearedToUuid: row.cleared_to_conv_id,
    handoffTargetUuid: row.handoff_target_conv_id,
    criticOfUuid: row.critic_of_conversation_id,
    starterUuid: row.started_by_conversation_id,
  }));
}
