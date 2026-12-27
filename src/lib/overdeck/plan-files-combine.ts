/**
 * PAN-4166: combines two versions of the project's planning files when the
 * local commits conflict with upstream. No git runs here: the caller reads the
 * versions of each file and writes the result.
 *
 * - Of two backlog sequences the newer ranking wins, and what the operator set
 *   is merged on its own (`sequence-combine.ts`).
 * - An order book is merged by entry against the common base, because two
 *   writers can add an entry to one book. Both added entries stay.
 * - `index.json` is built from the merged books.
 *
 * Two different changes of the same thing are never decided here: the result
 * then names it, and nothing is combined.
 */
import { isDeepStrictEqual } from 'node:util';

import type { OrderBook, OrderBookIndexEntry } from '@overdeck/contracts';

import { orderBookIndexEntry } from '../orders/io.js';
import { parseOrderBookJson } from '../orders/types.js';
import { normalizeLaneOrder } from '../orders/writer.js';
import { decide, refused, taken, type Combined, type PlanFileVersions, type Side } from './combine-values.js';
import { combineSequence } from './sequence-combine.js';

export const SEQUENCE_PATH = '.pan/backlog/sequence.md';
export const ORDERS_DIR = '.pan/orders/';
export const ORDERS_INDEX_PATH = `${ORDERS_DIR}index.json`;

type Item = OrderBook['items'][number];

/** What an entry asks for, without who added it, when, and its place in the lane. */
function request({ addedAt: _at, addedBy: _by, order: _order, ...rest }: Item): Partial<Item> {
  return rest;
}

const byIssue = (book: OrderBook | null): Map<string, Item> =>
  new Map((book?.items ?? []).map((item) => [item.issue.toUpperCase(), item]));

type Earlier<T> = Readonly<Record<Side, readonly T[]>>;
const valuesAt = <T, V>(earlier: Earlier<T>, value: (version: T) => V): Earlier<V> =>
  ({ local: earlier.local.map(value), upstream: earlier.upstream.map(value) });

function combineBooks(id: string, base: OrderBook | null, local: OrderBook, upstream: OrderBook, earlier: Earlier<OrderBook | null>): Combined<OrderBook> {
  const [baseItems, localItems, upstreamItems, earlierItems] = [byIssue(base), byIssue(local), byIssue(upstream), valuesAt(earlier, byIssue)];
  const items: Item[] = [];
  // Local order first; what only upstream added goes to the end.
  for (const issue of new Set([...localItems.keys(), ...upstreamItems.keys()])) {
    const [was, mine, theirs] = [baseItems.get(issue), localItems.get(issue), upstreamItems.get(issue)];
    const addedTwice = !was && mine && theirs && isDeepStrictEqual(request(mine), request(theirs));
    const picked = addedTwice ? { value: theirs } : decide({ base: was, local: mine, upstream: theirs, earlier: valuesAt(earlierItems, (book) => book.get(issue)) });
    if (!picked) return refused(`${issue} in order book ${id} was changed on both sides`, `the entry ${issue} in the order book ${id} was changed differently in two places`);
    if (picked.value) items.push(picked.value);
  }

  // Both sides give an added entry the next number of its lane.
  const numbered = new Set(items.map((item) => `${item.lane}${item.order}`)).size === items.length ? items : normalizeLaneOrder(items);

  const fields: Record<string, unknown> = {};
  const asFields = (book: OrderBook | null) => (book ?? {}) as unknown as Record<string, unknown>;
  const [was, mine, theirs, earlierFields] = [asFields(base), asFields(local), asFields(upstream), valuesAt(earlier, asFields)];
  for (const field of new Set([...Object.keys(mine), ...Object.keys(theirs)])) {
    if (field === 'items' || field === 'updatedAt') {
      fields[field] = field === 'items' ? numbered : [local.updatedAt, upstream.updatedAt].sort().at(-1);
      continue;
    }
    const picked = decide({ base: was[field], local: mine[field], upstream: theirs[field], earlier: valuesAt(earlierFields, (book) => book[field]) });
    if (!picked) return refused(`"${field}" of order book ${id} was changed on both sides`, `the ${field} of the order book ${id} ${field === 'settings' ? 'were' : 'was'} changed differently in two places`);
    if (picked.value !== undefined) fields[field] = picked.value;
  }
  return taken(fields as unknown as OrderBook);
}

