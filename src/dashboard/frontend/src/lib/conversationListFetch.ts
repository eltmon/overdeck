/**
 * conversationListFetch (PAN-7177) — the one reader of `GET /api/conversations`.
 *
 * The first read gets the whole list and its mark. Each later one sends the mark
 * and gets only the rows that changed since. Without a mark in the answer (an
 * older server), and for a mark the server does not know (it was restarted, or
 * the phone shows another machine), the answer is the whole list.
 */
import type { Conversation } from '../components/CommandDeck/conversation-types';
import { fetchWithTimeout } from './apiFetch';

const LIST_MARK_HEADER = 'x-overdeck-list-mark';

/** As the server sent it: never what a page changed in its own cache ahead of the server. */
let held: { mark: string; rows: Conversation[] } | null = null;

interface Delta { changed: Conversation[]; order?: string[] }

/** The list after `delta`, or null when it names a row that nobody has. */
export function applyConversationListDelta(rows: readonly Conversation[], { changed, order }: Delta): Conversation[] | null {
  const byName = new Map([...rows, ...changed].map((row) => [row.name, row]));
  const next = (order ?? rows.map((row) => row.name)).map((name) => byName.get(name));
  return next.every((row) => row !== undefined) ? next : null;
}

export async function fetchConversations(): Promise<Conversation[]> {
  const asked = held;
  const res = await fetchWithTimeout('/api/conversations', { headers: { [LIST_MARK_HEADER]: asked?.mark ?? 'new' } });
  if (!res.ok) throw new Error('Failed to fetch conversations');
  const mark = res.headers?.get(LIST_MARK_HEADER) ?? null;
  const body = await res.json() as Conversation[] | Delta;
  if (mark === null) {
    held = null;
    return body as Conversation[];
  }
  const rows = Array.isArray(body) ? body : asked && applyConversationListDelta(asked.rows, body);
  held = rows && { mark, rows };
  // Never a list with a hole in it: ask for the whole one.
  return rows ?? fetchConversations();
}
