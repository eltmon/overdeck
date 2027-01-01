/**
 * PAN-7396: the PR listing of a checkout, answered from the local GitHub state
 * in the row shape `gh pr list` has. `pr-listing.ts` asks here first; its own
 * `gh` reads serve only a process that holds no GitHub state.
 *
 * Unknown stays unknown: without an answer the reader is asked to refresh and
 * the listing is null, never empty, and GitHub is not read another way.
 */
import { gitHubLocalState, gitHubLocalStateForDisplay, type LocalPullRequest } from '../github-state/local-state.js';
import type { KeptAnswers } from '../kept-answers.js';
import { gitHubRepoForListing } from './github-listing-repos.js';
import { shouldListPullRequests } from './pr-cache-policy.js';
import type { GhPrRow } from './pr-row.js';

/** As many finished pull requests as the `gh` listing of closed ones holds. */
export const MAX_FINISHED_ROWS = 100;
/** The first pulse asks for this many finished pull requests; with fewer there are no older ones. */
const FIRST_FINISHED_PAGE = 30;
const HISTORY_RETRY_MS = 15 * 60_000;

/** One stored pull request as a `gh pr list` row. `url` keeps the spelling of `repository`. */
export function rowFromLocal(repository: string, pr: LocalPullRequest): GhPrRow {
  const open = pr.state === 'open';
  return {
    number: pr.key.number,
    url: `https://github.com/${repository}/pull/${pr.key.number}`,
    title: pr.title,
    state: pr.state.toUpperCase(),
    // Every reader takes a merge from this field.
    mergedAt: pr.state === 'merged' ? pr.mergedAt ?? pr.closedAt ?? pr.updatedAt ?? new Date(pr.changedAt).toISOString() : null,
    closedAt: pr.closedAt,
    updatedAt: pr.updatedAt,
    ...(pr.headBranch === null ? {} : { headRefName: pr.headBranch }),
    headRefOid: pr.headSha,
    ...(pr.baseBranch === null ? {} : { baseRefName: pr.baseBranch }),
    isDraft: pr.isDraft,
    reviewDecision: pr.reviewDecision ?? null,
    author: pr.author === null ? null : { login: pr.author },
    isCrossRepository: pr.fromFork,
    ...(pr.referenceLines === undefined ? {} : { referenceLines: pr.referenceLines }),
    // The closed listing has never held the fields only an open pull request's status needs.
    ...(open ? {
      mergeable: pr.mergeable === null ? 'UNKNOWN' : pr.mergeable ? 'MERGEABLE' : 'CONFLICTING',
      reviewRequests: pr.reviewRequested ? [{}] : [],
      // Absent when nobody read the checks: an empty list would say that none ran.
      ...(pr.checksRead ? { statusCheckRollup: pr.checkRows.map((row) => ({ ...row, ...upperCased(row) })) } : {}),
    } : { mergeCommit: pr.mergeCommitSha === null ? null : { oid: pr.mergeCommitSha } }),
  };
}

function upperCased(row: LocalPullRequest['checkRows'][number]): Partial<LocalPullRequest['checkRows'][number]> {
  return {
    ...(row.status === undefined ? {} : { status: row.status.toUpperCase() }),
    ...(row.conclusion ? { conclusion: row.conclusion.toUpperCase() } : {}),
    ...(row.state === undefined ? {} : { state: row.state.toUpperCase() }),
  };
}

export interface LocalListing {
  open: readonly GhPrRow[];
  /** Null when only the open pull requests are known. */
  finished: readonly GhPrRow[] | null;
  /** PAN-7425: older finished pull requests exist and are not read yet, so one that is absent is not known, not missing. */
  partial?: true;
  /** PAN-7902: more than 1000 are open, and `open` has only the own ones. The branches that were asked for: on any other one, no pull request here says nothing. */
  ownBranches?: readonly string[];
}

export interface LocalListingOptions {
  /** Also what was saved before the last start. Only for a page. */
  display?: boolean;
  /** Reads older finished pull requests once, for a repository that has more than the pulse asks for. */
  readHistory?: () => Promise<readonly GhPrRow[]>;
}

