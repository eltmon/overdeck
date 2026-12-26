/**
 * PAN-4166: combines two versions of the project's planning files when the
 * local commits conflict with upstream. No git runs here: the caller reads the
 * three versions of each file and writes the result.
 *
 * - The backlog sequence is written as a whole, so the newer one wins.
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

export const SEQUENCE_PATH = '.pan/backlog/sequence.md';
export const ORDERS_DIR = '.pan/orders/';
export const ORDERS_INDEX_PATH = `${ORDERS_DIR}index.json`;

/** One file at the common base, on local, and on upstream; null where it does not exist. */
export interface PlanFileVersions {
  readonly base: string | null;
  readonly local: string | null;
  readonly upstream: string | null;
}

export type Combined<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: string };

const taken = <T>(value: T): Combined<T> => ({ ok: true, value });
const refused = (reason: string): Combined<never> => ({ ok: false, reason });

/** The three-way rule for one value: the side that changed it wins; two different changes are undecided. */
function pick<T>(base: T, local: T, upstream: T): { readonly value: T } | null {
  if (isDeepStrictEqual(local, upstream) || isDeepStrictEqual(local, base)) return { value: upstream };
  if (isDeepStrictEqual(upstream, base)) return { value: local };
  return null;
}

function sequencedAt(text: string): number {
  return Date.parse(/^_Last sequenced: (\S+)/m.exec(text)?.[1] ?? '');
}

type Item = OrderBook['items'][number];

/** What an entry asks for, without who added it, when, and its place in the lane. */
function request({ addedAt: _at, addedBy: _by, order: _order, ...rest }: Item): Partial<Item> {
  return rest;
}

const byIssue = (book: OrderBook | null): Map<string, Item> =>
  new Map((book?.items ?? []).map((item) => [item.issue.toUpperCase(), item]));

function combineBooks(id: string, base: OrderBook | null, local: OrderBook, upstream: OrderBook): Combined<OrderBook> {
  const [baseItems, localItems, upstreamItems] = [byIssue(base), byIssue(local), byIssue(upstream)];
  const items: Item[] = [];
  // Local order first; what only upstream added goes to the end.
  for (const issue of new Set([...localItems.keys(), ...upstreamItems.keys()])) {
    const [was, mine, theirs] = [baseItems.get(issue), localItems.get(issue), upstreamItems.get(issue)];
    const addedTwice = !was && mine && theirs && isDeepStrictEqual(request(mine), request(theirs));
    const picked = addedTwice ? { value: theirs } : pick(was, mine, theirs);
    if (!picked) return refused(`${issue} in order book ${id} was changed on both sides`);
    if (picked.value) items.push(picked.value);
  }

  const fields: Record<string, unknown> = {};
  const [was, mine, theirs] = [base ?? {}, local, upstream] as unknown as Array<Record<string, unknown>>;
  for (const field of new Set([...Object.keys(mine), ...Object.keys(theirs)])) {
    if (field === 'items' || field === 'updatedAt') {
      fields[field] = field === 'items' ? items : [local.updatedAt, upstream.updatedAt].sort().at(-1);
      continue;
    }
    const picked = pick(was[field], mine[field], theirs[field]);
    if (!picked) return refused(`"${field}" of order book ${id} was changed on both sides`);
    if (picked.value !== undefined) fields[field] = picked.value;
  }
  return taken(fields as unknown as OrderBook);
}

function parseBook(path: string, text: string | null): Combined<OrderBook | null> {
  if (text === null) return taken(null);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return refused(`${path} is not valid JSON`);
  }
  const parsed = parseOrderBookJson(value);
  return parsed.ok ? taken(parsed.book) : refused(`${path} is not a valid order book`);
}

const asFile = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

/** The combined text of one file, or null when it is gone. Not for `index.json`. */
export function combinePlanFile(path: string, versions: PlanFileVersions): Combined<string | null> {
  const picked = pick(versions.base, versions.local, versions.upstream);
  if (picked) return taken(picked.value);
  const { local, upstream } = versions;
  if (local === null || upstream === null) return refused(`${path} was deleted on one side and changed on the other`);

  if (path === SEQUENCE_PATH) {
    const [mine, theirs] = [sequencedAt(local), sequencedAt(upstream)];
    if (Number.isNaN(mine) || Number.isNaN(theirs)) return refused(`${path} conflicts, and one side has no date`);
    return taken(mine >= theirs ? local : upstream);
  }

  if (path.startsWith(ORDERS_DIR) && path.endsWith('.json')) {
    const [was, mine, theirs] = [parseBook(path, versions.base), parseBook(path, local), parseBook(path, upstream)];
    if (!was.ok) return was;
    if (!mine.ok) return mine;
    if (!theirs.ok) return theirs;
    const book = combineBooks(theirs.value!.id, was.value, mine.value!, theirs.value!);
    return book.ok ? taken(asFile(book.value)) : book;
  }
  return refused(`${path} was changed on both sides`);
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
    return refused(`${ORDERS_INDEX_PATH} is not a valid index`);
  }
  const entries: OrderBookIndexEntry[] = [];
  for (const id of ids) {
    const book = parseBook(`${ORDERS_DIR}${id}.json`, bookText(id));
    if (!book.ok) return book;
    if (book.value) entries.push(orderBookIndexEntry(book.value));
  }
  return taken(asFile(entries));
}
