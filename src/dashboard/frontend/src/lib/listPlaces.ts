/**
 * PAN-8285 — the places of the rows in a list with groups. While a page reads, its rows stand where this browser
 * last showed them, so that no answer moves a row under the pointer. `useListHold.ts` says how long.
 */
/**
 * `title`, `word` (of its state) and `issueId` are what the row said, so that it can say it again before an answer is
 * here (PAN-8573). A memory from before that has none of them.
 */
export interface Place { key: string; height?: number; title?: string; word?: string; issueId?: string }
/** A line of the list that is no row, for example "Nothing needs you": it has a place, but never counts as a change. */
export const isLine = (key: string): boolean => key.startsWith(':');
/** `more`: a "Show more" line stood under the rows, and further rows are behind it. */
export interface GroupPlaces { group: string; rows: Place[]; more?: boolean }
export interface KnownGroup { group: string; keys: readonly string[] }

/**
 * `kept` null: a first visit. `known` has every group, in page order. `closed`: something stands below the last group.
 * Without a new place, `groups` is `kept` itself.
 */
export function placeRows(kept: readonly GroupPlaces[] | null, known: readonly KnownGroup[], closed: boolean): { groups: readonly GroupPlaces[]; changes: number } {
  if (!kept) {
    const rows = known.filter(({ keys }) => keys.length > 0);
    return { groups: rows.map(({ group, keys }) => ({ group, rows: keys.map((key) => ({ key })) })), changes: 0 };
  }
  const placed = new Set(kept.flatMap(({ rows }) => rows.map(({ key }) => key)));
  const own = new Map(kept.map(({ group, rows }) => [group, new Set(rows.map(({ key }) => key))] as const));
  const position = (group: string | undefined) => known.findIndex((entry) => entry.group === group);

  let groups = kept;
  let changes = 0;
  for (const { group, keys } of known) {
    for (const key of keys) {
      const change = isLine(key) ? 0 : 1;
      if (own.get(group)?.has(key)) continue;
      if (placed.has(key)) { changes += change; continue; }
      const last = groups.at(-1);
      if (groups.find((entry) => entry.group === group)?.more) continue;
      if (closed || (last && position(group) < position(last.group))) { changes += change; continue; }
      groups = last?.group === group
        ? [...groups.slice(0, -1), { ...last, rows: [...last.rows, { key }] }]
        : [...groups, { group, rows: [{ key }] }];
    }
  }
  return { groups, changes };
}

const STORAGE_KEY = 'overdeck.list-places';
const LISTS_KEPT = 8;
/** A list that is more than this wider or narrower wraps its rows differently, so the kept heights are wrong. */
const SAME_WIDTH_PX = 20;

interface Memory { name: string; width?: number; groups: readonly GroupPlaces[] }

const isPlace = (row: Partial<Place> | null): boolean =>
  typeof row?.key === 'string' && [row.title, row.word, row.issueId].every((text) => text === undefined || typeof text === 'string');
const isGroup = (value: Partial<GroupPlaces> | null): boolean =>
  typeof value?.group === 'string' && Array.isArray(value.rows) && value.rows.every(isPlace);
const isMemory = (value: Partial<Memory> | null): value is Memory =>
  typeof value?.name === 'string' && Array.isArray(value.groups) && value.groups.every(isGroup);

/** The lists that this browser remembers, the one used last first. */
function readAll(): Memory[] {
  try {
    const lists: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]');
    return Array.isArray(lists) ? lists.filter(isMemory) : [];
  } catch {
    return [];
  }
}

export function readPlaces(name: string, width?: number): GroupPlaces[] | null {
  const memory = readAll().find((list) => list.name === name);
  if (!memory) return null;
  if (width !== undefined && !(Math.abs((memory.width ?? NaN) - width) <= SAME_WIDTH_PX)) return null;
  return [...memory.groups];
}

export function writePlaces(name: string, groups: readonly GroupPlaces[], width?: number): void {
  const lists: Memory[] = [{ name, width, groups }, ...readAll().filter((list) => list.name !== name)];
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(lists.slice(0, LISTS_KEPT)));
  } catch { /* No storage, or a full one: the next visit is a first one. */ }
}