interface FinishedMemory {
  rows: Map<number, GhPrRow>;
  history: 'none' | 'running' | 'read';
  retryAt: number;
}

/**
 * Finished pull requests seen by this process, by repository. The store drops
 * one after a week, and an issue merged before that is still merged.
 */
const finishedSeen = new Map<string, FinishedMemory>();

/** PAN-7420: what is kept of them over a restart. `completeTo`: every one that finished before is among `rows` (ms), as far as `MAX_FINISHED_ROWS` goes. */
interface SavedFinished { rows: GhPrRow[]; completeTo: number }
let kept: Pick<KeptAnswers<unknown>, 'get' | 'set'> | null = null;

/** Only the dashboard calls this: one process writes the file. */
export function keepFinishedPullRequests(next: typeof kept): void {
  kept = next;
}

const closedMs = (row: GhPrRow): number => Date.parse(row.closedAt ?? row.updatedAt ?? '') || 0;

function rememberFinished(repository: string, rows: readonly GhPrRow[], replace: boolean): FinishedMemory {
  let memory = finishedSeen.get(repository);
  if (!memory) finishedSeen.set(repository, memory = { rows: new Map(), history: 'none', retryAt: 0 });
  for (const row of rows) {
    if (typeof row.number === 'number' && (replace || !memory.rows.has(row.number))) memory.rows.set(row.number, row);
  }
  if (memory.rows.size > MAX_FINISHED_ROWS) {
    memory.rows = new Map([...memory.rows].sort(([, a], [, b]) => closedMs(b) - closedMs(a)).slice(0, MAX_FINISHED_ROWS));
  }
  return memory;
}

/** `listed`: all that the state holds, with those of forks: the pulse counts them too. */
const isPartial = (listed: number, memory: FinishedMemory | undefined): boolean => listed >= FIRST_FINISHED_PAGE && memory?.history !== 'read';

/**
 * The older ones from before the start. The first pulse brings the 30 that changed last, so nothing
 * is missing in between when the oldest of these had changed before the kept ones were complete.
 */
function restoreHistory(repository: string, memory: FinishedMemory, listed: readonly LocalPullRequest[]): void {
  if (memory.history !== 'none' || listed.length < FIRST_FINISHED_PAGE) return;
  const saved = kept?.get(`finished:${repository}`, 'finished')?.value as SavedFinished | undefined;
  if (!saved) return;
  const changed = listed.map((pr) => Date.parse(pr.updatedAt ?? '') || Number.POSITIVE_INFINITY).sort((a, b) => b - a);
  if (changed[FIRST_FINISHED_PAGE - 1]! > saved.completeTo) return;
  rememberFinished(repository, saved.rows, false);
  memory.history = 'read';
}

function saveHistory(repository: string, memory: FinishedMemory, completeTo: number): void {
  if (!kept || memory.history !== 'read') return;
  const rows = [...memory.rows.values()];
  const last = kept.get(`finished:${repository}`, 'finished')?.value as SavedFinished | undefined;
  if (last && JSON.stringify(last.rows) === JSON.stringify(rows)) return;
  kept.set(`finished:${repository}`, 'finished', { rows, completeTo } satisfies SavedFinished);
}

const olderListeners = new Set<() => void>();

/** Called when the older finished pull requests of a repository have arrived. Returns the unsubscribe function. */
export function onOlderPullRequests(listener: () => void): () => void {
  olderListeners.add(listener);
  return () => { olderListeners.delete(listener); };
}

function readHistoryOnce(repository: string, memory: FinishedMemory, listed: number, read: () => Promise<readonly GhPrRow[]>): void {
  if (memory.history !== 'none' || listed < FIRST_FINISHED_PAGE || Date.now() < memory.retryAt) return;
  memory.history = 'running';
  void read().then((rows) => {
    rememberFinished(repository, rows, false);
    memory.history = 'read';
    for (const listener of olderListeners) listener();
  }, () => {
    memory.history = 'none';
    memory.retryAt = Date.now() + HISTORY_RETRY_MS;
  });
}

