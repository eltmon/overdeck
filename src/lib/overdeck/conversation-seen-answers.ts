/**
 * PAN-7670: which answers of a conversation the operator has seen. Only the looking is stored. An answer is
 * new when it came after `answersNewSince` and its id is not among the seen ones.
 */
import { ANSWERS_BASELINE_SETTING } from './conversation-questions-schema.js';
import { getOverdeckDatabase } from './infra.js';

/** The id of the row that **Mark as read** leaves: every answer until its `seen_at` was seen. No message has this id. */
const EVERY_ANSWER = '';

const baselineOf = (value: string | null | undefined): number | null => Number(value) || null;

/** The first start with this version (epoch ms). Null when the setting is broken: then nothing is new. */
export function answersBaseline(): number | null {
  return baselineOf(getOverdeckDatabase().prepare('SELECT value FROM app_settings WHERE key = ?').get<{ value: string }>(ANSWERS_BASELINE_SETTING)?.value);
}

/** The latest of the baseline, the start of the conversation and the last **Mark as read** (epoch ms). Null: nothing is new. */
export function answersNewSince(name: string): number | null {
  const row = getOverdeckDatabase()
    .prepare(
      `SELECT c.created_at, (SELECT value FROM app_settings WHERE key = ?) AS baseline,
              (SELECT seen_at FROM conversation_seen_answers WHERE conversation_id = c.id AND message_id = ?) AS all_seen_at
       FROM conversations c WHERE c.name = ?`,
    )
    .get<{ created_at: number; baseline: string | null; all_seen_at: number | null }>(ANSWERS_BASELINE_SETTING, EVERY_ANSWER, name);
  const baseline = baselineOf(row?.baseline);
  return row && baseline !== null ? Math.max(baseline, row.created_at, row.all_seen_at ?? 0) : null;
}

/** The ids of the messages that answered and were seen since the last **Mark as read**. */
export function listSeenAnswers(name: string): Set<string> {
  const rows = getOverdeckDatabase()
    .prepare('SELECT message_id FROM conversation_seen_answers WHERE conversation_id = (SELECT id FROM conversations WHERE name = ?) AND message_id <> ?')
    .all<{ message_id: string }>(name, EVERY_ANSWER);
  return new Set(rows.map((row) => row.message_id));
}

/** The one rule. The caller asks it only for a conversation that can be unread. */
export function newAnswerRule(name: string): (answer: { messageId: string; at: string }) => boolean {
  const since = answersNewSince(name);
  if (since === null) return () => false;
  const seen = listSeenAnswers(name);
  return ({ messageId, at }) => Date.parse(at) > since && !seen.has(messageId);
}

/** `'all'`: every answer until `seenAtMs`. */
export function markAnswersSeen(name: string, answers: readonly string[] | 'all', seenAtMs: number): void {
  const db = getOverdeckDatabase();
  const insert = db.prepare(
    `INSERT INTO conversation_seen_answers (conversation_id, message_id, seen_at)
     SELECT id, ?, ? FROM conversations WHERE name = ?
     ON CONFLICT (conversation_id, message_id) DO NOTHING`,
  );
  db.transaction(() => {
    if (answers === 'all') {
      // Reports can arrive out of order: what was seen after this one stays, also a later "all".
      db.prepare('DELETE FROM conversation_seen_answers WHERE conversation_id = (SELECT id FROM conversations WHERE name = ?) AND seen_at <= ?').run(name, seenAtMs);
      insert.run(EVERY_ANSWER, seenAtMs, name);
    } else {
      for (const messageId of answers) insert.run(messageId, seenAtMs, name);
    }
  })();
}
