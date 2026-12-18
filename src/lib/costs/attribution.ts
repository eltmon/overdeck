import { isFlywheelConversationName } from '../flywheel/constants.js';
import { findConversationForCostSession } from '../overdeck/conversations.js';
import { getOverdeckDatabase } from '../overdeck/infra.js';

export const NO_ISSUE_BUCKETS = {
  conversations: 'CONVERSATIONS',
  flywheel: 'FLYWHEEL',
  unattributed: 'UNATTRIBUTED',
} as const;

export type NoIssueBucket = typeof NO_ISSUE_BUCKETS[keyof typeof NO_ISSUE_BUCKETS];

export type ConversationSessionLookup = (input: {
  sessionId?: string | null;
  agentId?: string | null;
}) => { name: string } | null;

export function classifySessionBucket(
  input: { sessionId?: string | null; agentId?: string | null },
  lookup: ConversationSessionLookup,
): NoIssueBucket {
  const conversation = lookup(input);
  if (!conversation) return NO_ISSUE_BUCKETS.unattributed;
  if (isFlywheelConversationName(conversation.name)) return NO_ISSUE_BUCKETS.flywheel;
  return NO_ISSUE_BUCKETS.conversations;
}

interface UnknownCostSessionRow {
  sessionId: string | null;
  agentId: string | null;
}

export function reclassifyUnknownCostEvents(): { updated: number } {
  const db = getOverdeckDatabase();
  const rows = db.prepare(
    `SELECT DISTINCT session_id AS sessionId, agent_id AS agentId
     FROM cost_events
     WHERE issue_id = 'UNKNOWN'`,
  ).all() as UnknownCostSessionRow[];
  // PAN-6436: no UNKNOWN rows (the common case) takes no write lock.
  if (rows.length === 0) return { updated: 0 };

  // Classify before taking the write lock; the lookups only read.
  const classified = rows.map((row) => ({
    row,
    bucket: classifySessionBucket(row, findConversationForCostSession),
  }));
  const update = db.prepare(
    `UPDATE cost_events
     SET issue_id = ?
     WHERE issue_id = 'UNKNOWN'
       AND session_id IS ?
       AND agent_id IS ?`,
  );
  let updated = 0;
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const { row, bucket } of classified) {
      const result = update.run(bucket, row.sessionId, row.agentId);
      updated += result.changes;
    }
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* no active transaction */ }
    throw err;
  }
  return { updated };
}
