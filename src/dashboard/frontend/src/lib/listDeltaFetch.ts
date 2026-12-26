/**
 * listDeltaFetch (PAN-7177) — reads a long list once, and after that only what
 * changed in it.
 *
 * The first read gets the whole list and its mark. Each later one sends the mark
 * and gets only the rows that changed since. Without a mark in the answer (an
 * older server), and for a mark the server does not know (it was restarted, or
 * the phone shows another machine), the answer is the whole list. The server's
 * side is `services/list-delta.ts`.
 */
import { fetchWithTimeout } from './apiFetch';

const LIST_MARK_HEADER = 'x-overdeck-list-mark';

interface Delta<Row> { changed: Row[]; order?: string[] }

/** The list after `delta`, or null when it names a row that nobody has. */
export function applyListDelta<Row>(rows: readonly Row[], { changed, order }: Delta<Row>, keyOf: (row: Row) => string): Row[] | null {
  const byKey = new Map([...rows, ...changed].map((row) => [keyOf(row), row]));
  const next = (order ?? rows.map(keyOf)).map((key) => byKey.get(key));
  return next.every((row) => row !== undefined) ? next : null;
}

export function createListReader<Row>({ path, keyOf, rowsOf, failure }: {
  path: string;
  keyOf: (row: Row) => string;
  /** The rows in the whole answer. */
  rowsOf: (body: unknown) => Row[];
  /** The message of the error for an answer that is not OK. */
  failure: string;
}): () => Promise<Row[]> {
  /** As the server sent it: never what a page changed in its own cache ahead of the server. */
  let held: { mark: string; rows: Row[] } | null = null;

  return async function read(): Promise<Row[]> {
    const asked = held;
    const res = await fetchWithTimeout(path, { headers: { [LIST_MARK_HEADER]: asked?.mark ?? 'new' } });
    if (!res.ok) throw new Error(failure);
    const mark = res.headers?.get(LIST_MARK_HEADER) ?? null;
    const body = await res.json() as { changed?: unknown };
    if (mark === null) {
      held = null;
      return rowsOf(body);
    }
    const rows = Array.isArray(body.changed) ? asked && applyListDelta(asked.rows, body as Delta<Row>, keyOf) : rowsOf(body);
    held = rows && { mark, rows };
    // Never a list with a hole in it: ask for the whole one.
    return rows ?? read();
  };
}
