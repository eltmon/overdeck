/**
 * list-delta (PAN-7177) — what changed in a long list since the read whose mark
 * the page sends: the conversation list and the cost of every issue.
 *
 * A page reads the conversation list every 10 s. It is 600 KB with 280 rows, and
 * 2 to 4 rows differ each time. The cost list is 1.7 MB and is read every minute.
 * Every row has the number of its last change, and so has the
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
 *
 * A list can name one quiet field (PAN-7186): a change of only that field is no
 * change, so the row is not sent for it. A row that is sent for another reason
 * comes from the newest list and has the field's newest value.
 */
import { randomUUID } from 'node:crypto';

/** Request: the mark of the list the page holds, or `new`. Answer: the mark of the list it holds now. */
export const LIST_MARK_HEADER = 'x-overdeck-list-mark';

type Row = Readonly<Record<string, unknown>>;

export interface ListDelta {
  changed: Row[];
  /** Every row's key, in order; absent while the keys and their order are the same. A held row that is not here is gone. */
  order?: string[];
}

/** Equal as JSON: a field that is undefined counts as absent. `except` names a field of these two objects to skip. */
function sameValue(a: unknown, b: unknown, except?: string): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  for (const key in a) if (key !== except && !sameValue((a as Row)[key], (b as Row)[key])) return false;
  for (const key in b) if (key !== except && (b as Row)[key] !== undefined && (a as Row)[key] === undefined) return false;
  return true;
}

/** `keyField` names the field that stands for one row, such as `name`; `quietField` one whose change alone sends nothing. */
export function createListDelta(keyField: string, run: string = randomUUID().slice(0, 8), quietField?: string) {
  let version = 0;
  let orderVersion = 0;
  let held = new Map<string, { row: Row; version: number }>();

  /** Takes over the newest list. False when keys repeat: then a key does not stand for one row. */
  function take(rows: readonly Row[]): boolean {
    const next: typeof held = new Map();
    const changedAt = version + 1;
    let changed = false;
    for (const row of rows) {
      const key = String(row[keyField]);
      if (next.has(key)) return false;
      const before = held.get(key);
      if (before && sameValue(before.row, row, quietField)) {
        next.set(key, before);
      } else {
        // A copy, so that a later change of the caller's row does not hide itself.
        next.set(key, { row: { ...row }, version: changedAt });
        changed = true;
      }
    }
    const keys = [...held.keys()];
    let position = 0;
    let sameOrder = keys.length === next.size;
    if (sameOrder) for (const key of next.keys()) if (keys[position++] !== key) { sameOrder = false; break; }
    if (!sameOrder) orderVersion = changedAt;
    if (changed || !sameOrder) version = changedAt;
    held = next;
    return true;
  }

  /** What the holder of `mark` needs to have `rows`. `delta` is null when it needs the whole list. */
  return function since(rows: readonly Row[], mark: string): { mark: string | null; delta: ListDelta | null } {
    if (!take(rows)) return { mark: null, delta: null };
    const now = `${run}-${version}`;
    const [askedRun, number = ''] = mark.split('-');
    const asked = /^\d+$/.test(number) ? Number(number) : NaN;
    if (askedRun !== run || !(asked <= version)) return { mark: now, delta: null };
    return {
      mark: now,
      delta: {
        changed: rows.filter((row) => held.get(String(row[keyField]))!.version > asked),
        ...(orderVersion > asked ? { order: [...held.keys()] } : {}),
      },
    };
  };
}
