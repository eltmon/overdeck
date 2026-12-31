import { existsSync, readFileSync } from 'node:fs';
import type { OrderBook } from '@overdeck/contracts';
import type { SequenceNode } from '../backlog/types.js';
import { parseSequenceMd } from '../backlog/sequence-io.js';
import type { NetworkLane } from '../network/network-call.js';
import { settleWithin } from '../time-limit.js';
import { findProjectByPath } from '../projects.js';
import { hasRegisteredMembers } from '../workspace-manager/issue-members.js';
import { backlogSequencePath, listOrderBookIds, listOrderBookIdsAsync, readOrderBook, readOrderBookAsync, readOrderBookIndex } from './io.js';
import { isListedAsParked } from '../backlog/parked-list.js';
import { readBlockerLandings, type BlockerLandingSource } from './blocker-landing-source.js';
import { orderIssueStateOf, peekMergeLanding, releasesOnMerge } from './merge-landing.js';
import type { OrderBookItemProgress, OrderBookProgress, OrderIssueLookup, OrderIssueState, SpanningLandings } from './types.js';

const COMPLETE_STATUS = 'complete';

/**
 * The issue prefix (e.g. "PAN") of the project that owns an orders directory,
 * or null when it cannot be determined. `panDir` is `<planHome>/.pan`, which
 * lives inside a registered checkout, so path containment is the match.
 */
function issuePrefixForStateRoot(panDir: string): string | null {
  try {
    const byPath = findProjectByPath(panDir);
    return byPath?.issue_prefix ? byPath.issue_prefix.toUpperCase() : null;
  } catch {
    return null;
  }
}

/**
 * Canonical form for an order-book issue reference: bare digits gain the
 * project prefix ("2351" → "PAN-2351"); anything else passes through
 * unchanged. Books written before the write door normalized on entry carry
 * bare numbers; every read-side consumer (validation, progress, membership,
 * dispatch) resolves them through this.
 */
export function normalizeOrderIssueId(panDir: string, issueId: string): string {
  if (!/^\d+$/.test(issueId)) return issueId;
  const prefix = issuePrefixForStateRoot(panDir);
  return prefix ? `${prefix}-${issueId}` : issueId;
}

function normalizeBookIssues(panDir: string, book: OrderBook): OrderBook {
  const hasBare = book.items.some(
    (item) => /^\d+$/.test(item.issue) || item.prereqs.some((prereq) => /^\d+$/.test(prereq)),
  );
  if (!hasBare) return book;
  const prefix = issuePrefixForStateRoot(panDir);
  if (!prefix) return book;
  const expand = (id: string): string => (/^\d+$/.test(id) ? `${prefix}-${id}` : id);
  return {
    ...book,
    items: book.items.map((item) => ({
      ...item,
      issue: expand(item.issue),
      prereqs: item.prereqs.map(expand),
    })),
  };
}

type IssueServiceModule = typeof import('../../dashboard/server/services/issue-service-singleton.js');
let issueServiceModule: IssueServiceModule | null = null;

function loadIssueServiceModuleSync(): IssueServiceModule {
  if (issueServiceModule) return issueServiceModule;
  // Lazy require avoids a static lib → dashboard server dependency.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  issueServiceModule = require('../../dashboard/server/services/issue-service-singleton.js') as IssueServiceModule;
  return issueServiceModule;
}

async function loadIssueServiceModule(): Promise<IssueServiceModule> {
  if (issueServiceModule) return issueServiceModule;
  issueServiceModule = await import('../../dashboard/server/services/issue-service-singleton.js');
  return issueServiceModule;
}

function labelNames(issue: Record<string, unknown>): string[] {
  const labels = Array.isArray(issue.labels) ? issue.labels : [];
  return labels
    .map((label) =>
      typeof label === 'string'
        ? label
        : typeof label === 'object' && label !== null && typeof (label as { name?: unknown }).name === 'string'
          ? (label as { name: string }).name
          : '',
    )
    .filter(Boolean)
    .map((label) => label.toLowerCase());
}

function issueIdentifier(issue: Record<string, unknown>): string {
  for (const key of ['identifier', 'issueId', 'id']) {
    const value = issue[key];
    if (typeof value === 'string' && value) return value.toUpperCase();
  }
  return '';
}

function issueIsClosed(issue: Record<string, unknown>): boolean {
  const values = [issue.canonicalStatus, issue.status, issue.state]
    .map((value) => (typeof value === 'string' ? value.toLowerCase().replace(/[ -]/g, '_') : ''));
  return values.some((value) =>
    ['done', 'completed', 'closed', 'canceled', 'cancelled'].includes(value),
  );
}

