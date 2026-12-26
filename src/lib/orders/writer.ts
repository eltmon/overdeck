import { resolve } from 'node:path';

import type {
  OrderBook,
  OrderBookItem,
  OrderBookLane,
  OrderBookSettings,
  OrderBookStatus,
  ReleasePrereq,
} from '@overdeck/contracts';
import { hasLimits, parseBookBudget } from '../cloister/factory-limits.js';
import { firstReadyBookInQueue, getBookAsync, listBooks, membership, normalizeOrderIssueId } from './resolver.js';
import { writeOrderBookState } from './io.js';

export interface CreateOrderBookInput {
  id: string;
  name: string;
  settings?: Partial<OrderBookSettings>;
  createdAt?: string;
}

export type NewOrderBookItem = Omit<OrderBookItem, 'addedAt' | 'addedBy'> &
  Partial<Pick<OrderBookItem, 'addedAt' | 'addedBy'>>;

/**
 * One order-book mutation at a time per plan directory. Every write door reads the book, changes it
 * and writes it back across awaits, so two concurrent mutations would otherwise both read the same
 * version and the later write would drop the earlier change (and two same-id creates would both
 * pass the "already exists" check). Mutations queue in arrival order; a failed one does not block
 * the next.
 */
const panDirQueues = new Map<string, Promise<void>>();

function serializeByPanDir<T>(panDir: string, operation: () => Promise<T>): Promise<T> {
  const key = resolve(panDir);
  const result = (panDirQueues.get(key) ?? Promise.resolve()).then(operation);
  const tail = result.then(() => undefined, () => undefined);
  panDirQueues.set(key, tail);
  void tail.then(() => {
    if (panDirQueues.get(key) === tail) panDirQueues.delete(key);
  });
  return result;
}

function timestamp(value?: string): string {
  return value ?? new Date().toISOString();
}

async function requireBook(panDir: string, bookId: string): Promise<OrderBook> {
  const book = await getBookAsync(panDir, bookId);
  if (!book) throw new Error(`Order book not found: ${bookId}`);
  return book;
}

export function normalizeLaneOrder(items: readonly OrderBookItem[]): OrderBookItem[] {
  const laneA = items.filter((item) => item.lane === 'A').sort((a, b) => a.order - b.order);
  const laneB = items.filter((item) => item.lane === 'B').sort((a, b) => a.order - b.order);
  return [...laneA.map((item, index) => ({ ...item, order: index + 1 })), ...laneB.map((item, index) => ({ ...item, order: index + 1 }))];
}

type ItemLists = Pick<OrderBookItem, 'memberProjects' | 'releasePrereqs'>;

/**
 * PAN-6944: set the member and release lists on an item. Each list keeps its first-seen order
 * without exact duplicates; an empty list removes the key, so an item that never had one keeps
 * its stored bytes. Release triples are stored as given: validation is `orders/validate.ts`'s job.
 */
function withItemLists(item: OrderBookItem, lists: ItemLists): OrderBookItem {
  const rest: OrderBookItem = { ...item };
  delete rest.memberProjects;
  delete rest.releasePrereqs;
  const members = [...new Set(lists.memberProjects ?? [])];
  const seen = new Set<string>();
  const releases: ReleasePrereq[] = [];
  for (const { project, issue, tag } of lists.releasePrereqs ?? []) {
    const key = JSON.stringify([project, issue, tag]);
    if (seen.has(key)) continue;
    seen.add(key);
    releases.push({ project, issue, tag });
  }
  return {
    ...rest,
    ...(members.length > 0 ? { memberProjects: members } : {}),
    ...(releases.length > 0 ? { releasePrereqs: releases } : {}),
  };
}

function updated(book: OrderBook, changes: Partial<OrderBook>, at?: string): OrderBook {
  return { ...book, ...changes, id: book.id, createdAt: book.createdAt, updatedAt: timestamp(at) };
}

