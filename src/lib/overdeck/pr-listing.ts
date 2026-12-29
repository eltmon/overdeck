/**
 * The GitHub PR listing (PAN-5042): a cached open read (every field) and a
 * cached closed read (no `statusCheckRollup`/`reviewRequests`/`mergeable`)
 * per repo, combined for the full listing, plus the stale-while-revalidate
 * read board reads use. PAN-5224: both caches' settled TTLs come from the PR
 * freshness policy (`pr-freshness.js`) — 30 s/5 min while webhooks are not
 * healthy, 5 min/15 min while they are — and a webhook can drop a settled or
 * in-flight entry via `invalidateRepoPullRequests`. PAN-5261: the open read
 * lists at most 30 rows unless the repo's last open read returned 30 or
 * more, in which case it reads at 100 directly; a 30-row read is re-run at
 * 100 before it settles, so a settled listing never holds fewer rows than a
 * flat 100-row read would. PAN-6813: every read names its repository with
 * `--repo` (`gitHubRepoForListing`), because `gh` in a fork checkout lists the
 * upstream's PRs. PAN-6285: a fork's PR never settles into a listing, so no
 * reader can take it for an issue's PR by its branch name. PAN-7396: a process
 * that holds the local GitHub state lists from it (`pr-listing-local.ts`) and
 * never with `gh`; the caches and `gh` reads here serve every other process.
 */

import { rememberCallers } from '../call-site.js';
import { createSettledTtlPromiseCache, SharedLoadLimitError } from '../concurrency.js';
import { GitHubQuotaPausedError, GitHubRateLimitedError } from '../github-quota/pause-gate.js';
import { runGh } from '../github-quota/run-gh.js';
import { RALLY_ID } from '../issue-id-pattern.js';
import type { KeptAnswers } from '../kept-answers.js';
import { withNetworkLane } from '../network/network-call.js';
import { ownRepositoryRows } from '../pr-head-repository.js';
import { settleWithin } from '../time-limit.js';
import { gitHubRepoForListing } from './github-listing-repos.js';
import { branchNow, lookAtNoMerged, type NoMerged, type TicketChangedAt } from './no-merged-pull-request.js';
import { prListingTtlMs, shouldListPullRequests } from './pr-cache-policy.js';
import { prListingActiveTtlMs, prListingIdleTtlMs } from './pr-freshness.js';
import { readLocalListing } from './pr-listing-local.js';
import type { GhPrRow } from './pr-row.js';

/** How long a repo's PR listing is served before the forge is read again. */
export const PR_CACHE_TTL_MS = 30_000;

/**
 * How old a settled PR listing may be and still answer a board read while a
 * refresh runs behind it (PAN-3925). The combined read is two sequential `gh
 * pr list` calls — open (every field) then closed (no `statusCheckRollup`,
 * `reviewRequests`, or `mergeable`) — after one combined `--state all` call
 * with `statusCheckRollup` answered an HTTP 504 from GitHub's GraphQL gateway
 * past ~11s on a busy repo (PAN-5042), so a hard TTL expiry made every read
 * after it wait for the forge.
 */
export const PR_LISTING_MAX_STALE_MS = 2 * 60_000;

/**
 * PAN-7164: how long one shared listing read may run before it counts as
 * failed. Two `gh pr list` calls and two `git` checks stop after 50 s at most.
 */
export const PR_LISTING_LIMIT_MS = 60_000;

export type { GhPrRow };

const GH_PR_FIELDS = 'number,url,title,state,mergedAt,mergeable,headRefName,headRefOid,baseRefName,isDraft,reviewDecision,reviewRequests,statusCheckRollup,updatedAt,closedAt,author,isCrossRepository';

/** The closed-PR read drops the three fields only an open PR's status needs. */
const GH_CLOSED_PR_FIELDS = 'number,url,title,state,mergedAt,mergeCommit,headRefName,headRefOid,baseRefName,isDraft,reviewDecision,updatedAt,closedAt,author,isCrossRepository';

