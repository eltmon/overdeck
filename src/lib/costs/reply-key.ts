/**
 * Tell replies apart that have no request id (PAN-7848).
 *
 * Models of other providers in Claude Code send none. The transcript still has the message id, but rows from before
 * PAN-7828 have no id at all. They are recognised by their session, model and token counts, and not by their time: the
 * recorder stored the time of its hook, up to a minute after the transcript line.
 */
import { getOverdeckDatabase } from '../overdeck/infra.js';

/** `tokens`: input, output, cache read, cache write. */
export function replyKey(model: string | null | undefined, tokens: ReadonlyArray<number | null | undefined>): string {
  return `${model ?? ''}|${tokens.map((count) => count ?? 0).join(',')}`;
}

/** The `replyKey` of every row of this session that has no request id. */
export function repliesStoredWithoutId(sessionId: string): ReadonlySet<string> {
  const rows = getOverdeckDatabase()
    .prepare('SELECT DISTINCT model, input, output, cache_read, cache_write FROM cost_events WHERE session_id = ? AND request_id IS NULL')
    .all(sessionId) as Array<{ model: string | null; input: number | null; output: number | null; cache_read: number | null; cache_write: number | null }>;
  return new Set(rows.map((row) => replyKey(row.model, [row.input, row.output, row.cache_read, row.cache_write])));
}