export const liveOrderIssueLookup: OrderIssueLookup = (issueIds) => {
  const wanted = new Set(issueIds.map((id) => id.toUpperCase()));
  const result = new Map<string, OrderIssueState>();
  try {
    const { getSharedIssueService } = loadIssueServiceModuleSync();
    const issues = getSharedIssueService().getIssues({ cycle: 'all', includeCompleted: true }) as Array<Record<string, unknown>>;
    for (const issue of issues) {
      const id = issueIdentifier(issue);
      if (!wanted.has(id)) continue;
      result.set(id, orderIssueStateOf({
        issue: id,
        open: !issueIsClosed(issue),
        labels: labelNames(issue),
        parkedListed: isListedAsParked(id),
        title: typeof issue.title === 'string' ? issue.title : '',
        // `canonicalStatus`, not `status`: a canceled GitHub row shows the status `Todo`.
        closedWithoutWork: issue.closedWithoutWork === true || issue.canonicalStatus === 'canceled',
      }));
    }
  } catch {
    // A non-server caller receives missing issue state and validation blocks safely.
  }
  return result;
};

export interface OrderIssueBackfillService {
  isStarted(): boolean;
  /** Uppercase identifiers the latest poll returned — not a backfilled row, so an unpolled issue is asked for again (PAN-6923). */
  issueIds(): ReadonlySet<string>;
  /** Whether the first poll is over; before that a missing row says nothing. */
  hasPolledOnce(): boolean;
  /** Look up issues in as few requests as possible; background work waits for the first poll. */
  backfillIssues(issueIds: readonly string[], options: { lane: NetworkLane }): Promise<void>;
}

function defaultOrderIssueBackfillService(): OrderIssueBackfillService {
  const { getSharedIssueService, isSharedIssueServiceStarted } = loadIssueServiceModuleSync();
  return {
    isStarted: () => isSharedIssueServiceStarted(),
    // PAN-6923: polled identifiers only (not every backfilled row too), so
    // lookUpOrderIssues asks again for an unpolled issue instead of trusting
    // a possibly-stale earlier backfill forever.
    issueIds: () => {
      const issues = getSharedIssueService().getCachedTrackerIssues() as Array<Record<string, unknown>>;
      return new Set(issues.map((issue) => issueIdentifier(issue)).filter(Boolean));
    },
    hasPolledOnce: () => getSharedIssueService().hasPolledOnce(),
    backfillIssues: (issueIds, lookup) => getSharedIssueService().backfillIssues(issueIds, lookup),
  };
}

/**
 * PAN-6923: look up the issues of `issueIds` the cache does not hold. Waits at
 * most `timeoutMs`; never throws. Does nothing when the service has not
 * started. Unlike `backfillUnknownOrderIssues`, it runs on an empty cache,
 * because the caller names a few issues rather than asking it to scan.
 *
 * PAN-7396: in the `background` lane it returns at once while the first poll
 * runs, and the lookup follows when that poll is over. A lookup that outlives
 * `timeoutMs` goes on, and the next read has its answer. `foreground` is for a
 * person's action.
 */