interface SettledListing {
  readonly rows: readonly GhPrRow[];
  readonly settledAt: number;
}

/** A settled closed listing, stamped with the shrink generation it was loaded under. */
type ClosedListing = SettledListing & { readonly generation: number };

/**
 * The open-PR read, cached briefly — the batch door's forge read and every
 * caller that only needs open PRs (PAN-5042). PAN-4291: a listing with no
 * open PR is cached for `prListingIdleTtlMs()` instead, since nothing in it
 * can change without a new PR opening. PAN-5224: while webhooks are healthy
 * a settled listing is cached for `prListingActiveTtlMs()` (5 min) instead of
 * the flat 30 s; a failed (null) read always keeps the 30 s retry. PAN-5261:
 * the underlying `gh pr list` read lists 30 rows unless the repo's last read
 * returned 30 or more, in which case it reads at 100 directly (see
 * `loadOpenPullRequests`).
 */
const cachedOpenPullRequests = createSettledTtlPromiseCache<string, SettledListing | null>(
  PR_CACHE_TTL_MS,
  undefined,
  (listing) => prListingTtlMs(listing?.rows ?? null, listing ? prListingActiveTtlMs() : PR_CACHE_TTL_MS),
  { step: 'open PR listing', limitMs: PR_LISTING_LIMIT_MS, onLimit: () => null },
);

/**
 * The closed-PR read, cached for `prListingIdleTtlMs()` once it settles —
 * closed/merged PRs in this window don't change — but for only
 * `PR_CACHE_TTL_MS` on a failed read, so a transient failure retries at the
 * normal cadence instead of for the (possibly health-extended) idle TTL.
 */
const cachedClosedPullRequests = createSettledTtlPromiseCache<string, ClosedListing | null>(
  PR_CACHE_TTL_MS,
  undefined,
  (listing) => (listing ? prListingIdleTtlMs() : PR_CACHE_TTL_MS),
  { step: 'closed PR listing', limitMs: PR_LISTING_LIMIT_MS, onLimit: () => null },
);

/** The last combined listing each repo answered successfully, and when (PAN-3925). */
const lastRepoPullRequests = new Map<string, SettledListing>();

/** The open PR numbers the last successful open read saw, by repo (PAN-5042 FR-6). */
const lastOpenNumbers = new Map<string, ReadonlySet<number>>();

/**
 * Bumped for a repo whenever a PR number drops out of its open listing — the
 * forge told us something closed or merged, which the closed cache (idle TTL
 * up to 5 minutes) may not reflect yet.
 */
const closedGeneration = new Map<string, number>();

const MAX_FAILURE_REASON_LENGTH = 200;

function firstNonEmptyLine(text: string): string | undefined {
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return undefined;
}

/** A failed PR listing's reason, in one line, for the `[pr-cache]` log (PAN-5042 FR-3). */
export function describePrListingFailure(error: unknown): string {
  let reason: string;
  if (error instanceof GitHubQuotaPausedError) {
    reason = `quota pause: ${error.message}`;
  } else if (error instanceof GitHubRateLimitedError) {
    reason = `rate limited: ${error.message}`;
  } else {
    const err = error as { code?: unknown; killed?: unknown; stderr?: unknown; message?: unknown } | null;
    if (err?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      // Checked before `killed`: Node sets `killed` on this error too.
      reason = 'output exceeded maxBuffer';
    } else if (err?.killed === true) {
      reason = 'timed out after 20s';
    } else if (typeof err?.stderr === 'string' && firstNonEmptyLine(err.stderr)) {
      reason = firstNonEmptyLine(err.stderr)!;
    } else {
      const message = typeof err?.message === 'string' ? err.message : String(error);
      reason = firstNonEmptyLine(message) ?? message;
    }
  }
  return reason.slice(0, MAX_FAILURE_REASON_LENGTH);
}

