/**
 * Pull-request sync sweep (PAN-3822).
 *
 * Links pull requests to conversations by branch and keeps each link's status
 * snapshot fresh, with no dashboard client open:
 *
 *   1. Load every non-archived conversation and group it by registered project.
 *      A folder's project is kept until projects.yaml changes, and a folder that
 *      is gone is not read for a branch (`pr-sync-folders.ts`, PAN-7548).
 *   2. Read each project's PR list ONCE per sweep (`readRepoPullRequests`,
 *      PAN-5042: the open listing with every field plus the closed listing
 *      without `statusCheckRollup`, each cached separately), and only when
 *      the project has a conversation with a branch to detect or a link due
 *      for refresh. A polyrepo project's list is the lists of its GitHub
 *      member repos (`readProjectGitHubRows`, PAN-5791), never its wrapper
 *      root, and one failed member fails the project's listing. A failed
 *      listing (a rate limit included) counts toward the same 3-strike backoff
 *      as the fallback reads and leaves that project's links for a later sweep.
 *      During a GitHub quota pause of the user GraphQL bucket (PAN-4264) the
 *      sweep is skipped and no failure is counted.
 *   3. Branch detection: a PR whose head branch equals the conversation's branch
 *      (`resolveConversationBranch`: a linked worktree's, an agent's, or a live
 *      operator conversation's branch in the primary checkout; never the
 *      default branch) becomes a `branch` link. A dismissed row blocks
 *      re-insertion. A link whose PR drops out of the listing is never
 *      deleted (the listing is capped at 100).
 *   4. Snapshot refresh of every due linked PR: never synced or open → every
 *      sweep; closed → the 15-minute slow lane; merged → never (final).
 *      Dismissed links are not refreshed. A write (and a
 *      `conversation.pull_requests_changed` event) happens only when the
 *      snapshot changed.
 *   5. Fallback: a due linked GitHub PR no listing covered (beyond the 100-row
 *      cap, another repository, or a conversation outside every GitHub
 *      project) gets one `gh pr view`. Three failed reads in a row skip that
 *      repository for 15 minutes.
 *   6. Auto-settle (PAN-4653): a conversation whose linked PR went from open to
 *      merged/closed this sweep, and whose live links are all merged/closed, is
 *      settled with reason `merge` when its override (else
 *      `conversations.auto_settle_on_merge`, default on) allows it. Never
 *      archives; agent conversations are skipped.
 *   7. Watches (PAN-4943): only of PRs that the local GitHub state does not
 *      hold (reader off, another host, finished long ago). The others are looked
 *      at when they change (`pull-request-watch-looks.ts`, PAN-7624). A watched
 *      PR's snapshot comes from this pass's
 *      listing or fallback rows, else one `gh pr view` under the same backoff;
 *      the notifier compares it with the watch's own baseline. `green` is
 *      confirmed with the head's workflow runs first (PAN-6339), for at most
 *      `WATCH_CONFIRM_BUDGET_MS` per sweep (PAN-6867).
 *   8. Epic items (PAN-7138): every pull request that a row of `epic_items`
 *      follows gets its new state, from a row this sweep already read, else one
 *      `gh pr view` under the same backoff, or the GitLab listing of its
 *      registered project. Open → every sweep; closed → the slow lane; merged →
 *      never. A failed read keeps the last state, marked stale. A PR that only
 *      finished epics name is left alone.
 *
 * Boot +30 s, then every 60 s. Timers are unref()'d; a sweep never overlaps the
 * previous one. GitHub only, except step 8; GitLab projects and MR links are skipped.
 * Started only by a primary dashboard (a peer dashboard never writes).
 */

import { paneAgentKey, type PullRequestKey, type PullRequestLink, type PullRequestSnapshot } from '@overdeck/contracts';