/** What the operator calls the file. */
function plainName(path: string): string {
  if (path === SEQUENCE_PATH) return 'the backlog order';
  return path.startsWith(ORDERS_DIR) && path.endsWith('.json') ? `the order book ${path.slice(ORDERS_DIR.length, -'.json'.length)}` : 'a planning file';
}

function parseBook(path: string, text: string | null): Combined<OrderBook | null> {
  if (text === null) return taken(null);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return refused(`${path} is not valid JSON`, `${plainName(path)} cannot be read`);
  }
  const parsed = parseOrderBookJson(value);
  return parsed.ok ? taken(parsed.book) : refused(`${path} is not a valid order book`, `${plainName(path)} cannot be read`);
}

const asFile = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

export interface CombinedFile {
  /** Null when the file is gone. */
  readonly text: string | null;
  readonly warning?: string;
}

/** The combined version of one file. Not for `index.json`. */
export async function combinePlanFile(path: string, versions: PlanFileVersions): Promise<Combined<CombinedFile>> {
  const { base, local, upstream, history } = versions;
  if (local === upstream || upstream === base) return taken({ text: local });
  const historyOf = async <T>(read: (text: string | null) => T): Promise<Earlier<T>> =>
    ({ local: await history('local', read), upstream: await history('upstream', read) });

  if (local !== null && upstream !== null) {
    if (path === SEQUENCE_PATH) return combineSequence(path, { ...versions, local, upstream });
    if (path.startsWith(ORDERS_DIR) && path.endsWith('.json')) {
      const [was, mine, theirs] = [parseBook(path, base), parseBook(path, local), parseBook(path, upstream)];
      if (!was.ok) return was;
      if (!mine.ok) return mine;
      if (!theirs.ok) return theirs;
      const earlier = await historyOf((text) => { const book = parseBook(path, text); return book.ok ? book.value : null; });
      const book = combineBooks(theirs.value!.id, was.value, mine.value!, theirs.value!, earlier);
      return book.ok ? taken({ text: asFile(book.value) }) : book;
    }
  }
  const picked = decide({ base, local, upstream, earlier: await historyOf((text) => text) });
  if (picked) return taken({ text: picked.value });
  return local === null || upstream === null
    ? refused(`${path} was deleted on one side and changed on the other`, `${plainName(path)} was deleted in one place and changed in the other`)
    : refused(`${path} was changed on both sides`, `${plainName(path)} was changed differently in two places`);
}

function indexIds(text: string | null): string[] {
  if (text === null) return [];
  return (JSON.parse(text) as readonly OrderBookIndexEntry[]).map((entry) => entry.id);
}

/** `index.json` for the combined books: the local queue order, then the books only upstream lists. */
export function combineOrderIndex(
  index: Pick<PlanFileVersions, 'local' | 'upstream'>,
  bookText: (id: string) => string | null,
): Combined<string> {
  let ids: Set<string>;
  try {
    ids = new Set([...indexIds(index.local), ...indexIds(index.upstream)]);
  } catch {
    return refused(`${ORDERS_INDEX_PATH} is not a valid index`, 'the list of order books cannot be read');
  }
  const entries: OrderBookIndexEntry[] = [];
  for (const id of ids) {
    const book = parseBook(`${ORDERS_DIR}${id}.json`, bookText(id));
    if (!book.ok) return book;
    if (book.value) entries.push(orderBookIndexEntry(book.value));
  }
  return taken(asFile(entries));
}