type PrListingKind = 'open' | 'closed';

/** The last failure reason logged for a repo's open/closed read, so a repeat never re-logs. */
const lastFailureLogged = new Map<string, string>();

function failureKey(projectPath: string, listing: PrListingKind): string {
  return `${projectPath}\0${listing}`;
}

function logPrListingFailure(projectPath: string, listing: PrListingKind, error: unknown): void {
  const reason = describePrListingFailure(error);
  const key = failureKey(projectPath, listing);
  if (lastFailureLogged.get(key) === reason) return;
  lastFailureLogged.set(key, reason);
  console.warn(`[pr-cache] ${projectPath}: ${listing} PR listing failed: ${reason}`);
}

function logPrListingRecovery(projectPath: string, listing: PrListingKind): void {
  const key = failureKey(projectPath, listing);
  if (!lastFailureLogged.has(key)) return;
  lastFailureLogged.delete(key);
  console.log(`[pr-cache] ${projectPath}: ${listing} PR listing recovered`);
}

/**
 * PAN-5261: `gh pr list --limit 30` dry-runs at 1 GraphQL point, `--limit 100`
 * at 3. A repo whose last open read returned 30+ rows reads at 100 directly.
 */
const OPEN_READ_SMALL_LIMIT = 30;
const OPEN_READ_FULL_LIMIT = 100;
const fullOpenReadRepos = new Set<string>();

/** One `gh pr list` read of the checkout's own repository (PAN-6813). */
async function listRows(projectPath: string, args: readonly string[]): Promise<GhPrRow[]> {
  const repo = await gitHubRepoForListing(projectPath);
  const { stdout } = await runGh(
    ['pr', 'list', ...(repo ? ['--repo', repo] : []), ...args],
    { caller: 'pr-cache', cwd: projectPath, timeout: 20_000 },
  );
  return JSON.parse(stdout || '[]') as GhPrRow[];
}

function listOpenRows(projectPath: string, limit: number): Promise<GhPrRow[]> {
  return listRows(projectPath, ['--state', 'open', '--limit', String(limit), '--json', GH_PR_FIELDS]);
}

async function loadOpenPullRequests(projectPath: string): Promise<SettledListing | null> {
  try {
    // PAN-4291: no tracker means gh could never answer; a `git remote`
    // failure reads as failed too (never cached as a false "no remote"),
    // landing in the catch below like a pause or refusal — "failed" (null,
    // logged) — never "no PRs".
    if (!(await shouldListPullRequests(projectPath))) {
      logPrListingRecovery(projectPath, 'open');
      return { rows: [], settledAt: Date.now() };
    }
    // PAN-4264: metered as caller pr-cache; a pause or refusal lands in the
    // catch below, is logged once per distinct reason, and reads as "failed"
    // (null), never as "no PRs".
    let rows = await listOpenRows(projectPath, fullOpenReadRepos.has(projectPath) ? OPEN_READ_FULL_LIMIT : OPEN_READ_SMALL_LIMIT);
    if (!fullOpenReadRepos.has(projectPath) && rows.length >= OPEN_READ_SMALL_LIMIT) {
      // Possibly truncated: never settle a short listing.
      fullOpenReadRepos.add(projectPath);
      rows = await listOpenRows(projectPath, OPEN_READ_FULL_LIMIT);
    } else if (fullOpenReadRepos.has(projectPath) && rows.length < OPEN_READ_SMALL_LIMIT) {
      fullOpenReadRepos.delete(projectPath);
    }
    const own = ownRepositoryRows(rows);
    const numbers = new Set(own.map((row) => row.number).filter((n): n is number => typeof n === 'number'));
    const previous = lastOpenNumbers.get(projectPath);
    if (previous && [...previous].some((n) => !numbers.has(n))) {
      // A PR left the open set: the cached closed listing may be missing it
      // (or still showing it under a stale state), so force one more closed
      // read even though the idle TTL has not expired.
      closedGeneration.set(projectPath, (closedGeneration.get(projectPath) ?? 0) + 1);
      cachedClosedPullRequests.invalidate(projectPath);
    }
    lastOpenNumbers.set(projectPath, numbers);
    logPrListingRecovery(projectPath, 'open');
    return { rows: own, settledAt: Date.now() };
  } catch (error) {
    logPrListingFailure(projectPath, 'open', error);
    return null;
  }
}

