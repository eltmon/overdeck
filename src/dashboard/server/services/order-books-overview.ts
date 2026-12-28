/**
 * PAN-7687: the order books of all registered projects, for `GET /api/orders?all=1`.
 *
 * Ownership. This module owns what the server knows of each project's `.pan/orders/` ("known
 * books"). It is memory only: everything in it is derived from files, so nothing is stored, and
 * after a restart the first read fills it again in the background.
 *
 * Behavior. A project is read when it has no entry yet and again after 10 minutes. In between, a
 * project that has books costs one `stat` of `index.json`, and a changed time or size reads it
 * again: the write door and the merge of plan files both rewrite that file with every change. A
 * project known to have no books is not touched, so opening All projects does not read the folder
 * of every project (NFR-1). A book made through this server marks its project (`bookCreated`), so
 * the next answer reads it again. At most 8 projects are read at once, and a project has at most one
 * running read.
 *
 * An answer waits at most 400 ms for those reads, 400 ms for the tracker and 100 ms for merge
 * proofs. What is not there by then is there at the next read: `reading` counts the projects whose
 * first read is not over, and a project that is read again shows its old books meanwhile.
 *
 * Failure behavior. A project that cannot be read becomes a `failed` row and never hides the others.
 * One that has an index is read again with every answer, so a repair shows at once.
 *
 * It must not import `routes/orders.ts`, which imports it.
 */
import type { OrderBook } from '@overdeck/contracts';
import { HttpServerRequest } from 'effect/unstable/http';
import { stat } from 'node:fs/promises';
import { dirname } from 'node:path';

import { createPromiseConcurrencyLimiter } from '../../../lib/concurrency.js';
import { orderBookIndexPath } from '../../../lib/orders/io.js';
import type { OrderIssueSources } from '../../../lib/orders/issue-sources.js';
import { deriveBookPhases, type OrderBookPhase, type OrderBookPhaseView } from '../../../lib/orders/phase.js';
import { peekBookReleaseStates } from '../../../lib/orders/release-evidence-cache.js';
import {
  computeBookProgress,
  listBooksAsync,
  liveOrderIssueLookup,
  lookUpOrderIssues,
  orderIssueLanding,
  orderIssueStoreStatus,
  readBookSpanningLandings,
  releasesDependents,
} from '../../../lib/orders/resolver.js';
import type { OrderBookProgress, OrderBookValidationResult, OrderIssueLookup, SpanningLandings } from '../../../lib/orders/types.js';
import { createOrderPrdLookup, orderPinnedHomes, validateBookForStart } from '../../../lib/orders/validate.js';
import { getProjectPanPaths } from '../../../lib/pan-dir/paths.js';
import { listProjectsAsync, type ProjectConfig } from '../../../lib/projects.js';
import { settleWithin } from '../../../lib/time-limit.js';
import { scopeOrderBookRead, type OrderReadScope } from '../order-read-scope.js';
import { createOrderIssueSources } from './order-issue-sources.js';

export interface AllBooksRow {
  id: string;
  name: string;
  project: string;
  projectName: string | null;
  phase: OrderBookPhase;
  queuePosition: number | null;
  finished: boolean;
  /** An archived book, and an item the caller may not read, carries only what this list needs. */
  items: OrderBook['items'] | Array<{ issue: string }>;
  /** Live books only. */
  settings?: OrderBook['settings'];
  /** Live books only. */
  progress?: OrderBookProgress;
  /** Drafts that could be checked only: without it the page claims nothing. */
  validation?: OrderBookValidationResult;
}

export interface AllOrdersPayload {
  books: AllBooksRow[];
  /** Projects whose first read is not over. */
  reading: number;
  failed: Array<{ project: string; projectName: string | null; message: string }>;
}

interface RegisteredProject {
  key: string;
  config: ProjectConfig;
}

/** The time and size of a project's `index.json`; null when it has none. */
type IndexStamp = { mtimeMs: number; size: number } | null;

