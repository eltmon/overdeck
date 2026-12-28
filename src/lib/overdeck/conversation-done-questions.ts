/**
 * PAN-7734: the questions of the agent that the operator marked **Done** in "My questions". Each has the id of the
 * text that asked it first. They have a table of their own, because **Mark as read** deletes seen answers.
 */
import { getOverdeckDatabase } from './infra.js';

export function markQuestionsDone(name: string, messageIds: readonly string[], atMs: number): void {
  const db = getOverdeckDatabase();
  const insert = db.prepare(
    `INSERT INTO conversation_done_questions (conversation_id, message_id, done_at)
     SELECT id, ?, ? FROM conversations WHERE name = ?
     ON CONFLICT (conversation_id, message_id) DO NOTHING`,
  );
  db.transaction(() => {
    for (const messageId of messageIds) insert.run(messageId, atMs, name);
  })();
}

/** When each question was marked (epoch ms), by the id of the text that asked it. */
export function listDoneQuestions(name: string): Map<string, number> {
  const rows = getOverdeckDatabase()
    .prepare('SELECT message_id, done_at FROM conversation_done_questions WHERE conversation_id = (SELECT id FROM conversations WHERE name = ?)')
    .all<{ message_id: string; done_at: number }>(name);
  return new Map(rows.map((row) => [row.message_id, row.done_at]));
}