/**
 * Undefined when this process holds no GitHub state, so the caller lists with
 * `gh`. Null when the state does not know this repository's pull requests.
 */
export async function readLocalListing(projectPath: string, options: LocalListingOptions = {}): Promise<LocalListing | null | undefined> {
  if (!gitHubLocalState()) return undefined;
  let repository: string | null;
  try {
    if (!(await shouldListPullRequests(projectPath))) return { open: [], finished: [] };
    repository = await gitHubRepoForListing(projectPath);
  } catch {
    return null; // Git failed, which says nothing about the pull requests.
  }
  const state = options.display ? gitHubLocalStateForDisplay() : gitHubLocalState();
  if (!state) return undefined;
  if (!repository) return null;
  const complete = state.openPullRequests(repository);
  const own = complete ? null : state.ownPullRequests?.(repository) ?? null;
  const open = complete ?? own;
  const finished = state.finishedPullRequests(repository);
  if (!open || !finished || open.restored) void state.refresh({ repository });
  if (!open) return null;

  // A fork's pull request says nothing about an issue by its branch name (PAN-6285).
  const rows = (prs: readonly LocalPullRequest[]) => prs.filter((pr) => !pr.fromFork).map((pr) => rowFromLocal(repository, pr));
  const openRows = rows(open.value).sort((a, b) => (b.number ?? 0) - (a.number ?? 0));
  const ownPart = own ? { ownBranches: own.branches } : {};
  if (!finished) return { open: openRows, finished: null, ...ownPart };
  if (finished.restored) {
    const saved = rows(finished.value);
    return { open: openRows, finished: saved, ...ownPart, ...(isPartial(finished.value.length, finishedSeen.get(repository.toLowerCase())) ? { partial: true as const } : {}) };
  }
  const id = repository.toLowerCase();
  const memory = rememberFinished(id, rows(finished.value), true);
  restoreHistory(id, memory, finished.value);
  const isOpen = new Set(openRows.map((row) => row.number));
  // Reopened: the closed row of it is history.
  for (const number of isOpen) memory.rows.delete(number!);
  if (options.readHistory) readHistoryOnce(id, memory, finished.value.length, options.readHistory);
  saveHistory(id, memory, finished.confirmedAt);
  return { open: openRows, finished: [...memory.rows.values()], ...ownPart, ...(isPartial(finished.value.length, memory) ? { partial: true as const } : {}) };
}

/** How long ago the merge that is reported now can be. */
const JUST_MERGED_MS = 10 * 60_000;

/** Why the listing may be old. Without any of these somebody changed a pull request here, and the pulse goes out at once. */
export interface ListingChange {
  /** The branch that merged: once a webhook said that it is merged, the pulse that GitHub's new `mergeable` needs is enough (PAN-7561). */
  mergedBranch?: string | undefined;
  /** An event of GitHub about a pull request. No pulse is needed for what it brought, once the local state has it (PAN-7615). */
  event?: { repository: string; number: number; updatedAt: string } | undefined;
  /** GitHub sends an event for it, and the follow-up of that one asks (PAN-7615). */
  soon?: boolean | undefined;
}

/** Ask the reader for this checkout's repository, after a pull request changed. */
export async function refreshLocalListing(projectPath: string, { mergedBranch, event, soon }: ListingChange = {}): Promise<void> {
  const state = gitHubLocalState();
  if (!state) return;
  const known = event && state.pullRequest(event.repository, event.number);
  if (event && known && Date.parse(known.value.updatedAt ?? '') >= Date.parse(event.updatedAt)) return;
  const repository = await gitHubRepoForListing(projectPath).catch(() => null);
  if (!repository) return;
  const merged = mergedBranch ? state.pullRequestByHead(repository, mergedBranch)?.value : undefined;
  // An older pull request of the same branch does not count.
  if (merged?.state === 'merged' && Date.now() - Date.parse(merged.mergedAt ?? '') < JUST_MERGED_MS) return;
  await state.refresh({ repository, changed: true, ...(soon ? { soon } : {}) });
}

export function resetLocalListingForTests(): void {
  finishedSeen.clear();
}
