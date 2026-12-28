/**
 * Sync twins (PAN-3958). Each exists because its callers run in a synchronous context and cannot
 * await. Do not add new synchronous callers; server-reachable code uses the async variant.
 * - `readOrderBook` (async: `readOrderBookAsync`): src/lib/orders/resolver.ts (`listBooks`, the sync
 *   order-book read door).
 * - `listOrderBookIds` (async: `listOrderBookIdsAsync`): src/lib/orders/resolver.ts (`listBooks`).
 * - `readOrderBookIndex` (async: `readOrderBookIndexAsync`): `listOrderBookIds` and
 *   `writeOrderBookState` here, src/lib/orders/resolver.ts (`firstReadyBookInQueue`).
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { OrderBookIndexEntry as OrderBookIndexEntrySchema } from '@overdeck/contracts';
import type { OrderBook, OrderBookIndexEntry, OrderBookItem } from '@overdeck/contracts';
import { Schema } from 'effect';
import { parseOrderBookJson } from './types.js';

const BOOK_ID_PATTERN = /^\d{4}-\d{2}-\d{2}-[a-z0-9]+(?:-[a-z0-9]+)*$/;
const decodeIndex = Schema.decodeUnknownSync(Schema.Array(OrderBookIndexEntrySchema));

/**
 * Order books, the index, and the backlog sequence live under the project's
 * plan directory: pass `getProjectPanPaths(projectRoot).panDir` (PAN-3917).
 */
function ordersDirectory(panDir: string): string {
  return join(panDir, 'orders');
}

export function orderBookPath(panDir: string, bookId: string): string {
  if (!BOOK_ID_PATTERN.test(bookId)) {
    throw new Error(`Invalid order book id: ${bookId}`);
  }
  return join(ordersDirectory(panDir), `${bookId}.json`);
}

export function orderBookIndexPath(panDir: string): string {
  return join(ordersDirectory(panDir), 'index.json');
}

export function backlogSequencePath(panDir: string): string {
  return join(panDir, 'backlog', 'sequence.md');
}

export async function readOrderBookAsync(panDir: string, bookId: string): Promise<OrderBook | null> {
  const path = orderBookPath(panDir, bookId);
  let value: unknown;
  try {
    value = JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(`Could not parse order book ${bookId}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const parsed = parseOrderBookJson(value);
  if (!parsed.ok) throw new Error(`Could not parse order book ${bookId}: ${parsed.error}`);
  if (parsed.book.id !== bookId) throw new Error(`Order book ${bookId} contains mismatched id ${parsed.book.id}`);
  return parsed.book;
}

export function readOrderBook(panDir: string, bookId: string): OrderBook | null {
  const path = orderBookPath(panDir, bookId);
  if (!existsSync(path)) return null;

  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new Error(
      `Could not parse order book ${bookId}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const parsed = parseOrderBookJson(value);
  if (!parsed.ok) throw new Error(`Could not parse order book ${bookId}: ${parsed.error}`);
  if (parsed.book.id !== bookId) {
    throw new Error(`Order book ${bookId} contains mismatched id ${parsed.book.id}`);
  }
  return parsed.book;
}

/** A path that does not exist, as `existsSync` sees it: also when a parent of it is a file. */
function isMissingPath(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/** `readOrderBookIndex` without sync fs: a missing index is an empty list. */
export async function readOrderBookIndexAsync(panDir: string): Promise<readonly OrderBookIndexEntry[]> {
  try {
    return decodeIndex(JSON.parse(await readFile(orderBookIndexPath(panDir), 'utf8')));
  } catch (error) {
    if (isMissingPath(error)) return [];
    throw new Error(
      `Could not parse order book index: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export function readOrderBookIndex(panDir: string): readonly OrderBookIndexEntry[] {
  const path = orderBookIndexPath(panDir);
  if (!existsSync(path)) return [];

  try {
    return decodeIndex(JSON.parse(readFileSync(path, 'utf8')));
  } catch (error) {
    throw new Error(
      `Could not parse order book index: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** The book IDs among the file names of an orders folder. */
function bookIdsOf(names: readonly string[]): string[] {
  return names
    .filter((name) => name !== 'index.json' && name.endsWith('.json'))
    .map((name) => name.slice(0, -'.json'.length))
    .filter((id) => BOOK_ID_PATTERN.test(id))
    .sort();
}

export function listOrderBookIds(panDir: string): string[] {
  const indexed = readOrderBookIndex(panDir).map((entry) => entry.id);
  if (indexed.length > 0 || !existsSync(ordersDirectory(panDir))) return [...indexed];

  return bookIdsOf(readdirSync(ordersDirectory(panDir)));
}

/** `listOrderBookIds` without sync fs: no index falls back to the folder, no folder is an empty list. */
export async function listOrderBookIdsAsync(panDir: string): Promise<string[]> {
  const indexed = (await readOrderBookIndexAsync(panDir)).map((entry) => entry.id);
  if (indexed.length > 0) return indexed;
  try {
    return bookIdsOf(await readdir(ordersDirectory(panDir)));
  } catch (error) {
    if (isMissingPath(error)) return [];
    throw error;
  }
}

function preserveOperatorOwnedState(prior: OrderBook | null, next: OrderBook): OrderBook {
  if (!prior) return next;
  if (prior.id !== next.id) {
    throw new Error(`Order book id is immutable: ${prior.id} cannot become ${next.id}`);
  }

  const priorItems = new Map(prior.items.map((item) => [item.issue.toUpperCase(), item]));
  const items = next.items.map((item): OrderBookItem => {
    const existing = priorItems.get(item.issue.toUpperCase());
    if (!existing) return item;
    return {
      ...item,
      addedAt: existing.addedAt,
      addedBy: existing.addedBy,
    };
  });

  return { ...next, createdAt: prior.createdAt, items };
}

/** What `index.json` says about a book. */
export function orderBookIndexEntry(book: OrderBook): OrderBookIndexEntry {
  return {
    id: book.id,
    name: book.name,
    status: book.status,
    runId: book.runId,
    updatedAt: book.updatedAt,
  };
}

/**
 * Physical state-store primitive used only by the orders writer. Domain callers
 * must mutate order books through writer.ts so the book and queue stay aligned.
 */
export async function writeOrderBookState(
  panDir: string,
  nextBook: OrderBook,
  queueOrder?: readonly string[],
): Promise<OrderBook> {
  const prior = await readOrderBookAsync(panDir, nextBook.id);
  const book = preserveOperatorOwnedState(prior, nextBook);
  const bookPath = orderBookPath(panDir, book.id);
  const indexPath = orderBookIndexPath(panDir);
  const existingIndex = [...readOrderBookIndex(panDir)];
  const byId = new Map(existingIndex.map((entry) => [entry.id, entry]));
  byId.set(book.id, orderBookIndexEntry(book));

  const requested = queueOrder ?? existingIndex.map((entry) => entry.id);
  const ids = [...requested];
  if (!ids.includes(book.id)) ids.push(book.id);
  for (const entry of existingIndex) {
    if (!ids.includes(entry.id)) ids.push(entry.id);
  }
  const index = ids.map((id) => byId.get(id)).filter((entry): entry is OrderBookIndexEntry => Boolean(entry));

  mkdirSync(dirname(bookPath), { recursive: true });
  writeFileSync(bookPath, `${JSON.stringify(book, null, 2)}\n`, 'utf8');
  writeFileSync(indexPath, `${JSON.stringify(index, null, 2)}\n`, 'utf8');

  // PAN-3917: order books are tracked files in the plan home; the agent or
  // operator that changed them commits them.
  return book;
}