async function listClosedRows(projectPath: string): Promise<GhPrRow[]> {
  return ownRepositoryRows(await listRows(projectPath, ['--state', 'closed', '--limit', '100', '--json', GH_CLOSED_PR_FIELDS]));
}

async function loadClosedPullRequests(projectPath: string): Promise<ClosedListing | null> {
  // Read before the exec: a concurrent open read may bump this while this
  // call is in flight, which is exactly the staleness `readRepoPullRequests`
  // checks for below.
  const generation = closedGeneration.get(projectPath) ?? 0;
  try {
    if (!(await shouldListPullRequests(projectPath))) {
      logPrListingRecovery(projectPath, 'closed');
      return { rows: [], settledAt: Date.now(), generation };
    }
    const rows = await listClosedRows(projectPath);
    logPrListingRecovery(projectPath, 'closed');
    return { rows, settledAt: Date.now(), generation };
  } catch (error) {
    logPrListingFailure(projectPath, 'closed', error);
    return null;
  }
}

/**
 * PAN-5310: the merged PR for one branch, for an issue older than the closed
 * listing reaches (~100 PRs). A merge is final, so its row is kept for the
 * process lifetime, and in the dashboard over a restart (PAN-7464). That there
 * is none is kept the same way, until something can have changed it
 * (`no-merged-pull-request.ts`, PAN-7749). A failed read is not kept and reads
 * as null. For showing states only.
 */
const mergedPrByBranch = new Map<string, { row: GhPrRow } | NoMerged>();
const mergedReads = new Map<string, Promise<GhPrRow | null>>();
let keptMerged: Pick<KeptAnswers<unknown>, 'get' | 'set'> | null = null;
let ticketChangedAt: TicketChangedAt = () => null;

/** Only the dashboard calls this: one process writes the file. */
export function keepMergedPullRequestsOfBranches(next: typeof keptMerged, changedAt: TicketChangedAt = () => null): void {
  keptMerged = next;
  ticketChangedAt = changedAt;
}

async function findMergedPullRequest(projectPath: string, branch: string, key: string): Promise<GhPrRow | null> {
  const inProcess = mergedPrByBranch.get(key);
  // A "none" that an earlier version kept names no repository, so it does not stand (PAN-7646).
  const known = inProcess ?? keptMerged?.get(`merged:${key}`, 'merged')?.value as { row: GhPrRow } | NoMerged | undefined;
  const remember = (answer: { row: GhPrRow } | NoMerged): GhPrRow | null => {
    mergedPrByBranch.set(key, answer);
    if (answer !== known) keptMerged?.set(`merged:${key}`, 'merged', answer);
    return answer.row;
  };
  if (inProcess?.row) return inProcess.row;
  if (!(await shouldListPullRequests(projectPath))) return null;
  if (known?.row) return remember(known);
  const standing = known && await lookAtNoMerged(known, !inProcess, projectPath, branch, ticketChangedAt);
  if (standing) return remember(standing);
  const then = await branchNow(projectPath, branch, ticketChangedAt);
  const rows = await listRows(projectPath, ['--state', 'merged', '--head', branch, '--limit', '30', '--json', GH_CLOSED_PR_FIELDS]);
  const row = ownRepositoryRows(rows)[0];
  return remember(row ? { row } : { row: null, ...then });
}