export async function lookUpOrderIssues(
  issueIds: readonly string[],
  options: { timeoutMs?: number; service?: OrderIssueBackfillService; canLookUp?: (issueId: string) => boolean; lane?: NetworkLane } = {},
): Promise<void> {
  let service: OrderIssueBackfillService;
  try {
    service = options.service ?? defaultOrderIssueBackfillService();
  } catch {
    return;
  }

  try {
    if (!service.isStarted()) return;
    const cached = service.issueIds();
    const canLookUp = options.canLookUp ?? (() => true);
    const wanted = new Set(
      issueIds
        .map((id) => id.toUpperCase())
        .filter((id) => !cached.has(id) && canLookUp(id)),
    );
    if (wanted.size === 0) return;

    const timeoutMs = options.timeoutMs ?? 3000;
    const lane = options.lane ?? 'background';
    const pending = service.backfillIssues([...wanted], { lane }).catch(() => undefined);
    if (lane !== 'foreground' && !service.hasPolledOnce()) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    });
    try {
      await Promise.race([pending, timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  } catch {
    // Fail safe: a lookup problem leaves the book reading as it does today.
  }
}

/**
 * Ask the tracker for every issue of a `ready` or `running` book that the issue cache does not hold,
 * so a book whose issues closed outside the closed window still reads as finished (PAN-5599 D5).
 * Does nothing when the service is not started or empty.
 */
export async function backfillUnknownOrderIssues(
  books: readonly OrderBook[],
  options: { timeoutMs?: number; service?: OrderIssueBackfillService } = {},
): Promise<void> {
  let service: OrderIssueBackfillService;
  try {
    service = options.service ?? defaultOrderIssueBackfillService();
  } catch {
    return;
  }

  try {
    if (!service.isStarted()) return;
    const cached = service.issueIds();
    if (cached.size === 0) return;

    const wanted = new Set<string>();
    for (const book of books) {
      if (book.status !== 'ready' && book.status !== 'running') continue;
      for (const item of book.items) {
        const id = item.issue.toUpperCase();
        if (!cached.has(id)) wanted.add(id);
      }
    }
    if (wanted.size === 0) return;

    await lookUpOrderIssues([...wanted], { service, timeoutMs: options.timeoutMs });
  } catch {
    // Fail safe: a backfill problem leaves the book reading as it does today.
  }
}

/**
 * Load the issue-service module through `import()` and start the shared service without polling.
 *
 * Test seam: no production caller (the dashboard starts the shared service itself). Tests call it so
 * the resolver's module cache holds the mocked issue-service module, which the `require()` path in
 * `loadIssueServiceModuleSync` cannot reach (PAN-3958 CH-8).
 */
export async function ensureOrderIssueStore(): Promise<void> {
  const { startSharedIssueService } = await loadIssueServiceModule();
  await startSharedIssueService({ skipPolling: true });
}

export function orderIssueStoreStatus(): { started: boolean; issueCount: number } {
  try {
    const { getSharedIssueService, isSharedIssueServiceStarted } = loadIssueServiceModuleSync();
    const started = isSharedIssueServiceStarted();
    const issueCount = getSharedIssueService().getIssues({ cycle: 'all', includeCompleted: true }).length as number;
    return { started, issueCount };
  } catch {
    return { started: false, issueCount: 0 };
  }
}

/** The order-book read door for synchronous callers; `listBooksAsync` is the same read without sync fs. */
export function listBooks(panDir: string): OrderBook[] {
  return listOrderBookIds(panDir).map((id) => {
    const book = readOrderBook(panDir, id);
    if (!book) throw new Error(`Order book index references missing book ${id}`);
    return normalizeBookIssues(panDir, book);
  });
}

/** Every book of a project in index order, read without blocking the event loop. */
export async function listBooksAsync(panDir: string): Promise<OrderBook[]> {
  return Promise.all((await listOrderBookIdsAsync(panDir)).map(async (id) => {
    const book = await readOrderBookAsync(panDir, id);
    if (!book) throw new Error(`Order book index references missing book ${id}`);
    return normalizeBookIssues(panDir, book);
  }));
}

export function getBookAsync(panDir: string, bookId: string): Promise<OrderBook | null> {
  return readOrderBookAsync(panDir, bookId).then((book) => (book ? normalizeBookIssues(panDir, book) : null));
}

/** The first 'ready' book in index.json queue order, or null if none is ready. */
export async function firstReadyBookInQueue(panDir: string): Promise<OrderBook | null> {
  for (const entry of readOrderBookIndex(panDir)) {
    const book = await getBookAsync(panDir, entry.id);
    if (book?.status === 'ready') return book;
  }
  return null;
}

export function membership(panDir: string): Map<string, string> {
  const result = new Map<string, string>();
  for (const book of listBooks(panDir)) {
    if (book.status === COMPLETE_STATUS) continue;
    for (const item of book.items) {
      const issue = item.issue.toUpperCase();
      const existing = result.get(issue);
      if (existing && existing !== book.id) {
        throw new Error(`Issue ${issue} belongs to multiple non-complete order books: ${existing}, ${book.id}`);
      }
      result.set(issue, book.id);
    }
  }
  return result;
}

export function backlogCandidates(panDir: string, limit: number): SequenceNode[] {
  if (limit <= 0) return [];
  const path = backlogSequencePath(panDir);
  if (!existsSync(path)) return [];
  const parsed = parseSequenceMd(readFileSync(path, 'utf8'));
  if (!parsed.ok) throw new Error(`Could not parse backlog sequence: ${parsed.error}`);

  const assigned = membership(panDir);
  return [...parsed.doc.nodes]
    .sort((a, b) => a.rank - b.rank)
    .filter((node) => !assigned.has(node.issue.toUpperCase()))
    .slice(0, limit);
}

/**
 * PAN-6944: whether a tracker-closed issue spans registered projects. An
 * unreadable membership record counts as spanning, so the caller fails closed
 * (the issue reads incomplete, never landed).
 */
function closedIssueSpans(issueId: string): boolean {
  try {
    return hasRegisteredMembers(issueId);
  } catch {
    return true;
  }
}

/** How one book item or prerequisite stands, from its tracker state (see {@link orderIssueLanding}). */
export type OrderIssueLanding = Pick<OrderBookItemProgress, 'closed' | 'parked' | 'terminal' | 'incomplete' | 'merged' | 'abandoned'>;

/**
 * The one landing rule for book progress and external prerequisites.
 *
 * An ordinary issue keeps the legacy semantics: tracker-closed is landed and
 * terminal, parked is terminal. A spanning issue (PAN-6944) that the tracker
 * reports closed counts as landed only when `landings` holds a merged verdict
 * from `verifyEveryMemberPr` for it; otherwise it is `incomplete`: not closed,
 * not landed and not terminal, even when parked, so a dependent stays blocked
 * and the book does not drain. The membership record is read only for
 * tracker-closed issues, so open and ordinary issues take the current path.
 *
 * PAN-7353: an open issue with a `true` verdict in `landings` is `merged`. It
 * releases its dependents ({@link releasesDependents}) and is still neither
 * closed nor terminal, so the book does not drain earlier.
 *
 * PAN-7627: `abandoned` only marks a closed issue whose work was not done. It
 * stays closed and terminal, so it still releases its dependents.
 */
export function orderIssueLanding(
  issueId: string,
  state: OrderIssueState | undefined,
  landings?: SpanningLandings,
): OrderIssueLanding {
  const closed = state ? !state.open : false;
  const parked = state?.parked ?? false;
  if (closed && closedIssueSpans(issueId) && landings?.get(issueId.toUpperCase()) !== true) {
    return { closed: false, parked, terminal: false, incomplete: true };
  }
  const merged = state?.open === true && landings?.get(issueId.toUpperCase()) === true;
  return {
    closed,
    parked,
    terminal: closed || parked,
    ...(merged ? { merged: true as const } : {}),
    ...(closed && state?.abandoned ? { abandoned: true as const } : {}),
  };
}

/** PAN-7353: whether a prerequisite in this state lets its dependents start. */
export function releasesDependents(landing: Pick<OrderIssueLanding, 'terminal' | 'merged'>): boolean {
  return landing.terminal || landing.merged === true;
}

export interface SpanningLandingDeps {
  /** The merge proof; defaults to `verifyEveryMemberPr` (`cloister/merge-completeness.ts`). */
  verifyMerged?: (issueId: string) => Promise<{ merged: boolean }>;
  /** PAN-7353: the merge verdict of an open GitLab prerequisite from the last settled listing; defaults to `peekMergeLanding`. */
  peekMerge?: typeof peekMergeLanding;
  /** PAN-8314: whether the merge alone releases the dependents of an issue; defaults to `releasesOnMerge`. */
  releasesOnMerge?: (issueId: string) => boolean;
  /** PAN-8314: the landings of the other open prerequisites; defaults to `readBlockerLandings`. */
  blockerLandings?: BlockerLandingSource;
  /**
   * PAN-7396: how long to wait for the proofs, for a reader that must answer
   * from local state. A proof that takes longer reads as unmerged now, goes
   * on, and is there for the next read. Without it the caller waits for every proof.
   */
  waitMs?: number;
}

/**
 * Spanning issues already proven merged in this process. A merged PR stays
 * merged, so a positive verdict is not read from the forge again on every book
 * read; a negative one is, so a late merge shows at once.
 */
const provenMerged = new Set<string>();
/** Proofs still running, so a reader that did not wait and the next one share a single forge read. */
const runningProofs = new Map<string, Promise<boolean>>();

function proveMerged(id: string, verify: NonNullable<SpanningLandingDeps['verifyMerged']>): Promise<boolean> {
  const running = runningProofs.get(id);
  if (running) return running;
  const proof = (async () => {
    try {
      const merged = (await verify(id)).merged === true;
      if (merged) provenMerged.add(id);
      return merged;
    } catch {
      return false;
    }
  })().finally(() => runningProofs.delete(id));
  runningProofs.set(id, proof);
  return proof;
}

/** Test seam: no production caller; tests reset the merged-verdict memo between cases. */
export function clearSpanningLandingMemo(): void {
  provenMerged.clear();
  runningProofs.clear();
}

async function defaultVerifyMerged(issueId: string): Promise<{ merged: boolean }> {
  // Lazy: the merge proof pulls in the forge and merge-set modules, which order reads do not need.
  const { verifyEveryMemberPr } = await import('../cloister/merge-completeness.js');
  return verifyEveryMemberPr(issueId);
}

/**
 * PAN-6944: the merge verdict of every tracker-closed spanning issue among
 * `issueIds`, for {@link computeBookProgress} and {@link orderIssueLanding}.
 * Ordinary and open issues get no entry and cost no forge read. A proof that
 * throws reads as unmerged. Never throws.
 */
export async function readSpanningLandings(
  issueIds: readonly string[],
  issueLookup: OrderIssueLookup = liveOrderIssueLookup,
  deps: SpanningLandingDeps = {},
): Promise<SpanningLandings> {
  const ids = [...new Set(issueIds.map((id) => id.toUpperCase()))];
  let state: ReadonlyMap<string, OrderIssueState>;
  try {
    state = issueLookup(ids);
  } catch {
    return new Map();
  }
  const verify = deps.verifyMerged ?? defaultVerifyMerged;
  const closedSpanning = ids.filter((id) => {
    const issue = state.get(id);
    return issue !== undefined && !issue.open && closedIssueSpans(id);
  });
  const verdicts = await Promise.all(closedSpanning.map(async (id) => {
    if (provenMerged.has(id)) return [id, true] as const;
    const proof = proveMerged(id, verify);
    const merged = deps.waitMs === undefined ? await proof
      : await settleWithin(proof, deps.waitMs, () => new Error('the merge proof takes longer')).catch(() => false);
    return [id, merged] as const;
  }));
  return new Map(verdicts);
}

/**
 * PAN-7353, PAN-8314: the open ordinary prerequisites of every unfinished book
 * that release their dependents: merged, with a green main that has the merge.
 * On GitLab the merge is enough. Epics, parked issues and issues reopened after
 * their close-out keep the tracker rule. It never waits for the forge.
 */
async function peekPrerequisiteLandings(
  books: readonly OrderBook[],
  issueLookup: OrderIssueLookup,
  deps: SpanningLandingDeps,
): Promise<Array<readonly [string, true]>> {
  const ids = [...new Set(books
    .filter((book) => book.status !== COMPLETE_STATUS)
    .flatMap((book) => book.items.flatMap((item) => item.prereqs.map((prereq) => prereq.toUpperCase()))))];
  if (ids.length === 0) return [];
  let state: ReadonlyMap<string, OrderIssueState>;
  try {
    state = issueLookup(ids);
  } catch {
    return [];
  }
  const open = ids.filter((id) => {
    const row = state.get(id);
    return row !== undefined && row.open && !row.parked && !row.epic && !row.closedOut;
  });
  const onMerge = new Set(open.filter(deps.releasesOnMerge ?? releasesOnMerge));
  const landings = await (deps.blockerLandings ?? readBlockerLandings)(open.filter((id) => !onMerge.has(id)));
  return open
    .filter((id) => (onMerge.has(id) ? (deps.peekMerge ?? peekMergeLanding)(id)?.state === 'merged' : landings.get(id)?.state === 'landed'))
    .map((id) => [id, true] as const);
}

/**
 * {@link readSpanningLandings} for every item and prerequisite of `books`, plus
 * the landed, open ordinary prerequisites (PAN-7353, PAN-8314).
 */
export async function readBookSpanningLandings(
  books: readonly OrderBook[],
  issueLookup: OrderIssueLookup = liveOrderIssueLookup,
  deps: SpanningLandingDeps = {},
): Promise<SpanningLandings> {
  const [spanning, prerequisites] = await Promise.all([
    readSpanningLandings(books.flatMap((book) => book.items.flatMap((item) => [item.issue, ...item.prereqs])), issueLookup, deps),
    peekPrerequisiteLandings(books, issueLookup, deps),
  ]);
  return new Map([...spanning, ...prerequisites]);
}

/**
 * Book progress. `landings` (from {@link readBookSpanningLandings}) carries the
 * merge proof of tracker-closed spanning issues; without an entry such an issue
 * reads incomplete (PAN-6944). Ordinary issues ignore it.
 */
export function computeBookProgress(
  book: OrderBook,
  issueLookup: OrderIssueLookup = liveOrderIssueLookup,
  landings?: SpanningLandings,
): OrderBookProgress {
  const state = issueLookup(book.items.map((item) => item.issue));
  const items = book.items.map((item): OrderBookItemProgress => ({
    issue: item.issue,
    lane: item.lane,
    order: item.order,
    ...orderIssueLanding(item.issue, state.get(item.issue.toUpperCase()), landings),
  }));
  return {
    bookId: book.id,
    total: items.length,
    landed: items.filter((item) => item.closed && !item.abandoned).length,
    items,
    drained: items.every((item) => item.terminal),
  };
}