import { withConcurrencyLimit } from '../../../lib/concurrency.js';
import { getBackendPanes, isBackendInventoryDegraded } from './backend-inventory.js';
import { branchWithoutFolder, resolveConversationBranch } from '../../../lib/overdeck/conversation-branch.js';
import { isAgentConversationName } from '../../../lib/overdeck/conversations.js';
import { isConversationsAutoSettleOnMerge } from '../../../lib/overdeck/control-settings.js';
import { invalidateConversationListEnrichmentCache } from '../../../lib/overdeck/conversation-list.js';
import { autoSettlesOnMerge, listConversationTriage, settleConversation } from '../../../lib/overdeck/conversation-triage-store.js';
import {
  emitConversationPullRequestsChanged,
  listConversationPullRequests,
  listConversationsForPullRequestSync,
  listPullRequestLinksForConversations,
  setPullRequestLinkSnapshot,
  upsertBranchPullRequestLink,
  type PullRequestSyncConversation,
} from '../../../lib/overdeck/conversation-pull-requests.js';
import {
  checksFromGhRow,
  readRepoPullRequests,
  toReviewState,
  type GhPrRow,
} from '../../../lib/overdeck/derived-issue-state.js';
import { readProjectGitHubRows } from '../../../lib/overdeck/project-pr-listing.js';
import { listFollowedPullRequests, markFollowedStale, storeFollowedRead } from '../../../lib/overdeck/epic-items.js';
import { parsePullRequestRefText } from '../../../lib/epics/pull-request-ref.js';
import { getRepoTargetBranch } from '../../../lib/project-repos.js';
import type { ProjectConfig } from '../../../lib/projects.js';
import { activeGitHubPause } from '../../../lib/github-quota/pause-gate.js';
import { isNoAnswer } from '../../../lib/github-quota/no-answer.js';
import { runGh } from '../../../lib/github-quota/run-gh.js';
import { gitHubLocalState } from '../../../lib/github-state/local-state.js';
import { finishedEpicKeys } from './epic-finished.js';
import { readRegisteredMergeRequest } from './registered-repositories.js';
import { confirmChecks, type ConfirmChecks } from './pr-checks-confirm.js';
import { readSweepFolders, resetSweepFolders, type SweepFolders } from './pr-sync-folders.js';
import { isHeldLocally, readFollowedPullRequest, resetUnlistedPullRequests, staysClosed, type PullRequestRead } from './pr-sync-local.js';
import { asAsked } from '../../../lib/network/network-call.js';
import { listWatchedPullRequestKeys, notifyPullRequestWatches, type WatchedPullRequestSnapshot } from './pull-request-watch-notifier.js';

export const PR_SYNC_BOOT_DELAY_MS = 30_000;
export const PR_SYNC_INTERVAL_MS = 60_000;
/** Closed PRs are re-read at most this often; also the per-repo backoff window. */
export const PR_SYNC_SLOW_INTERVAL_MS = 15 * 60_000;
/** Consecutive failed reads (a project listing, or `gh pr view` per repository) before it is skipped. */
export const PR_SYNC_FAILURE_THRESHOLD = 3;
/** How long a sweep or a look holds its watch notices for checks confirmations; an unfinished one is pending until the next. */
export const WATCH_CONFIRM_BUDGET_MS = 5_000;
const BRANCH_READ_CONCURRENCY = 8;
const LOG_PREFIX = '[pr-sync]';

const GH_PR_VIEW_FIELDS = 'number,url,title,state,mergedAt,mergeable,headRefName,headRefOid,baseRefName,isDraft,reviewDecision,reviewRequests,statusCheckRollup,updatedAt,closedAt,author,mergeCommit';

let bootTimer: ReturnType<typeof setTimeout> | null = null;
let intervalTimer: ReturnType<typeof setInterval> | null = null;
let running = false;
let stopped = false;
// In-memory sweep bookkeeping (cleared on stop; a restart just re-reads once).
/** PR key → when this process last read it from the forge (ms). */
const lastReadAt = new Map<string, number>();
/** `host/owner/repo` (`gh pr view`) or project path (listing) → consecutive failed reads and the backoff deadline. */
const repoFailures = new Map<string, { count: number; skipUntil: number }>();

export interface PullRequestSyncResult {
  readonly inserted: number;
  readonly updated: number;
}