export function readMergedPullRequestForBranch(projectPath: string, branch: string): Promise<GhPrRow | null> {
  const key = `${projectPath}\0${branch}`;
  let pending = mergedReads.get(key);
  if (!pending) {
    const limitError = () => new SharedLoadLimitError('merged PR read', key.replace('\0', ' '), PR_LISTING_LIMIT_MS);
    pending = settleWithin(rememberCallers(() => findMergedPullRequest(projectPath, branch, key)), PR_LISTING_LIMIT_MS, limitError)
      .catch((error: unknown) => {
        logPrListingFailure(projectPath, 'closed', error);
        return null;
      })
      .finally(() => mergedReads.delete(key));
    mergedReads.set(key, pending);
  }
  return pending;
}

/** Test-only: drop every cached `readMergedPullRequestForBranch` answer. */
export function resetMergedPullRequestCacheForTests(): void {
  mergedPrByBranch.clear();
  mergedReads.clear();
}

/**
 * Merge the open and closed listings into one, by PR number. A number in
 * both listings keeps the row from the one that settled later — open wins
 * only when it settled strictly after closed, otherwise closed wins (the
 * common case: closed is awaited after open, so it is the fresher read).
 */
function combineListings(open: SettledListing, closed: SettledListing): readonly GhPrRow[] {
  const openWins = open.settledAt > closed.settledAt;
  const byNumber = new Map<number, GhPrRow>();
  for (const row of closed.rows) {
    if (typeof row.number === 'number') byNumber.set(row.number, row);
  }
  for (const row of open.rows) {
    if (typeof row.number !== 'number') continue;
    if (openWins || !byNumber.has(row.number)) byNumber.set(row.number, row);
  }
  return [...byNumber.values()].sort((a, b) => (b.number ?? 0) - (a.number ?? 0));
}

/**
 * The repo's open PRs, or null when the read failed. Never reads the closed listing. Its readers take it for complete,
 * and the merge train ends a batch when a member is missing, so it is null too while only the own ones are known (PAN-7902).
 */
export async function readOpenRepoPullRequests(projectPath: string): Promise<readonly GhPrRow[] | null> {
  const local = await readLocalListing(projectPath);
  if (local !== undefined) return local && !local.ownBranches ? local.open : null;
  const open = await cachedOpenPullRequests(projectPath, () => loadOpenPullRequests(projectPath));
  return open?.rows ?? null;
}

/**
 * The repo's open PRs, asked from GitHub now, whatever this process knows: for
 * a decision (PAN-7396). Null when GitHub gave no answer.
 */
export async function readOpenRepoPullRequestsNow(projectPath: string): Promise<readonly GhPrRow[] | null> {
  invalidateOpenRepoPullRequests(projectPath);
  return withNetworkLane('foreground', async () => (
    await cachedOpenPullRequests(projectPath, () => loadOpenPullRequests(projectPath))
  )?.rows ?? null);
}

/** The repo's PR listing; empty when the read failed. */
export async function listRepoPullRequests(projectPath: string): Promise<readonly GhPrRow[]> {
  return (await readRepoPullRequests(projectPath)) ?? [];
}

/**
 * Drop the cached PR listings for one repo so the next read goes to the
 * forge (PAN-4457), even while a read is already in flight (PAN-5224: a
 * webhook that lands mid-read must not be served that read's now-stale
 * answer). Also bumps `closedGeneration` so a closed read already in flight
 * is re-read, the same staleness guard `readRepoPullRequests` already applies
 * to a closed read racing the open side's shrink.
 */
export function invalidateRepoPullRequests(projectPath: string): void {
  cachedOpenPullRequests.invalidate(projectPath, { includeInFlight: true });
  cachedClosedPullRequests.invalidate(projectPath, { includeInFlight: true });
  closedGeneration.set(projectPath, (closedGeneration.get(projectPath) ?? 0) + 1);
}