export interface OrderBooksOverviewDeps {
  listProjects(): Promise<RegisteredProject[]>;
  /** The project's `.pan/` directory. Throws when its plan home does not resolve. */
  panDirOf(config: ProjectConfig): string;
  readIndexStamp(panDir: string): Promise<IndexStamp>;
  /** The books of a project in index order. Throws when a book cannot be read or the folder is gone. */
  readBooks(panDir: string): Promise<OrderBook[]>;
  issueSources(project: RegisteredProject): OrderIssueSources;
  lookUpIssues: typeof lookUpOrderIssues;
  issueLookup: OrderIssueLookup;
  storeStarted(): boolean;
  readLandings: typeof readBookSpanningLandings;
  prdLookup: typeof createOrderPrdLookup;
  now(): number;
}

const MAX_AGE_MS = 10 * 60_000;
const MAX_READS = 8;
/** How long an answer waits for project reads, for the tracker, and for merge proofs. */
const READ_WAIT_MS = 400;
const LOOKUP_WAIT_MS = 400;
const LANDING_WAIT_MS = 100;

/** What a project's last read found. */
interface KnownBooks {
  books: OrderBook[];
  stamp: IndexStamp;
  readAt: number;
  error?: string;
  /** Whether an issue has a PRD. Kept with the entry, because the lookup lists whole folders. */
  hasPrd: Map<string, boolean>;
}

interface Slot {
  known?: KnownBooks;
  /** Read the books again, whatever the index says. */
  outdated?: boolean;
  running?: Promise<void>;
}