/** The sole order-book write door. */
export async function createBook(
  panDir: string,
  input: CreateOrderBookInput,
): Promise<OrderBook> {
  return serializeByPanDir(panDir, async () => {
    if (await getBookAsync(panDir, input.id)) throw new Error(`Order book already exists: ${input.id}`);
    const at = timestamp(input.createdAt);
    const settings: OrderBookSettings = {
      laneAConcurrency: input.settings?.laneAConcurrency ?? 1,
      briefOverlay: input.settings?.briefOverlay,
      posture: input.settings?.posture ?? 'open',
      postureSetAt: input.settings?.postureSetAt,
      postureSetBy: input.settings?.postureSetBy,
      postureReason: input.settings?.postureReason,
    };
    if (!Number.isInteger(settings.laneAConcurrency) || settings.laneAConcurrency < 1) {
      throw new Error('laneAConcurrency must be a positive integer');
    }
    return writeOrderBookState(panDir, {
      id: input.id,
      name: input.name,
      status: 'draft',
      settings,
      items: [],
      createdAt: at,
      updatedAt: at,
    });
  });
}

export async function renameBook(
  panDir: string,
  bookId: string,
  name: string,
  at?: string,
): Promise<OrderBook> {
  return serializeByPanDir(panDir, async () => {
    if (!name.trim()) throw new Error('Order book name cannot be empty');
    const book = await requireBook(panDir, bookId);
    return writeOrderBookState(panDir, updated(book, { name: name.trim() }, at));
  });
}

export async function addItems(
  panDir: string,
  bookId: string,
  items: readonly NewOrderBookItem[],
  actor: string,
  at?: string,
): Promise<OrderBook> {
  return serializeByPanDir(panDir, async () => {
    const book = await requireBook(panDir, bookId);
    const existing = new Set(book.items.map((item) => item.issue.toUpperCase()));
    const assigned = membership(panDir);
    const addedAt = timestamp(at);
    const additions: OrderBookItem[] = [];
    for (const item of items) {
      const issue = normalizeOrderIssueId(panDir, item.issue).toUpperCase();
      if (existing.has(issue) || additions.some((candidate) => candidate.issue.toUpperCase() === issue)) {
        throw new Error(`Issue ${issue} is already in order book ${bookId}`);
      }
      const otherBook = assigned.get(issue);
      if (otherBook && otherBook !== bookId) {
        throw new Error(`Issue ${issue} already belongs to non-complete order book ${otherBook}`);
      }
      additions.push(withItemLists({
        ...item,
        issue,
        prereqs: item.prereqs.map((prereq) => normalizeOrderIssueId(panDir, prereq).toUpperCase()),
        addedAt: item.addedAt ?? addedAt,
        addedBy: item.addedBy ?? actor,
      }, item));
    }
    const nextItems = normalizeLaneOrder([...book.items, ...additions]);
    return writeOrderBookState(panDir, updated(book, { items: nextItems }, at));
  });
}

export async function removeItem(
  panDir: string,
  bookId: string,
  issueId: string,
  at?: string,
): Promise<OrderBook> {
  return serializeByPanDir(panDir, async () => {
    const book = await requireBook(panDir, bookId);
    const issue = normalizeOrderIssueId(panDir, issueId).toUpperCase();
    if (!book.items.some((item) => item.issue.toUpperCase() === issue)) {
      throw new Error(`Issue ${issue} is not in order book ${bookId}`);
    }
    const items = normalizeLaneOrder(book.items.filter((item) => item.issue.toUpperCase() !== issue));
    return writeOrderBookState(panDir, updated(book, { items }, at));
  });
}

export async function moveItem(
  panDir: string,
  bookId: string,
  issueId: string,
  lane: OrderBookLane,
  order: number,
  at?: string,
): Promise<OrderBook> {
  return serializeByPanDir(panDir, async () => {
    const book = await requireBook(panDir, bookId);
    const issue = normalizeOrderIssueId(panDir, issueId).toUpperCase();
    const moving = book.items.find((item) => item.issue.toUpperCase() === issue);
    if (!moving) throw new Error(`Issue ${issue} is not in order book ${bookId}`);
    if (!Number.isInteger(order) || order < 1) throw new Error('Order must be a positive integer');

    const remaining = book.items.filter((item) => item !== moving);
    const targetLane = remaining.filter((item) => item.lane === lane).sort((a, b) => a.order - b.order);
    targetLane.splice(Math.min(order - 1, targetLane.length), 0, { ...moving, lane, order });
    const otherLane = remaining.filter((item) => item.lane !== lane).sort((a, b) => a.order - b.order);
    const items = normalizeLaneOrder([...targetLane, ...otherLane]);
    return writeOrderBookState(panDir, updated(book, { items }, at));
  });
}

