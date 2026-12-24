/**
 * PAN-7135: what a read report writes. Apart from conversation-read-state.ts,
 * which conversation-reads.ts imports, so the two do not form an import cycle.
 */
import { canBeUnread, conversationNewsAt, listReadMarks, READ_FIELDS, unreadFields, type UnreadFields } from './conversation-read-state.js';
import { resolveSessionFile } from './conversation-reads.js';
import { getConversationByName } from './conversations.js';
import { getOverdeckDatabase } from './infra.js';

/** `read`: it came into view, or **Mark as read**. `seen`: it was in view until now. `unread`: **Mark as unread**. */
export type ReadAction = 'read' | 'seen' | 'unread';

/**
 * Store what a report changes, and nothing else (NFR-1): `read_at` moves only
 * when news lies between the read time and the arrival of the report. The
 * UPDATE repeats that condition, so simultaneous viewers cause one write.
 * Only `read` clears the operator's own mark (D-8). Null: no such conversation.
 */
export async function applyReadAction(name: string, action: ReadAction, receivedAtMs: number): Promise<UnreadFields | null> {
  const conv = getConversationByName(name);
  const mark = listReadMarks([name]).get(name);
  if (!conv || !mark) return null;
  if (!canBeUnread(conv)) return READ_FIELDS;
  const db = getOverdeckDatabase();
  if (action === 'unread') {
    db.prepare('UPDATE conversations SET marked_unread = 1 WHERE name = ? AND marked_unread = 0').run(name);
    return unreadFields(conv, listReadMarks([name]).get(name), null);
  }

  const newsAtMs = await conversationNewsAt(conv, mark, resolveSessionFile);
  const clear = action === 'read' ? 1 : 0;
  const moved = newsAtMs !== null && newsAtMs <= receivedAtMs && db
    .prepare(
      `UPDATE conversations SET read_at = ?, marked_unread = CASE WHEN ? THEN 0 ELSE marked_unread END
       WHERE name = ? AND (read_at IS NULL OR read_at < ?)`,
    )
    .run(receivedAtMs, clear, name, newsAtMs).changes > 0;
  if (clear && !moved) {
    db.prepare('UPDATE conversations SET marked_unread = 0 WHERE name = ? AND marked_unread = 1').run(name);
  }
  return unreadFields(conv, listReadMarks([name]).get(name), newsAtMs);
}
