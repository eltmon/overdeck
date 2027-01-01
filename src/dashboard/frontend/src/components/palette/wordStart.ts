/**
 * PAN-8037 — in the search window, a hit at the start of a word stands above one inside a word: "merge" means
 * "Open Work: Merge", not "Emergency Stop All Agents". Only the order changes, never what is found, and rows that
 * are found by a search of their own (issues, conversations, files) keep the order of that search.
 */
interface Row { label: string; description?: string; keywords?: string[]; issue?: unknown; rank?: number }

const LETTER = /[\p{L}\p{N}]/u;

function startsWord(value: string, text: string): boolean {
  for (let at = value.indexOf(text); at !== -1; at = value.indexOf(text, at + 1)) {
    if (at === 0 || !LETTER.test(value[at - 1]!)) return true;
  }
  return false;
}

/** `text` is trimmed and lower case. */
function hasWordStart({ label, description, keywords = [] }: Row, text: string): boolean {
  return [label, description, ...keywords].some((value) => value !== undefined && startsWord(value.toLowerCase(), text));
}

/** A row that brings its rank from a search stays where it is among its own. */
const isRanked = (row: Row): boolean => row.issue !== undefined || row.rank !== undefined;

export function wordStartsFirst<T extends Row>(rows: readonly T[], text: string): T[] {
  if (!text) return [...rows];
  const first = (row: T) => isRanked(row) || hasWordStart(row, text);
  return [...rows.filter(first), ...rows.filter((row) => !first(row))];
}

/** The groups with such a hit first, both parts in the order given. */
export function wordStartGroupsFirst<T extends Row>(names: readonly string[], groups: ReadonlyMap<string, readonly T[]>, text: string): string[] {
  if (!text) return [...names];
  const first = (name: string) => groups.get(name)?.some((row) => hasWordStart(row, text)) === true;
  return [...names.filter(first), ...names.filter((name) => !first(name))];
}