/**
 * PAN-5261: drop only the open listing (settled or in flight). A review,
 * check or status webhook can change only an open PR's fields; a PR that
 * closed shows up as a shrink on the next open read, which already forces
 * the closed re-read.
 */
export function invalidateOpenRepoPullRequests(projectPath: string): void {
  cachedOpenPullRequests.invalidate(projectPath, { includeInFlight: true });
}

const partialListings = new WeakSet<readonly GhPrRow[]>();

/** PAN-7902: listings with only the own open pull requests, and the branches that were asked for, in lower case. */
const ownListings = new WeakMap<readonly GhPrRow[], ReadonlySet<string>>();

/** An open pull request on this branch may be missing, because more than 1000 are open and nobody asked for the branch (PAN-7902). */
export const mayMissOpen = (rows: readonly GhPrRow[], branch: string): boolean => ownListings.get(rows)?.has(branch.toLowerCase()) === false;

/** "Not in it" is not "has none": older finished pull requests are still missing from this listing (PAN-7425), or `mayMissOpen`. */
export const isPartialListing = (rows: readonly GhPrRow[], branch: string): boolean => partialListings.has(rows) || mayMissOpen(rows, branch);

/** Open and finished rows from the local GitHub state; undefined when this process holds none, null when either is unknown. */
async function readLocalRows(projectPath: string, display: boolean): Promise<readonly GhPrRow[] | null | undefined> {
  const local = await readLocalListing(projectPath, { display, readHistory: () => listClosedRows(projectPath) });
  if (!local) return local;
  if (!local.finished) return null;
  const rows = [...local.open, ...local.finished].sort((a, b) => (b.number ?? 0) - (a.number ?? 0));
  if (local.partial) partialListings.add(rows);
  if (local.ownBranches) ownListings.set(rows, new Set(local.ownBranches.map((branch) => branch.toLowerCase())));
  return rows;
}

/**
 * The repo's full PR listing (open and closed combined), or null when either
 * read failed (rate limit, auth, network), so a caller that backs off can
 * tell "failed" from "no PRs". The closed read runs only after the open read
 * settles — never in parallel — since a closed PR that reopened must lose to
 * the open listing's fresher answer.
 */
export async function readRepoPullRequests(projectPath: string): Promise<readonly GhPrRow[] | null> {
  const local = await readLocalRows(projectPath, false);
  if (local !== undefined) {
    // The peeks take the kept one for complete.
    if (local && ownListings.has(local)) lastRepoPullRequests.delete(projectPath);
    else if (local) lastRepoPullRequests.set(projectPath, { rows: local, settledAt: Date.now() });
    return local;
  }
  return readRepoPullRequestsFromForge(projectPath);
}

/**
 * `readRepoPullRequests` asked from GitHub now, whatever this process knows:
 * for a decision (PAN-7396). Null when GitHub gave no answer.
 */
export async function readRepoPullRequestsNow(projectPath: string): Promise<readonly GhPrRow[] | null> {
  invalidateOpenRepoPullRequests(projectPath);
  return withNetworkLane('foreground', () => readRepoPullRequestsFromForge(projectPath));
}

async function readRepoPullRequestsFromForge(projectPath: string): Promise<readonly GhPrRow[] | null> {
  const open = await cachedOpenPullRequests(projectPath, () => loadOpenPullRequests(projectPath));
  if (!open) return null;
  const seen = closedGeneration.get(projectPath) ?? 0;
  let closed = await cachedClosedPullRequests(projectPath, () => loadClosedPullRequests(projectPath));
  // The closed read this call got back was loaded under an older shrink
  // generation than the open read just confirmed (it was already in flight,
  // or cached, when the open side's shrink bumped it) — reread once, never in
  // a loop, since a second bump mid-reread is the next call's problem.
  if (closed && closed.generation < seen) {
    cachedClosedPullRequests.invalidate(projectPath);
    closed = await cachedClosedPullRequests(projectPath, () => loadClosedPullRequests(projectPath));
  }
  if (!closed) return null;
  const rows = combineListings(open, closed);
  lastRepoPullRequests.set(projectPath, { rows, settledAt: open.settledAt });
  return rows;
}

