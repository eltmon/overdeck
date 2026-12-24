/**
 * PAN-5849: who started a conversation row — `operator`, `agent`, `pipeline`
 * or `unknown` — written once when `createConversation` inserts the row
 * (`started_by`, plus `started_by_conversation_id`, the starter row's id for
 * `agent`). Rows older than the column get the backfill below, which never
 * writes `operator`. Read by the palette's conversation search and by the
 * conversation list (GET /api/conversations, PAN-6825).
 * Not the same fact as `started_by_environment_id` (which machine, PAN-4651)
 * or an agent's `startedBy` state token (src/lib/agents/provenance.ts).
 * This module never imports infra.js: infra.ts imports it.
 */
import type { SqliteDatabase } from '../database/driver.js';
import { FLYWHEEL_CONVERSATION_SESSION } from '../flywheel/constants.js';

export type ConversationStartedBy = 'operator' | 'agent' | 'pipeline' | 'unknown';

export const CONVERSATION_STARTED_BY_VALUES: readonly ConversationStartedBy[] = ['operator', 'agent', 'pipeline', 'unknown'];

export interface ConversationStartOrigin {
  startedBy: ConversationStartedBy;
  /** For `agent`: the starter's conversation name, tmux session or agent id. */
  callerName?: string | null;
}

/** Pipeline agent rows: work, planning and specialist agents. */
export const PIPELINE_CONVERSATION_NAME = /^(agent|planning|specialist)-/;

/** A sender id the CLI sets from `OVERDECK_AGENT_ID` (`senderFromEnv`). */
const SENDER_ID = /^[A-Za-z0-9._:/-]{1,200}$/;

/** The sender id an operator shell sends (`conv-operator-<pid>`). */
const OPERATOR_SENDER_PREFIX = 'conv-operator-';

export function isConversationStartedBy(value: unknown): value is ConversationStartedBy {
  return typeof value === 'string' && (CONVERSATION_STARTED_BY_VALUES as readonly string[]).includes(value);
}

/**
 * D2: the origin of a row created by code with no request behind it. The
 * Flywheel is the operator's; a lane belongs to the conversation that launched
 * it; pipeline names are pipeline; anything else is unknown (no label, never a
 * wrong one).
 */
export function defaultConversationStartOrigin(input: { name: string; lane: boolean; parentName?: string }): ConversationStartOrigin {
  if (input.name === FLYWHEEL_CONVERSATION_SESSION) return { startedBy: 'operator' };
  if (input.lane) return { startedBy: 'agent', callerName: input.parentName ?? null };
  if (PIPELINE_CONVERSATION_NAME.test(input.name)) return { startedBy: 'pipeline' };
  return { startedBy: 'unknown' };
}

/** D1 step 4: the origin the `x-overdeck-sender` header names; null when there is no header. */
export function startOriginForSender(sender: string | undefined): ConversationStartOrigin | null {
  const id = sender?.trim() ?? '';
  if (!id) return null;
  if (id.startsWith(OPERATOR_SENDER_PREFIX)) return { startedBy: 'operator' };
  if (!SENDER_ID.test(id)) return { startedBy: 'unknown' };
  return { startedBy: 'agent', callerName: id };
}

/** Name first, then tmux session (active rows first, newest first); null when nothing matches. */
export function resolveStarterConversationId(db: SqliteDatabase, callerName: string | null | undefined): string | null {
  const name = callerName?.trim();
  if (!name) return null;
  const byName = db.prepare('SELECT id FROM conversations WHERE name = ?').get<{ id: string }>(name);
  if (byName) return byName.id;
  const bySession = db
    .prepare(
      "SELECT id FROM conversations WHERE tmux_session = ? ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END, created_at DESC LIMIT 1",
    )
    .get<{ id: string }>(name);
  return bySession?.id ?? null;
}

/** D3: classify rows that predate `started_by`. Idempotent; never writes `operator`. */
export const CONVERSATION_STARTED_BY_BACKFILL_SQL = `UPDATE conversations SET started_by = CASE
    WHEN name LIKE 'agent-%' OR name LIKE 'planning-%' OR name LIKE 'specialist-%' THEN 'pipeline'
    WHEN parent_conversation_id IS NOT NULL OR critic_of_conversation_id IS NOT NULL
      OR lane_key IS NOT NULL OR gauntlet_run IS NOT NULL
      OR (json_valid(fork_request) AND json_extract(fork_request, '$.parentConversationName') IS NOT NULL) THEN 'agent'
    ELSE 'unknown' END
  WHERE started_by IS NULL`;

/** Who started the row and the starter row, then the backfill (no REFERENCES: vacateConversationName deletes rows). */
export const CONVERSATION_STARTED_BY_TOP_UPS: readonly string[] = [
  'ALTER TABLE `conversations` ADD COLUMN `started_by` text',
  'ALTER TABLE `conversations` ADD COLUMN `started_by_conversation_id` text',
  CONVERSATION_STARTED_BY_BACKFILL_SQL,
];