export async function setItemRequirements(
  panDir: string,
  bookId: string,
  issueId: string,
  requirements: {
    prereqs?: readonly string[];
    reVerify?: boolean;
    planAtPickup?: boolean;
    /** PAN-6944: a supplied list replaces the stored one, `[]` clears it, omitted keeps it. */
    memberProjects?: readonly string[];
    releasePrereqs?: readonly ReleasePrereq[];
  },
  at?: string,
): Promise<OrderBook> {
  return serializeByPanDir(panDir, async () => {
    const book = await requireBook(panDir, bookId);
    const issue = normalizeOrderIssueId(panDir, issueId).toUpperCase();
    let found = false;
    const items = book.items.map((item) => {
      if (item.issue.toUpperCase() !== issue) return item;
      found = true;
      const lists: ItemLists = {
        memberProjects: requirements.memberProjects ?? item.memberProjects,
        releasePrereqs: requirements.releasePrereqs ?? item.releasePrereqs,
      };
      return withItemLists({
        ...item,
        prereqs: requirements.prereqs === undefined
          ? item.prereqs
          : [...new Set(requirements.prereqs.map((prereq) => normalizeOrderIssueId(panDir, prereq).toUpperCase()))],
        reVerify: requirements.reVerify ?? item.reVerify,
        planAtPickup: requirements.planAtPickup ?? item.planAtPickup,
      }, lists);
    });
    if (!found) throw new Error(`Issue ${issue} is not in order book ${bookId}`);
    return writeOrderBookState(panDir, updated(book, { items }, at));
  });
}

export async function setSettings(
  panDir: string,
  bookId: string,
  settings: Partial<OrderBookSettings>,
  at?: string,
): Promise<OrderBook> {
  return serializeByPanDir(panDir, async () => {
    const book = await requireBook(panDir, bookId);
    const next = { ...book.settings, ...settings };
    if (!Number.isInteger(next.laneAConcurrency) || next.laneAConcurrency < 1) {
      throw new Error('laneAConcurrency must be a positive integer');
    }
    // PAN-6517: a budget is validated; `budget: undefined` or an empty budget removes the key.
    if (next.budget !== undefined) {
      const parsed = parseBookBudget(next.budget);
      if (!parsed.ok) throw new Error(`Invalid order book budget: ${parsed.field}`);
      next.budget = hasLimits(parsed.limits) ? parsed.limits : undefined;
    }
    if (next.budget === undefined) delete next.budget;
    return writeOrderBookState(panDir, updated(book, { settings: next }, at));
  });
}

async function setStatusInLock(
  panDir: string,
  bookId: string,
  status: OrderBookStatus,
  options: { runId?: string | null; at?: string } = {},
): Promise<OrderBook> {
  const book = await requireBook(panDir, bookId);
  if (status === 'running') {
    const running = listBooks(panDir).find((candidate) => candidate.status === 'running' && candidate.id !== bookId);
    if (running) throw new Error(`Order book ${running.id} is already running`);
  }
  const runId = options.runId === undefined ? book.runId : options.runId ?? undefined;
  return writeOrderBookState(panDir, updated(book, { status, runId }, options.at));
}

export async function setStatus(
  panDir: string,
  bookId: string,
  status: OrderBookStatus,
  options: { runId?: string | null; at?: string } = {},
): Promise<OrderBook> {
  return serializeByPanDir(panDir, () => setStatusInLock(panDir, bookId, status, options));
}

/**
 * Refuse to restore an archived book when one of its issues now belongs to another book that is
 * not archived. `membership()` throws on an issue in two non-complete books, so restoring such a
 * book would break every order route that resolves membership. Reads only; writes nothing.
 * Callers run it before moving a `complete` book back to `draft`.
 */
export function assertRestorable(panDir: string, book: OrderBook): void {
  const others = listBooks(panDir).filter((other) => other.id !== book.id && other.status !== 'complete');
  for (const item of book.items) {
    const issue = item.issue.toUpperCase();
    const owner = others.find((other) => other.items.some((candidate) => candidate.issue.toUpperCase() === issue));
    if (owner) {
      throw new Error(`Order book ${book.id} cannot be restored: ${issue} already belongs to order book ${owner.id}`);
    }
  }
}

export async function advanceQueue(
  panDir: string,
  completedBookId: string,
  at?: string,
): Promise<OrderBook | null> {
  return serializeByPanDir(panDir, async () => {
    const current = await requireBook(panDir, completedBookId);
    if (current.status !== 'complete') {
      await setStatusInLock(panDir, completedBookId, 'complete', { at });
    }
    return await firstReadyBookInQueue(panDir);
  });
}
