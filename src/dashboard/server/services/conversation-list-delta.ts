/**
 * conversation-list-delta (PAN-7177) — what changed in the conversation list
 * since the read whose mark the page sends.
 *
 * A page reads the list every 10 s. It is 600 KB with 280 rows, and 2 to 4 rows
 * differ each time. Every row has the number of its last change, and so has the
 * order of the rows. A mark is `<server run>-<number>`: the page has everything
 * up to that number. So the server keeps one copy of the list for all pages, and
 * nothing per page.
 *
 * Rows are compared field by field, not as JSON: that is what the answer costs
 * the main thread. A mark from another server run, or none, gets the whole list.
 *
 * The kept copy of a row is shallow. An object inside a row (`changeTotals`,
 * `pullRequest`) must be replaced when it changes, never edited in place: an
 * edited one is compared with itself, and no page hears of the change.
 */
import { randomUUID } from 'node:crypto';

/** Request: the mark of the list the page holds, or `new`. Answer: the mark of the list it holds now. */
export const LIST_MARK_HEADER = 'x-overdeck-list-mark';

type Row = Readonly<Record<string, unknown>>;

export interface ConversationListDelta {
  changed: Row[];
  /** Every row's name, in order; absent while the names and their order are the same. A held row that is not here is gone. */
  order?: string[];
}

/** Equal as JSON: a field that is undefined counts as absent. */
function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  for (const key in a) if (!sameValue((a as Row)[key], (b as Row)[key])) return false;
  for (const key in b) if ((b as Row)[key] !== undefined && (a as Row)[key] === undefined) return false;
  return true;
}

export function createConversationListDelta(run: string = randomUUID().slice(0, 8)) {
  let version = 0;
  let orderVersion = 0;
  let held = new Map<string, { row: Row; version: number }>();

  /** Takes over the newest list. False when names repeat: then a name does not stand for one row. */
  function take(rows: readonly Row[]): boolean {
    const next: typeof held = new Map();
    const changedAt = version + 1;
    let changed = false;
    for (const row of rows) {
      const name = String(row['name']);
      if (next.has(name)) return false;
      const before = held.get(name);
      if (before && sameValue(before.row, row)) {
        next.set(name, before);
      } else {
        // A copy, so that a later change of the caller's row does not hide itself.
        next.set(name, { row: { ...row }, version: changedAt });
        changed = true;
      }
    }
    const names = [...held.keys()];
    let position = 0;
    let sameOrder = names.length === next.size;
    if (sameOrder) for (const name of next.keys()) if (names[position++] !== name) { sameOrder = false; break; }
    if (!sameOrder) orderVersion = changedAt;
    if (changed || !sameOrder) version = changedAt;
    held = next;
    return true;
  }

  /** What the holder of `mark` needs to have `rows`. `delta` is null when it needs the whole list. */
  return function since(rows: readonly Row[], mark: string): { mark: string | null; delta: ConversationListDelta | null } {
    if (!take(rows)) return { mark: null, delta: null };
    const now = `${run}-${version}`;
    const [askedRun, number = ''] = mark.split('-');
    const asked = /^\d+$/.test(number) ? Number(number) : NaN;
    if (askedRun !== run || !(asked <= version)) return { mark: now, delta: null };
    return {
      mark: now,
      delta: {
        changed: rows.filter((row) => held.get(String(row['name']))!.version > asked),
        ...(orderVersion > asked ? { order: [...held.keys()] } : {}),
      },
    };
  };
}

export const conversationListSince = createConversationListDelta();