/** PAN-7353: the rows of the last settled listing, or null when none has settled. No I/O. */
export function peekRepoPullRequests(projectPath: string): readonly GhPrRow[] | null {
  return lastRepoPullRequests.get(projectPath)?.rows ?? null;
}

const EVERY_OPEN_LIMIT = 1000;

/** PAN-7353: every open pull request of the repository, read now. Throws when the read fails or is not complete. */
export async function readEveryOpenPullRequest(projectPath: string): Promise<readonly GhPrRow[]> {
  const rows = await listRows(projectPath, [
    '--state', 'open', '--limit', String(EVERY_OPEN_LIMIT),
    '--json', 'number,title,state,mergedAt,headRefName,baseRefName,isCrossRepository',
  ]);
  if (rows.length >= EVERY_OPEN_LIMIT) throw new Error(`more than ${EVERY_OPEN_LIMIT - 1} pull requests are open`);
  return ownRepositoryRows(rows);
}

/**
 * PAN-6395 D-2, D-19: from the last settled listing, the issue ids whose `feature/<id>`
 * branch has an open PR (`open`), and those with a merged PR and no open PR (`merged`).
 * No I/O; null when no listing has settled for this path.
 */
export function peekPullRequestIssueIds(projectPath: string): { merged: ReadonlySet<string>; open: ReadonlySet<string> } | null {
  const last = lastRepoPullRequests.get(projectPath);
  if (!last) return null;
  const merged = new Set<string>();
  const open = new Set<string>();
  for (const row of last.rows) {
    // Same pattern as issueIdFromBranch in derived-issue-state.ts, which imports this module.
    const m = new RegExp(`^feature/(${RALLY_ID}|[a-z]+-\\d+)$`, 'i').exec(row.headRefName ?? '');
    if (!m?.[1]) continue;
    const id = m[1].toUpperCase();
    if (row.mergedAt) merged.add(id);
    else if ((row.state ?? '').toUpperCase() === 'OPEN') open.add(id);
  }
  for (const id of open) merged.delete(id);
  return { merged, open };
}

/**
 * The repo's PR listing for board reads: stale-while-revalidate over
 * `listRepoPullRequests` (PAN-3925). Inside the TTL this is the cached
 * listing. Past it, the last good listing answers at once while one refresh
 * runs behind it, until that listing is older than `maxStaleMs`; then the read
 * waits for the forge. A failed refresh keeps serving the last good listing
 * inside that bound instead of an empty one. Gates that act on readiness keep
 * `listRepoPullRequests`.
 */
export async function listRepoPullRequestsStaleOk(
  projectPath: string,
  maxStaleMs: number = PR_LISTING_MAX_STALE_MS,
): Promise<readonly GhPrRow[]> {
  return (await readRepoPullRequestsStaleOk(projectPath, maxStaleMs)) ?? [];
}

/**
 * `listRepoPullRequestsStaleOk` that keeps a failed read apart from "no PRs"
 * (PAN-5791): null when the forge read failed and no last good listing is
 * young enough to answer. A polyrepo issue's member reads need the
 * difference, since an unread member may hold the issue's open PR.
 */
export async function readRepoPullRequestsStaleOk(
  projectPath: string,
  maxStaleMs: number = PR_LISTING_MAX_STALE_MS,
): Promise<readonly GhPrRow[] | null> {
  const local = await readLocalRows(projectPath, true);
  if (local !== undefined) return local;
  const fresh = readRepoPullRequests(projectPath);
  const last = lastRepoPullRequests.get(projectPath);
  if (!last || Date.now() - last.settledAt > maxStaleMs) return fresh;
  return last.rows;
}
