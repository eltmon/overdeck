/**
 * A repository's open issues without reading every page each time (PAN-7251).
 *
 * The pipeline gather needs all open issues with their labels: eight pages,
 * one after the other, for a repository with 800. This keeps the last list
 * that was proven complete, also over a restart, asks GitHub only for the
 * issues that changed since, and proves the result again.
 *
 * GitHub changes `updated_at` when an issue is opened, closed, reopened or
 * labelled, so all of these are among the changed ones. What does not show
 * there (a deleted or transferred issue) makes the count differ. The list is
 * read in full when there is none, when it is over a day old (a renamed label
 * changes no issue), when more changed than one page holds, and when the count
 * differs. After a read of every page the changes since its start are taken
 * over too: when an issue closes while the pages are read, the pages shift and
 * an open one can fall out, and without that the count could still fit. A list
 * that fits GitHub's count then is proven complete; only such a list is kept.
 */
export interface OpenIssue { number: number; labels: string[] }
export interface ChangedIssue extends OpenIssue { state: 'open' | 'closed' }

export interface OpenIssueListDeps {
  /** Every page, now. */
  listAll(owner: string, repo: string): Promise<OpenIssue[]>;
  /** Issues of any state changed at or after `since`; pull requests left out. `complete` is false when there were more than one page. */
  listChanged(owner: string, repo: string, since: string): Promise<{ issues: ChangedIssue[]; complete: boolean }>;
  count(owner: string, repo: string): Promise<number>;
}

export interface OpenIssueListStore {
  getStale(tracker: string, cacheKey: string): { data: unknown } | null;
  set(tracker: string, cacheKey: string, data: unknown): void;
}

interface KeptOpenIssues {
  /** When the read of these began; the next one asks for changes since then. */
  asOf: number;
  /** When all pages were last read. */
  fullAt: number;
  issues: OpenIssue[];
}

const CACHE_TRACKER = 'open-issues';
const FULL_READ_MS = 24 * 60 * 60_000;
/** The clock of this machine may be ahead of GitHub's; an issue that is listed twice does no harm. */
const OVERLAP_MS = 5 * 60_000;

let store: OpenIssueListStore | null = null;
const lists = new Map<string, KeptOpenIssues>();
/** The lists this module gave out as complete. */
const provenLists = new WeakSet<readonly OpenIssue[]>();

export function setOpenIssueListStore(next: OpenIssueListStore | null): void {
  store = next;
  lists.clear();
}

export function isProvenComplete(issues: readonly OpenIssue[]): boolean {
  return provenLists.has(issues);
}

/** A list that was proven complete before a restart, and has not changed since (PAN-7419). */
export function trustProvenList<T extends readonly OpenIssue[]>(issues: T): T {
  provenLists.add(issues);
  return issues;
}

function isOpenIssue(value: unknown): value is OpenIssue {
  const issue = value as Partial<OpenIssue> | null;
  return Number.isInteger(issue?.number) && Array.isArray(issue?.labels) && issue.labels.every((label) => typeof label === 'string');
}

function keptFor(key: string): KeptOpenIssues | null {
  const known = lists.get(key);
  if (known) return known;
  try {
    const data = store?.getStale(CACHE_TRACKER, key)?.data as Partial<KeptOpenIssues> | undefined;
    if (typeof data?.asOf !== 'number' || typeof data.fullAt !== 'number' || !Array.isArray(data.issues) || !data.issues.every(isOpenIssue)) return null;
    return { asOf: data.asOf, fullAt: data.fullAt, issues: data.issues };
  } catch (error) {
    console.warn('[pipeline-membership] could not read the kept open issues:', error instanceof Error ? error.message : String(error));
    return null;
  }
}

function keep(key: string, list: KeptOpenIssues): void {
  lists.set(key, list);
  try {
    store?.set(CACHE_TRACKER, key, list);
  } catch (error) {
    console.warn('[pipeline-membership] could not keep the open issues:', error instanceof Error ? error.message : String(error));
  }
}

/** Without a store (the CLI, the Deacon) this is `listAll`. */
export async function listOpenIssuesKept(owner: string, repo: string, deps: OpenIssueListDeps, now: () => number = Date.now): Promise<OpenIssue[]> {
  if (!store) return deps.listAll(owner, repo);
  const key = `${owner}/${repo}`.toLowerCase();

  /** `issues` with what changed at or after `since`; null when GitHub does not say, or not on one page. */
  const withChanges = async (issues: readonly OpenIssue[], since: number): Promise<OpenIssue[] | null> => {
    const changed = await deps.listChanged(owner, repo, new Date(since - OVERLAP_MS).toISOString()).catch(() => null);
    if (!changed?.complete) return null;
    const open = new Map(issues.map((issue) => [issue.number, issue]));
    for (const { number, state, labels } of changed.issues) {
      if (state === 'open') open.set(number, { number, labels }); else open.delete(number);
    }
    return [...open.values()];
  };
  const proven = async (issues: OpenIssue[]): Promise<boolean> => {
    if (await deps.count(owner, repo).catch(() => null) !== issues.length) return false;
    provenLists.add(issues);
    return true;
  };

  const kept = keptFor(key);
  const startedAt = now();
  if (kept && startedAt - kept.fullAt < FULL_READ_MS && startedAt >= kept.asOf) {
    const issues = await withChanges(kept.issues, kept.asOf);
    if (issues && await proven(issues)) {
      keep(key, { asOf: startedAt, fullAt: kept.fullAt, issues });
      return issues;
    }
  }

  const fullAt = now();
  const pages = await deps.listAll(owner, repo);
  // An issue that closes while the pages are read shifts them, and an open one can fall out. That one is not among the
  // changes, so the count is one too high for the list.
  const issues = await withChanges(pages, fullAt);
  if (!issues) return pages;
  if (await proven(issues)) keep(key, { asOf: fullAt, fullAt, issues });
  return issues;
}
