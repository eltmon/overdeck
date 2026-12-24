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
 * differs. A list counts as complete when no number is in it twice and it has
 * as many as GitHub counts; only such a list is kept.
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
/** The clock of this machine may be behind GitHub's; an issue that is listed twice does no harm. */
const OVERLAP_MS = 5 * 60_000;

let store: OpenIssueListStore | null = null;
const lists = new Map<string, KeptOpenIssues>();
/** GitHub's count for a list this module gave out as complete. */
const provenCounts = new WeakMap<readonly OpenIssue[], number>();

export function setOpenIssueListStore(next: OpenIssueListStore | null): void {
  store = next;
  lists.clear();
}

/** GitHub's own count of a list that is proven complete; undefined for any other list. */
export function provenCountOf(issues: readonly OpenIssue[]): number | undefined {
  return provenCounts.get(issues);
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

  const proven = async (issues: OpenIssue[]): Promise<boolean> => {
    if (new Set(issues.map((issue) => issue.number)).size !== issues.length) return false;
    try {
      const count = await deps.count(owner, repo);
      if (count !== issues.length) return false;
      provenCounts.set(issues, count);
      return true;
    } catch {
      return false;
    }
  };

  const kept = keptFor(key);
  const startedAt = now();
  if (kept && startedAt - kept.fullAt < FULL_READ_MS && startedAt >= kept.asOf) {
    // A question that fails here falls back to the full read, which reports the failure if it lasts.
    const changed = await deps.listChanged(owner, repo, new Date(kept.asOf - OVERLAP_MS).toISOString()).catch(() => null);
    if (changed?.complete) {
      const open = new Map(kept.issues.map((issue) => [issue.number, issue]));
      for (const { number, state, labels } of changed.issues) {
        if (state === 'open') open.set(number, { number, labels }); else open.delete(number);
      }
      const issues = [...open.values()];
      if (await proven(issues)) {
        keep(key, { asOf: startedAt, fullAt: kept.fullAt, issues });
        return issues;
      }
    }
  }

  const fullAt = now();
  const issues = await deps.listAll(owner, repo);
  if (await proven(issues)) keep(key, { asOf: fullAt, fullAt, issues });
  return issues;
}