/** Key + canonical URL from a GitHub PR URL, or null for anything else. */
export function githubPullRequestKeyFromUrl(url: string): (PullRequestKey & { url: string }) | null {
  const match = /^https?:\/\/([^/]+)\/([^/]+)\/([^/]+)\/pull\/(\d+)(?:[/?#].*)?$/i.exec(url.trim());
  if (!match) return null;
  const host = match[1]!.toLowerCase();
  const repository = `${match[2]}/${match[3]}`.toLowerCase();
  const number = Number(match[4]);
  return { host, repository, number, url: `https://${host}/${repository}/pull/${number}` };
}

/**
 * One `gh pr list` row → the stored snapshot. `previous`, the link's current
 * snapshot, carries the checks forward when `row` has no `statusCheckRollup`
 * (PAN-5042: the closed listing never fetches it) instead of letting
 * `checksFromGhRow`'s mergedAt/state fallback downgrade a known red or
 * pending state to a bare 'green'/'pending' guess. PAN-7396: an open PR's row
 * has none while nobody read its checks; `green` then stands only as long as
 * the PR did not change, since a push would have made it another commit's.
 */
export function snapshotFromGhRow(
  row: GhPrRow,
  syncedAt: string,
  previous?: PullRequestSnapshot | null,
): PullRequestSnapshot {
  const upperState = (row.state ?? '').toUpperCase();
  const state = row.mergedAt || upperState === 'MERGED' ? 'merged' : upperState === 'CLOSED' ? 'closed' : 'open';
  const unread = row.statusCheckRollup === undefined && previous ? previous : null;
  const staleGreen = unread?.checks === 'green' && state === 'open' && (!row.updatedAt || row.updatedAt !== unread.updatedAt);
  return {
    state,
    isDraft: row.isDraft === true,
    title: row.title ?? '',
    headBranch: row.headRefName ?? null,
    baseBranch: row.baseRefName ?? null,
    reviewState: toReviewState(row.reviewDecision, (row.reviewRequests?.length ?? 0) > 0),
    checks: staleGreen ? 'pending' : unread ? unread.checks : checksFromGhRow(row),
    mergeable: row.mergeable === 'MERGEABLE' ? true : row.mergeable === 'CONFLICTING' ? false : null,
    additions: null,
    deletions: null,
    changedFiles: null,
    author: row.author?.login ?? null,
    updatedAt: row.updatedAt ?? null,
    mergedAt: row.mergedAt ?? null,
    closedAt: row.closedAt ?? null,
    syncedAt,
  };
}

function keyString(key: PullRequestKey): string {
  return `${key.host}/${key.repository}#${key.number}`;
}

/** One sweep's shared bookkeeping. */
interface SweepContext {
  readonly now: number;
  readonly syncedAt: string;
  readonly changedNames: Set<string>;
  /** PR keys already handled this sweep (refreshed, or not due). */
  readonly handled: Set<string>;
  /** Conversations with a link that went from open to merged/closed this sweep. */
  readonly prFinished: Set<string>;
  /** PR key → conversations whose own link to it was open when the sweep began. */
  readonly openBefore: ReadonlyMap<string, ReadonlySet<string>>;
  /** PAN-4943: PR key → snapshot read this pass, reused by the watch pass so a covered key costs no extra read. */
  readonly snapshots: Map<string, WatchedPullRequestSnapshot>;
  /** PR key → the row behind its `snapshots` entry, which the watch pass confirms `green` with. */
  readonly rows: Map<string, GhPrRow>;
  /**
   * PAN-5042: keys whose `ctx.snapshots` entry came from a row with no
   * `statusCheckRollup` (the closed listing, or a carried-forward checks
   * guess). The watch pass re-reads these instead of trusting the listing's
   * guessed checks for a PR nothing else tracks.
   */
  readonly unobserved: Set<string>;
  /** PR keys whose own `gh pr view` failed this sweep; the epic pass does not try them again. */
  readonly failedReads: Set<string>;
  /** PAN-7548: the project of each conversation's folder, and whether the folder is gone. */
  readonly folders: SweepFolders;
}

function openLinksByKey(links: ReadonlyMap<string, readonly PullRequestLink[]>): Map<string, Set<string>> {
  const open = new Map<string, Set<string>>();
  for (const [name, conversationLinks] of links) {
    for (const link of conversationLinks) {
      if (link.snapshot?.state !== 'open') continue;
      const id = keyString(link);
      const names = open.get(id) ?? new Set<string>();
      names.add(name);
      open.set(id, names);
    }
  }
  return open;
}

/**
 * Whether a link's snapshot should be re-read this sweep: never synced →
 * yes; open → every sweep; closed → the slow lane (15 min since this process
 * last read it, or since its stored `syncedAt`); merged → never. Dismissed
 * links are not refreshed.
 */
function isDue(link: PullRequestLink, now: number): boolean {
  return link.dismissedAt === null && snapshotDue(link.snapshot, keyString(link), now);
}

/** {@link isDue} for any stored snapshot; `id` is its key in `lastReadAt`. */
function snapshotDue(snapshot: PullRequestSnapshot | null, id: string, now: number): boolean {
  if (snapshot === null) return true;
  if (snapshot.state === 'merged') return false;
  if (snapshot.state === 'open') return true;
  const lastRead = lastReadAt.get(id) ?? (Date.parse(snapshot.syncedAt) || 0);
  return now - lastRead >= PR_SYNC_SLOW_INTERVAL_MS;
}

function applySnapshot(link: PullRequestLink, row: GhPrRow, ctx: SweepContext): number {
  lastReadAt.set(keyString(link), ctx.now);
  const snapshot = snapshotFromGhRow(row, ctx.syncedAt, link.snapshot);
  ctx.snapshots.set(keyString(link), snapshot);
  ctx.rows.set(keyString(link), row);
  if (row.statusCheckRollup === undefined) ctx.unobserved.add(keyString(link));
  const changed = setPullRequestLinkSnapshot(link, snapshot);
  // Only an observed open → merged/closed transition counts (a first read of an
  // already-finished PR does not), so auto-settle can't fire on a fresh link.
  // Judged per conversation: links sharing a PR can hold different snapshots.
  const openBefore = ctx.openBefore.get(keyString(link));
  for (const name of changed) {
    ctx.changedNames.add(name);
    if (snapshot.state !== 'open' && openBefore?.has(name)) ctx.prFinished.add(name);
  }
  return changed.length;
}

/**
 * PAN-4653: settle (never archive) an operator conversation whose PR just
 * finished, once every live link is merged or closed. Effective setting =
 * the conversation's override, else `conversations.auto_settle_on_merge`
 * (default on). Acting only on the transition makes it fire once, so an
 * operator who unsettles is left alone. Agent conversations, already
 * settled ones and ones snoozed into the future are skipped. Settling
 * touches no session, so liveness is not read.
 */
function autoSettleMergedConversations(ctx: SweepContext): string[] {
  const candidates = [...ctx.prFinished].filter((name) => !isAgentConversationName(name));
  if (candidates.length === 0) return [];
  const globalEnabled = isConversationsAutoSettleOnMerge();
  const triage = listConversationTriage(candidates);
  const settled: string[] = [];
  for (const name of candidates) {
    const state = triage.get(name);
    if (!state || state.settledAt !== null) continue;
    if (!autoSettlesOnMerge(state.autoSettleOverride, globalEnabled)) continue;
    if (state.snoozedUntil !== null && Date.parse(state.snoozedUntil) > ctx.now) continue;
    const links = listConversationPullRequests(name).filter((link) => link.dismissedAt === null);
    if (links.length === 0 || links.some((link) => link.snapshot?.state !== 'merged' && link.snapshot?.state !== 'closed')) continue;
    if (settleConversation(name, 'merge', ctx.now)) settled.push(name);
  }
  if (settled.length > 0) {
    invalidateConversationListEnrichmentCache();
    console.log(`${LOG_PREFIX} auto-settled ${settled.length} conversation(s) whose PRs finished`);
  }
  return settled;
}

async function syncProject(
  project: ProjectConfig,
  conversations: readonly PullRequestSyncConversation[],
  ctx: SweepContext,
  livePanes: ReadonlySet<string> | null,
): Promise<PullRequestSyncResult> {
  const defaultBranch = getRepoTargetBranch(undefined, project);
  // PAN-5791: the listing spans every member repo, and a member may declare its
  // own default branch. None of them is a branch to detect: a conversation on
  // one member's default branch must not link another member's PR with that head.
  const memberDefaultBranches = new Set((project.workspace?.repos ?? []).flatMap((repo) => [
    getRepoTargetBranch(repo, project),
    ...(repo.default_branch ? [repo.default_branch] : []),
  ]));
  // PAN-7548: a folder that is gone has no branch to read, unless a live pane shows that it came back.
  const read = new Map<PullRequestSyncConversation, string | null>();
  await withConcurrencyLimit(
    conversations.filter((conversation) => !ctx.folders.isGone(conversation.cwd) || livePanes?.has(conversation.tmuxSession))
      .map((conversation) => async () => {
        read.set(conversation, await resolveConversationBranch(
          { ...conversation, live: livePanes ? livePanes.has(conversation.tmuxSession) : null },
          defaultBranch,
        ));
      }),
    BRANCH_READ_CONCURRENCY,
  );
  const branches = conversations.map((conversation) => {
    const branch = read.get(conversation);
    return branch === undefined ? branchWithoutFolder(conversation, defaultBranch) : branch;
  }).map((branch) => (branch && memberDefaultBranches.has(branch) ? null : branch));
  const links = listPullRequestLinksForConversations(conversations.map((conversation) => conversation.name));
  const linkList = [...links.values()].flat();
  // Nothing to detect and nothing due: skip the forge read entirely.
  if (!branches.some(Boolean) && !linkList.some((link) => isDue(link, ctx.now))) return { inserted: 0, updated: 0 };

  // A failed or backed-off listing leaves this project's links for the next
  // sweep instead of cascading into one `gh pr view` each (same forge, same
  // rate limit).
  const skipLinks = (): PullRequestSyncResult => {
    for (const link of linkList) ctx.handled.add(keyString(link));
    return { inserted: 0, updated: 0 };
  };
  if (repoInBackoff(project.path, ctx.now)) return skipLinks();
  // PAN-5791: a polyrepo project's root is not a repo; its listing is its GitHub member repos'.
  const rows = await readProjectGitHubRows(project.path, readRepoPullRequests);
  if (rows === null) {
    // The local GitHub state does not know yet, which is no failure to back off from.
    if (!userGraphqlPaused() && !gitHubLocalState()) recordRepoFailure(project.path, ctx.now);
    return skipLinks();
  }
  repoFailures.delete(project.path);
  if (rows.length === 0) return { inserted: 0, updated: 0 };

  const byKey = new Map<string, { key: PullRequestKey & { url: string }; row: GhPrRow }>();
  const byHead = new Map<string, Array<{ key: PullRequestKey & { url: string }; row: GhPrRow }>>();
  for (const row of rows) {
    const key = row.url ? githubPullRequestKeyFromUrl(row.url) : null;
    if (!key) continue;
    const entry = { key, row };
    byKey.set(keyString(key), entry);
    ctx.snapshots.set(keyString(key), snapshotFromGhRow(row, ctx.syncedAt));
    ctx.rows.set(keyString(key), row);
    if (row.statusCheckRollup === undefined) ctx.unobserved.add(keyString(key));
    if (row.headRefName) {
      const list = byHead.get(row.headRefName) ?? [];
      list.push(entry);
      byHead.set(row.headRefName, list);
    }
  }

  // Branch detection.
  let inserted = 0;
  conversations.forEach((conversation, index) => {
    const branch = branches[index];
    if (!branch) return;
    for (const { key, row } of byHead.get(branch) ?? []) {
      if (upsertBranchPullRequestLink(conversation.id, key, snapshotFromGhRow(row, ctx.syncedAt))) {
        inserted += 1;
        lastReadAt.set(keyString(key), ctx.now);
        ctx.changedNames.add(conversation.name);
      }
    }
  });

  // Snapshot refresh from the listing — one write pass per distinct due PR.
  // PRs not in the listing are left for the `gh pr view` fallback pass.
  // Re-read: branch detection may have just inserted links.
  const refreshed = listPullRequestLinksForConversations(conversations.map((conversation) => conversation.name));
  let updated = 0;
  for (const conversationLinks of refreshed.values()) {
    for (const link of conversationLinks) {
      const id = keyString(link);
      const entry = byKey.get(id);
      if (!entry || ctx.handled.has(id)) continue;
      ctx.handled.add(id);
      if (isDue(link, ctx.now)) updated += applySnapshot(link, entry.row, ctx);
    }
  }
  return { inserted, updated };
}

/**
 * PAN-4264: `gh pr list` / `gh pr view` spend the user GraphQL bucket. While
 * it is paused the reads are skipped on purpose, so a null read is not a
 * repository failure and never feeds the 3-strike backoff.
 */
function userGraphqlPaused(): boolean {
  return activeGitHubPause('user', 'graphql', Date.now(), 'graphql') !== undefined;
}

function repoInBackoff(repo: string, now: number): boolean {
  const failures = repoFailures.get(repo);
  return failures !== undefined && failures.skipUntil > now;
}

function recordRepoFailure(repo: string, now: number): void {
  const count = (repoFailures.get(repo)?.count ?? 0) + 1;
  const backingOff = count >= PR_SYNC_FAILURE_THRESHOLD;
  repoFailures.set(repo, { count: backingOff ? 0 : count, skipUntil: backingOff ? now + PR_SYNC_SLOW_INTERVAL_MS : 0 });
  if (backingOff) {
    console.warn(`${LOG_PREFIX} ${repo}: ${PR_SYNC_FAILURE_THRESHOLD} failed reads in a row; skipping it for 15 min`);
  }
}

/**
 * Fallback for linked GitHub PRs no project listing covered this sweep: PRs
 * beyond the 100-row listing, in another repository than the project's, or on
 * a conversation outside every GitHub project. One `gh pr view` per distinct
 * due PR, at most once per sweep. After 3 consecutive failed reads a
 * repository is skipped for 15 minutes.
 */
async function refreshUnlistedLinks(
  conversations: readonly PullRequestSyncConversation[],
  ctx: SweepContext,
  readPullRequest: (key: PullRequestKey) => Promise<PullRequestRead>,
): Promise<number> {
  const links = listPullRequestLinksForConversations(conversations.map((conversation) => conversation.name));
  let updated = 0;
  for (const conversationLinks of links.values()) {
    for (const link of conversationLinks) {
      const id = keyString(link);
      if (ctx.handled.has(id) || !isDue(link, ctx.now) || !/\/pull\/\d+$/.test(link.url)) continue;
      ctx.handled.add(id);
      if (staysClosed(link, link.snapshot)) continue;
      const repo = `${link.host}/${link.repository}`;
      if (repoInBackoff(repo, ctx.now)) continue;
      const row = await readPullRequest(link);
      if (row === 'unknown') continue;
      if (!row) {
        if (!userGraphqlPaused()) recordRepoFailure(repo, ctx.now);
        continue;
      }
      repoFailures.delete(repo);
      updated += applySnapshot(link, row, ctx);
    }
  }
  return updated;
}

/** `gh pr view` for one PR by key; null when the read fails. */
export async function readGithubPullRequest(key: PullRequestKey): Promise<GhPrRow | null> {
  const row = await askGitHub(key);
  return row === 'unknown' ? null : row;
}

/** As `readGithubPullRequest`; `unknown` when GitHub was not asked or did not answer. */
async function askGitHub(key: PullRequestKey): Promise<PullRequestRead> {
  try {
    const { stdout } = await runGh([
      'pr', 'view', String(key.number), '--repo', `${key.host}/${key.repository}`, '--json', GH_PR_VIEW_FIELDS,
    ], { caller: 'pr-sync', timeout: 20_000 });
    return JSON.parse(stdout) as GhPrRow;
  } catch (error) {
    return isNoAnswer(error) ? 'unknown' : null;
  }
}

/** The sweep's read: the local GitHub state, and `gh pr view` for what it cannot hold. */
const readForSweep = (key: PullRequestKey): Promise<PullRequestRead> => readFollowedPullRequest(key, askGitHub);

/** PAN-4943 WI-5: the watch store's keys and notifier, injected so tests can fake both. */
export interface WatchPassDeps {
  listKeys: () => Promise<ReadonlyArray<PullRequestKey & { url: string; told?: boolean; toldHead?: string | null }>>;
  notify: (snapshots: ReadonlyMap<string, WatchedPullRequestSnapshot>) => Promise<unknown>;
  confirmChecks?: ConfirmChecks;
}

const defaultWatchPassDeps: WatchPassDeps = {
  listKeys: listWatchedPullRequestKeys,
  notify: (snapshots) => notifyPullRequestWatches(snapshots),
};

/** What a watch is compared with. Null while nobody read the checks of an open PR: that they passed, or run again, is no news to send. */
export function watchedSnapshot(row: GhPrRow, syncedAt: string): WatchedPullRequestSnapshot | null {
  const snapshot = { ...snapshotFromGhRow(row, syncedAt), headSha: row.headRefOid ?? null };
  if (row.statusCheckRollup !== undefined) return snapshot;
  return snapshot.state === 'open' ? null : { ...snapshot, checks: 'pending' };
}

/** PAN-4943 C-5: an uncovered watched key gets one `gh pr view`, under the same backoff as `refreshUnlistedLinks`. */
async function runWatchPass(
  ctx: SweepContext,
  readPullRequest: (key: PullRequestKey) => Promise<PullRequestRead>,
  watches: WatchPassDeps,
): Promise<void> {
  const keys = (await watches.listKeys()).filter((key) => !isHeldLocally(key));
  if (keys.length === 0) return;
  for (const key of keys) {
    const id = keyString(key);
    // PAN-5042: a snapshot the listing covered but could not observe checks
    // for (the closed listing, or a carried-forward guess) still gets one
    // `gh pr view` here — nothing else re-reads a watched PR with no link.
    if (ctx.snapshots.has(id) && !ctx.unobserved.has(id)) continue;
    const repo = `${key.host}/${key.repository}`;
    if (repoInBackoff(repo, ctx.now)) {
      if (ctx.unobserved.has(id)) ctx.snapshots.delete(id);
      continue;
    }
    const row = await readPullRequest(key);
    if (!row || row === 'unknown') {
      if (!row && !userGraphqlPaused()) recordRepoFailure(repo, ctx.now);
      if (ctx.unobserved.has(id)) ctx.snapshots.delete(id);
      continue;
    }
    repoFailures.delete(repo);
    const snapshot = watchedSnapshot(row, ctx.syncedAt);
    if (!snapshot) {
      ctx.snapshots.delete(id);
      continue;
    }
    if (row.statusCheckRollup !== undefined) lastReadAt.set(id, ctx.now);
    ctx.snapshots.set(id, snapshot);
    ctx.rows.set(id, row);
  }
  await confirmWatchedChecks(ctx, keys, watches.confirmChecks ?? confirmChecks);
  // Without those the local state got to know meanwhile, and never all of `ctx.snapshots`: the listing's own of a held PR
  // are older than what its watch was compared with, and nobody confirmed them.
  const own = new Map<string, WatchedPullRequestSnapshot>();
  for (const key of keys) {
    const snapshot = ctx.snapshots.get(keyString(key));
    if (snapshot && !isHeldLocally(key)) own.set(keyString(key), snapshot);
  }
  await watches.notify(own);
}

/**
 * PAN-6867: confirm every watched PR at once, so a slow read holds back only
 * its own PR. A read the budget cuts off goes on (the confirmer bounds and
 * shares its reads), and the next sweep uses its answer.
 */
export async function confirmWatchedChecks(
  ctx: Pick<SweepContext, 'snapshots' | 'rows'>,
  keys: ReadonlyArray<PullRequestKey & { told?: boolean; toldHead?: string | null }>,
  confirm: ConfirmChecks,
): Promise<void> {
  const confirmed = Promise.all(keys.map(async (key) => {
    const id = keyString(key);
    const snapshot = ctx.snapshots.get(id);
    const row = ctx.rows.get(id);
    if (!snapshot || !row) return;
    // Green from the rows alone is not "checks passed".
    if (snapshot.state === 'open' && snapshot.checks === 'green') {
      ctx.snapshots.set(id, { ...snapshot, checks: 'pending', unconfirmed: true });
      // Everybody who watches was told about this commit (PAN-7641). Another one can fail without a check to see (PAN-7643).
      if (key.toldHead && key.toldHead === row.headRefOid) return;
    }
    // It asks GitHub only when the visible checks pass: the last check before the message. A conversation asked for that
    // message and waits for it, as `pan pr wait` does, so the budget for looks does not hold it (PAN-7561).
    // When all were told of an earlier commit nobody waits, and it is a look, as the other reads of a watch.
    let unread = false;
    const ask = () => confirm(key, row, snapshot, () => { unread = true; });
    const answer = await (key.told ? ask() : asAsked(ask));
    ctx.snapshots.set(id, { ...answer, headSha: row.headRefOid ?? null, ...(unread ? { unconfirmed: true } : {}) });
  }));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const budget = new Promise<void>((resolve) => { timer = setTimeout(resolve, WATCH_CONFIRM_BUDGET_MS); });
  await Promise.race([confirmed, budget]).finally(() => clearTimeout(timer));
}

/** PAN-7138: the followed pull requests of the epics, injected so tests can fake them. */
export interface EpicPassDeps {
  listFollowed: typeof listFollowedPullRequests;
  finishedEpics: () => ReadonlySet<string>;
  readMergeRequest: typeof readRegisteredMergeRequest;
  store: typeof storeFollowedRead;
  markStale: typeof markFollowedStale;
}

const defaultEpicPassDeps: EpicPassDeps = {
  listFollowed: listFollowedPullRequests,
  finishedEpics: finishedEpicKeys,
  readMergeRequest: readRegisteredMergeRequest,
  store: storeFollowedRead,
  markStale: markFollowedStale,
};

/**
 * Step 8. A row this sweep already read is taken whether or not the PR is due:
 * the store writes only changes. The read times have their own keys, because a
 * read for a link or a watch does not store anything here.
 */
async function runEpicItemPass(
  ctx: SweepContext,
  readPullRequest: (key: PullRequestKey) => Promise<PullRequestRead>,
  epics: EpicPassDeps,
): Promise<void> {
  const finished = epics.finishedEpics();
  for (const { ref, snapshot: previous, epicKeys } of epics.listFollowed()) {
    if (previous?.state === 'merged' || epicKeys.every((key) => finished.has(key))) continue;
    const key = parsePullRequestRefText(ref);
    if (!key) continue;
    const readId = `epic:${ref}`;
    const due = snapshotDue(previous, readId, ctx.now);

    if (key.forge === 'gitlab') {
      if (!due) continue;
      const read = await epics.readMergeRequest(key);
      if (read.ok) {
        lastReadAt.set(readId, ctx.now);
        epics.store(ref, { snapshot: { ...read.snapshot, syncedAt: ctx.syncedAt }, mergeCommit: null });
      } else {
        epics.markStale(ref);
      }
      continue;
    }

    // `ctx.rows`, not `ctx.snapshots`: the watch pass changes the checks of its snapshots.
    let row: PullRequestRead = ctx.rows.get(keyString(key)) ?? null;
    if (row && row.statusCheckRollup === undefined && snapshotFromGhRow(row, ctx.syncedAt).state === 'open') row = null;
    if (!row) {
      const repo = `${key.host}/${key.repository}`;
      if (!due || staysClosed(key, previous)) continue;
      if (ctx.failedReads.has(keyString(key))) {
        // A link or a watch tried it this sweep, and counted the failure.
        if (!userGraphqlPaused()) epics.markStale(ref);
        continue;
      }
      if (repoInBackoff(repo, ctx.now)) continue;
      row = await readPullRequest(key);
      if (row === 'unknown') continue;
      if (!row) {
        if (userGraphqlPaused()) continue;
        recordRepoFailure(repo, ctx.now);
        epics.markStale(ref);
        continue;
      }
      repoFailures.delete(repo);
    }
    lastReadAt.set(readId, ctx.now);
    epics.store(ref, { snapshot: snapshotFromGhRow(row, ctx.syncedAt, previous), mergeCommit: row.mergeCommit?.oid ?? null });
  }
}

/** WI-6 uses this for a new watch's creation baseline, with `green` confirmed (PAN-6339). Writes no link. */
export async function readPullRequestSnapshotNow(
  key: PullRequestKey,
  readPullRequest: (key: PullRequestKey) => Promise<GhPrRow | null> = readGithubPullRequest,
  now: number = Date.now(),
  confirm: ConfirmChecks = confirmChecks,
): Promise<PullRequestSnapshot | null> {
  const row = await readPullRequest(key);
  if (!row) return null;
  lastReadAt.set(keyString(key), now);
  return confirm(key, row, snapshotFromGhRow(row, new Date(now).toISOString()));
}

/**
 * Forced refresh right after an explicit link, outside the sweep schedule, so
 * the badge fills in within seconds, including PRs outside the 100-row listing.
 * GitHub PRs only; one `gh pr view`. Writes the snapshot and returns the
 * conversations whose link changed (no event: the caller emits).
 */
export async function refreshPullRequestLinkNow(
  link: PullRequestLink,
  readPullRequest: (key: PullRequestKey) => Promise<GhPrRow | null> = readGithubPullRequest,
  now: number = Date.now(),
): Promise<string[]> {
  if (!/\/pull\/\d+$/.test(link.url)) return [];
  const row = await readPullRequest(link);
  if (!row) return [];
  lastReadAt.set(keyString(link), now);
  return setPullRequestLinkSnapshot(link, snapshotFromGhRow(row, new Date(now).toISOString()));
}

/** Agent ids of live panes, or null when the inventory cannot be trusted this sweep. */
async function listLivePaneAgentIds(): Promise<ReadonlySet<string> | null> {
  try {
    const panes = await getBackendPanes();
    if (isBackendInventoryDegraded()) return null;
    return new Set(panes.filter((pane) => pane.state !== 'exited').map(paneAgentKey));
  } catch {
    return null;
  }
}

/**
 * One full sweep. Exported for tests; `readPullRequest` is the `gh pr view`
 * fallback and `listLivePanes` the backend-agnostic pane inventory primary-checkout
 * branch matching reads for liveness (PAN-4457).
 */
export async function runPullRequestSyncOnce(
  now: number = Date.now(),
  readPullRequest: (key: PullRequestKey) => Promise<PullRequestRead> = readForSweep,
  listLivePanes: () => Promise<ReadonlySet<string> | null> = listLivePaneAgentIds,
  watches: WatchPassDeps = defaultWatchPassDeps,
  epics: EpicPassDeps = defaultEpicPassDeps,
): Promise<PullRequestSyncResult> {
  // PAN-4264: skip the whole sweep during a user GraphQL pause (non-essential poller).
  if (userGraphqlPaused()) return { inserted: 0, updated: 0 };
  const livePanes = await listLivePanes();
  const conversations = listConversationsForPullRequestSync();
  const ctx: SweepContext = {
    now, syncedAt: new Date(now).toISOString(), changedNames: new Set(), handled: new Set(), prFinished: new Set(),
    openBefore: openLinksByKey(listPullRequestLinksForConversations(conversations.map((conversation) => conversation.name))),
    snapshots: new Map(),
    rows: new Map(),
    unobserved: new Set(),
    failedReads: new Set(),
    folders: await readSweepFolders(new Set(conversations.map((conversation) => conversation.cwd)), now),
  };
  const readOne = async (key: PullRequestKey): Promise<PullRequestRead> => {
    const row = await readPullRequest(key);
    if (!row) ctx.failedReads.add(keyString(key));
    return row;
  };
  const groups = new Map<string, { project: ProjectConfig; conversations: PullRequestSyncConversation[] }>();
  for (const conversation of conversations) {
    const project = ctx.folders.githubProjectOf(conversation.cwd);
    if (!project) continue;
    const group = groups.get(project.path) ?? { project, conversations: [] };
    group.conversations.push(conversation);
    groups.set(project.path, group);
  }

  let inserted = 0;
  let updated = 0;
  for (const { project, conversations: projectConversations } of groups.values()) {
    try {
      const result = await syncProject(project, projectConversations, ctx, livePanes);
      inserted += result.inserted;
      updated += result.updated;
    } catch (error) {
      console.warn(`${LOG_PREFIX} sweep failed for ${project.path}:`, error);
    }
  }
  try {
    updated += await refreshUnlistedLinks(conversations, ctx, readOne);
  } catch (error) {
    console.warn(`${LOG_PREFIX} fallback refresh failed:`, error);
  }
  try {
    autoSettleMergedConversations(ctx);
  } catch (error) {
    console.warn(`${LOG_PREFIX} auto-settle failed:`, error);
  }
  try {
    await runWatchPass(ctx, readOne, watches);
  } catch (error) {
    console.warn(`${LOG_PREFIX} watch pass failed:`, error);
  }
  try {
    await runEpicItemPass(ctx, readOne, epics);
  } catch (error) {
    console.warn(`${LOG_PREFIX} epic item pass failed:`, error);
  }
  for (const name of ctx.changedNames) emitConversationPullRequestsChanged(name);
  return { inserted, updated };
}

async function runGuarded(trigger: string, watches: WatchPassDeps, epics: EpicPassDeps): Promise<void> {
  if (running || stopped) return;
  running = true;
  try {
    const result = await runPullRequestSyncOnce(undefined, undefined, undefined, watches, epics);
    if (result.inserted > 0 || result.updated > 0) {
      console.log(`${LOG_PREFIX} ${trigger} sweep: ${result.inserted} linked, ${result.updated} refreshed`);
    }
  } catch (error) {
    console.warn(`${LOG_PREFIX} ${trigger} sweep failed:`, error);
  } finally {
    running = false;
  }
}

export function startPullRequestSyncService(watches: WatchPassDeps = defaultWatchPassDeps, epics: EpicPassDeps = defaultEpicPassDeps): void {
  if (bootTimer !== null || intervalTimer !== null) return;
  stopped = false;
  bootTimer = setTimeout(() => {
    bootTimer = null;
    void runGuarded('boot', watches, epics);
    intervalTimer = setInterval(() => {
      void runGuarded('interval', watches, epics);
    }, PR_SYNC_INTERVAL_MS);
    if (typeof intervalTimer.unref === 'function') intervalTimer.unref();
  }, PR_SYNC_BOOT_DELAY_MS);
  if (typeof bootTimer.unref === 'function') bootTimer.unref();
}

export function stopPullRequestSyncService(): void {
  if (bootTimer !== null) {
    clearTimeout(bootTimer);
    bootTimer = null;
  }
  if (intervalTimer !== null) {
    clearInterval(intervalTimer);
    intervalTimer = null;
  }
  stopped = true;
  lastReadAt.clear();
  repoFailures.clear();
  resetUnlistedPullRequests();
  resetSweepFolders();
}
