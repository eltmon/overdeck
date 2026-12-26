/**
 * The flywheel's order books (PAN-3917 D12).
 *
 * This module used to own the flywheel run: spawn, pause, resume, abort, the
 * cohort computation, the devcontainer runtime probe, the resume contract, and
 * the run-record reads that tied them together. D12 deletes all of it — the
 * flywheel is a loop skill now, and `pan flywheel start` launches a
 * conversation running it. Run records, telemetry, substrate-bug weights and
 * the FlywheelPage go with it.
 *
 * What stays is the one thing other code still asks this module: which issues
 * the current order book covers. It is derived — the book comes from the repo's
 * `.pan/orders/` queue, not from a stored run. (`isIssueInResolvedPipeline`
 * went with the cohort code that was its only caller; the cloister's pipeline
 * membership consumer is `merge-eligibility.ts`.)
 */
import type { OrderBook, OrderBookItem } from '@overdeck/contracts';
import type { OrderBookProgress, OrderIssueLookup } from '../orders/types.js';
import type { SpanningLandingDeps } from '../orders/resolver.js';
import { getProjectPanPaths } from '../pan-dir/paths.js';
import { listProjectsSync } from '../projects.js';
import { currentOrderBook, isBookFinished } from '../orders/phase.js';
import { computeBookProgress, liveOrderIssueLookup, listBooks, readBookSpanningLandings } from '../orders/resolver.js';

export interface ActiveOrderBookIssuesDeps {
  /** The `.pan/` directory that holds `orders/`; defaults to `getProjectPanPaths(projectRoot).panDir`. */
  planHome?: (projectRoot: string) => string | null;
  listBooks?: typeof listBooks;
  issueLookup?: OrderIssueLookup;
  /** Merge-proof seams for spanning issues (PAN-6944). */
  spanning?: SpanningLandingDeps;
}

/**
 * The issues in the project's current order book.
 *
 * The book used to be named by the active run's launch metadata. With run
 * records deleted the queue answers it directly: the running book, else the
 * next ready one that is not finished (PAN-5599). No run id, no stored
 * pointer. A draft book is never the current one — drafts are not
 * dispatchable, which is the whole reason callers ask.
 *
 * Two production callers: `GET /api/backlog/issue-state` in the dashboard, and
 * autonomous work dispatch in the deacon child, whose label gate refuses before
 * any book is read (D7). No backfill: this keeps the plain lookup.
 */
export async function activeOrderBookIssues(
  projectRoot: string,
  deps: ActiveOrderBookIssuesDeps = {},
): Promise<ReadonlySet<string>> {
  // PAN-6965: `listBooks` reads `<panDir>/orders`, so it needs the plan home's `.pan/`, not its checkout root.
  const planHome = deps.planHome?.(projectRoot) ?? getProjectPanPaths(projectRoot).panDir;
  if (!planHome) return new Set();
  const lookup = deps.issueLookup ?? liveOrderIssueLookup;
  const books = (deps.listBooks ?? listBooks)(planHome);
  const landings = await readBookSpanningLandings(books, lookup, deps.spanning);
  const book = currentOrderBook(
    books,
    (candidate) => isBookFinished(computeBookProgress(candidate, lookup, landings)),
  );
  return new Set(book?.items.map((item) => item.issue.toUpperCase()) ?? []);
}

/** One registered project whose order books dispatch may read (PAN-6944). */
export interface OrderBookOwner {
  key: string;
  projectRoot: string;
}

/** An issue's place in the current book of one owner. */
export interface ActiveBookEntry {
  /** Registry key of the project that owns the book (stores it, controls it). */
  owner: string;
  /** The owner's `.pan/` directory the book was read from. */
  panDir: string;
  book: OrderBook;
  item: OrderBookItem;
  progress: OrderBookProgress;
}

export interface ActiveOrderBookIndex {
  /** Upper-case qualified issue → every current book that holds it; more than one entry is a duplicate. */
  byIssue: ReadonlyMap<string, readonly ActiveBookEntry[]>;
  /** Owners whose books could not be read; their items are absent from `byIssue`. */
  unreadable: readonly { owner: string; reason: string }[];
}

export interface ActiveOrderBookIndexDeps {
  /** The book owners to index; defaults to every registered project. */
  owners?: () => readonly OrderBookOwner[];
  /** An owner's `.pan/` directory; defaults to `getProjectPanPaths(projectRoot).panDir`. */
  panDir?: (projectRoot: string) => string | null;
  listBooks?: typeof listBooks;
  issueLookup?: OrderIssueLookup;
  /** Merge-proof seams for spanning issues (PAN-6944). */
  spanning?: SpanningLandingDeps;
}

function registeredBookOwners(): OrderBookOwner[] {
  return listProjectsSync().map(({ key, config }) => ({ key, projectRoot: config.path }));
}

/**
 * PAN-6944: the current book of every book owner, indexed by qualified issue.
 *
 * A book can schedule an issue whose home is another project, so "which book
 * releases this issue" is not answered by the issue's own project. Each owner
 * contributes its current book by the same rule as `activeOrderBookIssues`,
 * read from its `.pan/` directory (`getProjectPanPaths`, as the order routes
 * read it). Owners that share one plan home contribute that home's book once,
 * so a shared plan home never reads as duplicate ownership. `listBooks`
 * already expands bare numbers against the book's own project, so keys are
 * qualified.
 */
export async function activeOrderBookIndex(deps: ActiveOrderBookIndexDeps = {}): Promise<ActiveOrderBookIndex> {
  const lookup = deps.issueLookup ?? liveOrderIssueLookup;
  const readBooks = deps.listBooks ?? listBooks;
  const byIssue = new Map<string, ActiveBookEntry[]>();
  const unreadable: { owner: string; reason: string }[] = [];
  const seenPanDirs = new Set<string>();
  for (const owner of (deps.owners ?? registeredBookOwners)()) {
    try {
      const panDir = deps.panDir ? deps.panDir(owner.projectRoot) : getProjectPanPaths(owner.projectRoot).panDir;
      if (!panDir || seenPanDirs.has(panDir)) continue;
      seenPanDirs.add(panDir);
      const books = readBooks(panDir);
      // PAN-6944: a tracker-closed spanning issue counts as landed only with its merge proof.
      const landings = await readBookSpanningLandings(books, lookup, deps.spanning);
      const book = currentOrderBook(books, (candidate) => isBookFinished(computeBookProgress(candidate, lookup, landings)));
      if (!book) continue;
      const progress = computeBookProgress(book, lookup, landings);
      for (const item of book.items) {
        const issue = item.issue.toUpperCase();
        const entries = byIssue.get(issue) ?? [];
        entries.push({ owner: owner.key, panDir, book, item, progress });
        byIssue.set(issue, entries);
      }
    } catch (error) {
      unreadable.push({ owner: owner.key, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  return { byIssue, unreadable };
}