/** A plan directory and the first project in projects.yaml that uses it. */
interface PlanHome extends RegisteredProject {
  panDir: string;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const isLive = (book: OrderBook): boolean => book.status !== 'complete';

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

async function readIndexStampLive(panDir: string): Promise<IndexStamp> {
  try {
    const { mtimeMs, size } = await stat(orderBookIndexPath(panDir));
    return { mtimeMs, size };
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

async function readBooksLive(panDir: string): Promise<OrderBook[]> {
  const books = await listBooksAsync(panDir);
  // No books is normal for a project; a folder that is gone is not.
  if (books.length === 0) {
    await stat(dirname(panDir)).catch((error: unknown) => {
      throw isMissing(error) ? new Error(`The folder ${dirname(panDir)} does not exist`) : error;
    });
  }
  return books;
}

const liveDeps: OrderBooksOverviewDeps = {
  listProjects: listProjectsAsync,
  panDirOf: (config) => getProjectPanPaths(config.path).panDir,
  readIndexStamp: readIndexStampLive,
  readBooks: readBooksLive,
  issueSources: (project) => createOrderIssueSources(project),
  lookUpIssues: lookUpOrderIssues,
  issueLookup: liveOrderIssueLookup,
  storeStarted: () => orderIssueStoreStatus().started,
  readLandings: readBookSpanningLandings,
  prdLookup: createOrderPrdLookup,
  now: () => Date.now(),
};

export interface OrderBooksOverview {
  read(scope: OrderReadScope | null): Promise<AllOrdersPayload>;
  /** Read a project again with the next answer: this server just made a book in it, perhaps its first. */
  bookCreated(panDir: string): void;
}

export function createOrderBooksOverview(overrides: Partial<OrderBooksOverviewDeps> = {}): OrderBooksOverview {
  const deps: OrderBooksOverviewDeps = { ...liveDeps, ...overrides };
  const slots = new Map<string, Slot>();
  const limited = createPromiseConcurrencyLimiter(MAX_READS);
  // `panDirOf` resolves symlinks on disk, so it is asked once per registry entry: a changed
  // projects.yaml gives new config objects.
  const panDirs = new WeakMap<ProjectConfig, { panDir: string } | { error: string }>();

  function panDirFor(config: ProjectConfig): { panDir: string } | { error: string } {
    let resolved = panDirs.get(config);
    if (!resolved) {
      try {
        resolved = { panDir: deps.panDirOf(config) };
      } catch (error) {
        resolved = { error: messageOf(error) };
      }
      panDirs.set(config, resolved);
    }
    return resolved;
  }

  async function refresh(panDir: string, slot: Slot, full: boolean): Promise<void> {
    const readAt = deps.now();
    slot.outdated = false;
    let stamp: IndexStamp = null;
    try {
      // Before the read, so a change during it is seen the next time.
      stamp = await deps.readIndexStamp(panDir);
      const before = slot.known?.stamp ?? null;
      if (!full && stamp?.mtimeMs === before?.mtimeMs && stamp?.size === before?.size) return;
      slot.known = { books: await deps.readBooks(panDir), stamp, readAt, hasPrd: new Map() };
    } catch (error) {
      slot.known = { books: [], stamp, readAt, error: messageOf(error), hasPrd: new Map() };
    }
  }

  /** Start what the rule in the module header asks for, and return every read this answer may wait for. */
  function startReads(homes: readonly PlanHome[]): Promise<void>[] {
    return homes.flatMap(({ panDir }) => {
      let slot = slots.get(panDir);
      if (!slot) slots.set(panDir, slot = {});
      if (slot.running) return [slot.running];
      const { known } = slot;
      // A project whose index exists and whose books could not be read is tried again each time: a
      // git merge can write the index before the book, and a repaired book does not change the index.
      const full = !known || slot.outdated === true || deps.now() - known.readAt >= MAX_AGE_MS || (known.error !== undefined && known.stamp !== null);
      if (!full && known.books.length === 0) return [];
      const current = slot;
      const running = limited(() => refresh(panDir, current, full)).finally(() => { current.running = undefined; });
      slot.running = running;
      return [running];
    });
  }

  async function read(scope: OrderReadScope | null): Promise<AllOrdersPayload> {
    const failed: AllOrdersPayload['failed'] = [];
    const fail = ({ key, config }: RegisteredProject, message: string) => failed.push({ project: key, projectName: config.name ?? null, message });

    const homes = new Map<string, PlanHome>();
    for (const project of await deps.listProjects()) {
      const resolved = panDirFor(project.config);
      if ('error' in resolved) fail(project, resolved.error);
      else if (!homes.has(resolved.panDir)) homes.set(resolved.panDir, { ...project, panDir: resolved.panDir });
    }
    for (const panDir of slots.keys()) if (!homes.has(panDir)) slots.delete(panDir);

    const reads = startReads([...homes.values()]);
    if (reads.length > 0) {
      await settleWithin(Promise.all(reads), READ_WAIT_MS, () => new Error('still reading')).catch(() => undefined);
    }

    let reading = 0;
    const found: Array<{ home: PlanHome; known: KnownBooks }> = [];
    for (const home of homes.values()) {
      const known = slots.get(home.panDir)?.known;
      if (!known) reading += 1;
      else if (known.error !== undefined) fail(home, known.error);
      else if (known.books.length > 0) found.push({ home, known });
    }
    return { books: await rowsOf(found, scope), reading, failed };
  }

  async function rowsOf(found: ReadonlyArray<{ home: PlanHome; known: KnownBooks }>, scope: OrderReadScope | null): Promise<AllBooksRow[]> {
    const projects = found.map(({ home, known }) => ({ home, known, sources: deps.issueSources(home) }));
    const live = projects.flatMap(({ known }) => known.books.filter(isLive));

    const sourcesOf = new Map<string, OrderIssueSources[]>();
    for (const { known, sources } of projects) {
      for (const issue of new Set(known.books.filter(isLive).flatMap((book) => book.items.map((item) => item.issue.toUpperCase())))) {
        sourcesOf.set(issue, [...(sourcesOf.get(issue) ?? []), sources]);
      }
    }
    await deps.lookUpIssues([...sourcesOf.keys()], {
      lane: 'background',
      timeoutMs: LOOKUP_WAIT_MS,
      canLookUp: (issue) => (sourcesOf.get(issue) ?? []).some((sources) => sources.trackerOf(issue).status === 'connected'),
    });

    // One lookup for all books: it walks the whole issue store.
    const states = deps.issueLookup([...new Set(live.flatMap((book) => book.items.flatMap((item) =>
      [item.issue, ...item.prereqs, ...(item.releasePrereqs ?? []).map((prereq) => prereq.issue)].map((id) => id.toUpperCase()))))]);
    const lookup: OrderIssueLookup = (ids) => new Map(ids.flatMap((id) => {
      const state = states.get(id.toUpperCase());
      return state ? [[id.toUpperCase(), state] as const] : [];
    }));
    const landings = await deps.readLandings(live, lookup, { waitMs: LANDING_WAIT_MS });
    const storeStarted = deps.storeStarted();

    return projects.flatMap(({ home, known, sources }) => {
      const progress = new Map(known.books.filter(isLive).map((book) => [book.id, computeBookProgress(book, lookup, landings)] as const));
      // An archived book gets no progress: each closed issue costs a file check.
      const phases = deriveBookPhases(known.books, (book) => progress.get(book.id) ?? { total: 0, drained: false });
      return known.books.map((book): AllBooksRow => {
        const head = { id: book.id, name: book.name, project: home.key, projectName: home.config.name ?? null, ...phases.get(book.id)! };
        const bookProgress = progress.get(book.id);
        if (!bookProgress) return { ...head, items: book.items.map(({ issue }) => ({ issue })) };
        const validation = storeStarted ? validationOf(book, home, known, sources, lookup) : undefined;
        return { ...head, ...scopedFields(book, head, bookProgress, validation, scope, lookup, landings) };
      });
    });
  }

  /** The start checks of a draft, or undefined while an issue of it has no row: a missing row then says nothing. */
  function validationOf(book: OrderBook, home: PlanHome, known: KnownBooks, sources: OrderIssueSources, lookup: OrderIssueLookup): OrderBookValidationResult | undefined {
    if (book.status !== 'draft') return undefined;
    const issues = book.items.map((item) => item.issue);
    const rows = lookup(issues);
    if (!issues.every((issue) => rows.has(issue.toUpperCase()))) return undefined;
    const pinnedHomes = orderPinnedHomes(issues);
    const findPrd = deps.prdLookup(home.panDir, sources, pinnedHomes);
    const hasPrd = (issue: string): boolean => {
      const answer = known.hasPrd.get(issue) ?? findPrd(issue);
      known.hasPrd.set(issue, answer);
      return answer;
    };
    return validateBookForStart(home.panDir, book, { issueLookup: lookup, storeStarted: true, issueSources: sources, hasPrd, books: known.books, pinnedHomes });
  }

  function bookCreated(panDir: string): void {
    const slot = slots.get(panDir);
    if (slot) slot.outdated = true;
  }

  return { read, bookCreated };
}

/** The fields of a live row as `scope` may read them, by the same rule as the read of one project. */
function scopedFields(
  book: OrderBook,
  phase: OrderBookPhaseView,
  progress: OrderBookProgress,
  validation: OrderBookValidationResult | undefined,
  scope: OrderReadScope | null,
  lookup: OrderIssueLookup,
  landings: SpanningLandings,
): Pick<AllBooksRow, 'items' | 'settings' | 'progress' | 'validation'> {
  const scoped = scopeOrderBookRead({
    ...book,
    ...phase,
    progress,
    validation: validation ?? { blocks: [], warns: [] },
    itemReadiness: {},
    // Only the waiting reason of a hidden item reads these two.
    prerequisiteTerminal: scope ? prerequisitesDone(book, lookup, landings) : {},
    ...(scope ? { releaseStates: peekBookReleaseStates(book, lookup) } : {}),
  }, scope);
  return {
    items: scoped.items,
    settings: scoped.settings,
    progress: scoped.progress,
    ...(validation ? { validation: scoped.validation } : {}),
  };
}

function prerequisitesDone(book: OrderBook, lookup: OrderIssueLookup, landings: SpanningLandings): Record<string, boolean> {
  const ids = [...new Set(book.items.flatMap((item) => item.prereqs.map((prereq) => prereq.toUpperCase())))];
  const states = lookup(ids);
  return Object.fromEntries(ids.map((id) => {
    const state = states.get(id);
    return [id, state ? releasesDependents(orderIssueLanding(id, state, landings)) : false];
  }));
}

/** The instance `GET /api/orders?all=1` answers from. */
export const orderBooksOverview = createOrderBooksOverview();

/** Whether a request to `/api/orders` asks for the books of all projects. */
export function wantsAllProjects(request: HttpServerRequest.HttpServerRequest): boolean {
  const url = HttpServerRequest.toURL(request);
  return url._tag === 'Some' && url.value.searchParams.get('all') === '1';
}
