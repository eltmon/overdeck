/**
 * The live status half of `GET /api/issues/:id/members` (PAN-6944): each
 * member's comparison counts, PR, check summary, merge state and blockers.
 *
 * Every read here answers from what the dashboard already holds or from local
 * git, and every failure folds into the row instead of failing the GET:
 *   - Comparison: three-dot `origin/<targetBranch>`...member head, run in the
 *     member's REGISTERED checkout through the compare route's own
 *     allowed-repository door (`compareAllowedRefs`). The GET does not fetch:
 *     `origin/<targetBranch>` is the remote-tracking ref as the last fetch left
 *     it. Any refusal or git failure gives `comparison: null`.
 *   - PRs: `loadMemberPrFacts`, the same per-member listings the derived issue
 *     state reads, through the stale-while-revalidate listing reads, bounded by
 *     {@link MEMBER_PR_READ_TIMEOUT_MS}. A late or failed read is `unknown`.
 *     `landedCount`/`requiredCount` are `aggregateMemberPrs` over the same
 *     facts, so they match the derived state.
 *   - Release waits: the cached evidence (`releaseEvidenceCache.peek`), never a
 *     blocking git or forge read. Book waits come from `peekBookReleaseStates`
 *     over each current book holding the issue (so a parked producer reads as
 *     waiting, as on the orders page); task waits come from the home workspace
 *     plan's open items, checked against their pinned receipts first.
 *
 * Mappings this module decides:
 *   - Checks: green → passing, red → failing, pending → pending; unread → unknown.
 *   - Review and mergeable (PAN-6979): a listed PR passes its `reviewState` and
 *     forge `mergeable` through unchanged; a row backed only by a merge-set URL
 *     gives `review: 'unknown'` and `mergeable: null`.
 *   - PR state: open or merged from the listing. The listing drops a
 *     closed-unmerged PR, so such a member shows its merge-set URL with state
 *     `unknown`; a listing with no PR falls back to the merge set (merged when
 *     the set recorded the member merged).
 *   - Merge: merge-set `repoMerge` merged → merged, failed → failed, every other
 *     value → pending; no merge-set row → no `merge` field.
 *   - Blockers: `member-preparing` while the member is preparing; `merge-failed`
 *     when the set recorded a failed merge; `pr-checks` when checks fail;
 *     `pr-missing` only once the merge set has rows (the issue reached
 *     `pan done`) and a member has neither a listed PR nor a recorded URL;
 *     `release-wait` (message `Waiting for <project> tag <tag>`), `release-read-error`
 *     and `release-refused` for release waits. A task wait goes on the member
 *     its xBRIEF item names in `repo`; a book wait, or a task without `repo`,
 *     goes on the issue.
 *
 * Refresh. Nothing here pushes. The route schedules the issue's derived-state
 * refresh after an attach or remove. A PR webhook for a member repo
 * invalidates that member's checkout listing and refreshes the issue's derived
 * state (`pr-webhook-freshness.ts`, `memberCheckoutsForRepo`). A member repo
 * without webhook coverage is refreshed only by the review door and
 * `merge.completed`, which invalidate the home project's listings, not the
 * member's; its PR changes reach this GET when the member listing's own TTL
 * expires. Release transitions reach only the cache (60 s TTL) and push
 * nothing. So the client refetches this GET when the issue's derived state
 * changes on `/ws/rpc`, and polls it every {@link MEMBERS_STATUS_POLL_MS}
 * (60 s) while any blocker is present or any member PR is `open` or `unknown`.
 */
import type { DerivedPrChecksState, OrderBook, PrReviewState, ReleasePrereq } from '@overdeck/contracts';

import { resolveAllowedDiffRoots, type AllowedDiffRoots } from '../../../lib/diffs/compare.js';
import type { MergeSet, MergeSetRepoMergeStatus } from '../../../lib/merge-set.js';
import { choosePrForBranch } from '../../../lib/overdeck/derived-issue-state.js';
import { aggregateMemberPrs, loadMemberPrFacts, type MemberPrFact } from '../../../lib/overdeck/derived-member-state.js';
import { readRepoMergeRequestsStaleOk } from '../../../lib/overdeck/gitlab-mr-listing.js';
import { readRepoPullRequestsStaleOk } from '../../../lib/overdeck/pr-listing.js';
import { releasePrereqKey, type OrderReleaseState } from '../../../lib/orders/eligibility.js';
import { peekBookReleaseStates, RELEASE_EVIDENCE_TTL_MS, releaseEvidenceCache, type ReleaseEvidenceCache } from '../../../lib/orders/release-evidence-cache.js';
import { pinnedReleaseEvidence } from '../../../lib/orders/release-dispatch-evidence.js';
import { listBooks, liveOrderIssueLookup } from '../../../lib/orders/resolver.js';
import type { OrderIssueLookup } from '../../../lib/orders/types.js';
import { getProjectPanPaths } from '../../../lib/pan-dir/paths.js';
import { listProjectsSync } from '../../../lib/projects.js';
import type { ResolvedIssueMember } from '../../../lib/workspace-manager/issue-members.js';
import { readWorkspacePlanSync } from '../../../lib/xbrief/io.js';
import { isOpenItem, releaseWaitText } from '../../../lib/xbrief/release-waits.js';
import { compareAllowedRefs } from './diff-compare.js';

/** How long the GET waits for the member PR listings before it shows them as unknown. */
export const MEMBER_PR_READ_TIMEOUT_MS = 5_000;
/** The client's poll interval while a release, check or PR answer is still open: the release cache's TTL. */
export const MEMBERS_STATUS_POLL_MS = RELEASE_EVIDENCE_TTL_MS;

export type MemberBlockerKind =
  | 'release-wait' | 'release-read-error' | 'release-refused'
  | 'pr-missing' | 'pr-checks' | 'member-preparing' | 'merge-failed';

export interface MemberBlocker {
  kind: MemberBlockerKind;
  message: string;
}

export interface MemberComparison {
  base: string;
  head: string;
  files: number;
  additions: number;
  deletions: number;
}

export interface MemberPrView {
  url: string;
  number?: string;
  state: 'open' | 'merged' | 'closed' | 'unknown';
  checks: 'passing' | 'failing' | 'pending' | 'unknown';
  /** PAN-6979: the PR's review decision; `unknown` when no listed PR backs the row. */
  review: PrReviewState | 'unknown';
  /** PAN-6979: forge mergeability; null when the forge has not computed it or no listed PR backs the row. */
  mergeable: boolean | null;
  /** PAN-6979: true for a draft PR, which the page never offers to merge. */
  isDraft?: boolean;
}

export type MemberMergeView = 'merged' | 'pending' | 'failed';

/** An open xBRIEF item's release waits, with the member its `repo` names. */
export interface PlanReleaseWait {
  repo?: string;
  releasePrereqs: readonly ReleasePrereq[];
}

/** The live reads behind the status fields; production uses {@link defaultMemberStatusReaders}. */
export interface MemberStatusReaders {
  /** Three-dot counts of `head` against `base` in `repo`, through the allowed-repository door; null when unreadable. */
  compare(repo: string, base: string, head: string): Promise<MemberComparison | null>;
  /** Each member's PR evidence in record order (see `loadMemberPrFacts`). */
  memberPrFacts(issueId: string, members: readonly ResolvedIssueMember[], mergeSet: MergeSet | null): Promise<MemberPrFact[]>;
  /** The cached state of every release triple the issue's current book items wait on, by `releasePrereqKey`, with the prereqs. */
  bookReleases(issueId: string): Array<{ prereq: ReleasePrereq; state: OrderReleaseState | undefined }>;
  /** The open plan items of the home workspace that wait on a release, with pinned-evidence keys already satisfied. */
  planReleases(issueId: string, homeWorkspace: string): { waits: PlanReleaseWait[]; pinned: ReadonlySet<string> };
  /** The cached state of one triple; never waits. Undefined when it was never read. */
  releaseState(prereq: ReleasePrereq): OrderReleaseState | undefined;
}

/** The status fields of one member row. */
export interface MemberStatusFields {
  repo: string;
  comparison?: MemberComparison | null;
  pr: MemberPrView | null;
  merge?: MemberMergeView;
  blockers: MemberBlocker[];
}

export interface IssueStatusFields {
  landedCount: number;
  requiredCount: number;
  blockers: MemberBlocker[];
  members: Map<string, MemberStatusFields>;
}

function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
    timer.unref?.();
  });
  return Promise.race([promise.catch(() => fallback), late]).finally(() => clearTimeout(timer));
}

function checksView(checks: DerivedPrChecksState): MemberPrView['checks'] {
  return checks === 'green' ? 'passing' : checks === 'red' ? 'failing' : checks;
}

function prView(fact: MemberPrFact | undefined, setUrl: string | null): MemberPrView | null {
  const pr = fact?.pr;
  if (pr) {
    return {
      url: pr.url || setUrl || '',
      number: String(pr.number),
      state: pr.merged ? 'merged' : 'open',
      checks: checksView(pr.checks),
      review: pr.reviewState,
      mergeable: pr.mergeable,
      ...(pr.isDraft ? { isDraft: true } : {}),
    };
  }
  if (!setUrl) return null;
  return {
    url: setUrl,
    // No open PR exists for `olderUnread` either, so the set's record of the merge stands.
    state: (pr === null || fact?.olderUnread) && fact?.repoMerge === 'merged' ? 'merged' : 'unknown',
    checks: 'unknown',
    review: 'unknown',
    mergeable: null,
  };
}

function mergeView(status: MergeSetRepoMergeStatus | undefined): MemberMergeView | undefined {
  if (status === undefined) return undefined;
  return status === 'merged' ? 'merged' : status === 'failed' ? 'failed' : 'pending';
}

/** The blocker a release triple's state makes, or null when it is satisfied. */
export function releaseBlocker(prereq: ReleasePrereq, state: OrderReleaseState | undefined): MemberBlocker | null {
  if (state?.state === 'satisfied') return null;
  if (state?.state === 'error') return { kind: 'release-read-error', message: `Cannot read ${prereq.project} tags: ${state.reason}` };
  if (state?.state === 'refused') return { kind: 'release-refused', message: `${prereq.project} tag ${prereq.tag} cannot satisfy this wait: ${state.reason}` };
  return { kind: 'release-wait', message: releaseWaitText(prereq) };
}

/** Adds each triple's blocker once per target. */
class BlockerSink {
  private readonly seen = new Map<string, Set<string>>();
  constructor(private readonly issue: MemberBlocker[], private readonly members: Map<string, MemberStatusFields>) {}

  add(target: string | undefined, prereq: ReleasePrereq, state: OrderReleaseState | undefined): void {
    const row = target === undefined ? undefined : this.members.get(target);
    const slot = row ? target! : '';
    const keys = this.seen.get(slot) ?? new Set<string>();
    this.seen.set(slot, keys);
    const key = releasePrereqKey(prereq);
    if (keys.has(key)) return;
    keys.add(key);
    const blocker = releaseBlocker(prereq, state);
    if (blocker) (row ? row.blockers : this.issue).push(blocker);
  }
}

/**
 * The status fields for `members`. `compareOnly` (a member key) limits the
 * comparison to that member; the others carry no `comparison` field.
 */
export async function issueMemberStatus(input: {
  issueId: string;
  members: readonly ResolvedIssueMember[];
  heads: ReadonlyMap<string, string | null>;
  homeWorkspace: string;
  mergeSet: MergeSet | null;
  compareOnly?: string;
}, readers: MemberStatusReaders): Promise<IssueStatusFields> {
  const { issueId, members, heads, mergeSet, compareOnly } = input;
  const setRows = new Map((mergeSet?.repos ?? []).map((row) => [row.repoKey, row] as const));
  const facts = await withTimeout(readers.memberPrFacts(issueId, members, mergeSet), MEMBER_PR_READ_TIMEOUT_MS, null);
  const factByKey = new Map((facts ?? []).map((fact) => [fact.key, fact] as const));
  const aggregate = facts ? aggregateMemberPrs(facts) : { landedCount: 0, requiredCount: members.length };

  const rows = new Map<string, MemberStatusFields>();
  await Promise.all(members.map(async (member) => {
    const setRow = setRows.get(member.key);
    const head = heads.get(member.key) ?? null;
    const base = `origin/${member.entry.targetBranch}`;
    const fields: MemberStatusFields = {
      repo: member.checkout,
      pr: prView(factByKey.get(member.key), setRow?.artifactUrl ?? null),
      blockers: [],
    };
    if (compareOnly === undefined || compareOnly === member.key) {
      fields.comparison = head ? await readers.compare(member.checkout, base, head).catch(() => null) : null;
    }
    const merge = mergeView(setRow?.repoMerge);
    if (merge) fields.merge = merge;
    if (member.entry.state === 'preparing') fields.blockers.push({ kind: 'member-preparing', message: `${member.key} is still being prepared` });
    if (merge === 'failed') fields.blockers.push({ kind: 'merge-failed', message: `Merging ${member.key} failed` });
    if (fields.pr?.checks === 'failing') fields.blockers.push({ kind: 'pr-checks', message: `${member.key} PR checks are failing` });
    if (!fields.pr && setRows.size > 0 && factByKey.get(member.key)?.pr === null) {
      fields.blockers.push({ kind: 'pr-missing', message: `${member.key} has no pull request` });
    }
    rows.set(member.key, fields);
  }));

  const issueBlockers: MemberBlocker[] = [];
  const sink = new BlockerSink(issueBlockers, rows);
  for (const { prereq, state } of readers.bookReleases(issueId)) sink.add(undefined, prereq, state);
  const plan = readers.planReleases(issueId, input.homeWorkspace);
  for (const wait of plan.waits) {
    for (const prereq of wait.releasePrereqs) {
      const pinned = plan.pinned.has(releasePrereqKey(prereq));
      sink.add(wait.repo, prereq, pinned ? { state: 'satisfied' } : readers.releaseState(prereq));
    }
  }
  return { landedCount: aggregate.landedCount, requiredCount: aggregate.requiredCount, blockers: issueBlockers, members: rows };
}

// ─── Production readers ─────────────────────────────────────────────────────

/** Three-dot counts of `head` against `base` in the registered checkout `repo`, through the compare route's allowed-roots door. */
export async function compareMemberCheckout(
  repo: string,
  base: string,
  head: string,
  roots: Promise<AllowedDiffRoots> | AllowedDiffRoots = resolveAllowedDiffRoots(),
): Promise<MemberComparison | null> {
  const result = await compareAllowedRefs({ repo, base, head, mode: 'three-dot' }, await roots);
  if (!result.ok) return null;
  const { files } = result.value;
  return {
    base: result.value.base.sha,
    head: result.value.head.sha,
    files: files.length,
    additions: files.reduce((sum, file) => sum + file.additions, 0),
    deletions: files.reduce((sum, file) => sum + file.deletions, 0),
  };
}

/** Books that can still release the issue: not drafts and not complete. */
const ACTIVE_BOOK_STATUSES: ReadonlySet<string> = new Set(['ready', 'running', 'drained']);

/** What {@link currentBookReleases} reads; production reads every registered project's books and the shared cache. */
export interface BookReleaseDeps {
  panDirs(): string[];
  listBooks(panDir: string): OrderBook[];
  lookup: OrderIssueLookup;
  cache: Pick<ReleaseEvidenceCache, 'peek'>;
}

const defaultBookReleaseDeps: BookReleaseDeps = {
  panDirs: () => listProjectsSync().map(({ config }) => getProjectPanPaths(config.path).panDir),
  listBooks,
  lookup: liveOrderIssueLookup,
  cache: releaseEvidenceCache,
};

/**
 * The release waits of `issueId`'s items in every active book, with each
 * triple's cached state. An issue that is closed or parked waits on nothing,
 * so it gets no entries (`peekBookReleaseStates` skips it, and a skipped key
 * must not read as a wait that was never read).
 */
export function currentBookReleases(
  issueId: string,
  deps: BookReleaseDeps = defaultBookReleaseDeps,
): Array<{ prereq: ReleasePrereq; state: OrderReleaseState | undefined }> {
  const own = deps.lookup([issueId]).get(issueId.toUpperCase());
  if (own && (!own.open || own.parked)) return [];
  const out: Array<{ prereq: ReleasePrereq; state: OrderReleaseState | undefined }> = [];
  const seenPanDirs = new Set<string>();
  for (const panDir of deps.panDirs()) {
    try {
      if (!panDir || seenPanDirs.has(panDir)) continue;
      seenPanDirs.add(panDir);
      for (const book of deps.listBooks(panDir)) {
        if (!ACTIVE_BOOK_STATUSES.has(book.status)) continue;
        const items = book.items.filter((item) => item.issue.toUpperCase() === issueId.toUpperCase() && (item.releasePrereqs?.length ?? 0) > 0);
        if (items.length === 0) continue;
        const states = peekBookReleaseStates({ status: book.status, items }, deps.lookup, deps.cache);
        for (const item of items) {
          for (const prereq of item.releasePrereqs!) out.push({ prereq, state: states[releasePrereqKey(prereq)] });
        }
      }
    } catch {
      // An unreadable owner's books show no waits here; the orders page names the read failure.
    }
  }
  return out;
}

function homePlanReleases(issueId: string, homeWorkspace: string): { waits: PlanReleaseWait[]; pinned: ReadonlySet<string> } {
  try {
    const doc = readWorkspacePlanSync(homeWorkspace);
    const open = doc?.plan.items.filter((item) => isOpenItem(item) && (item.releasePrereqs?.length ?? 0) > 0) ?? [];
    if (!doc || open.length === 0) return { waits: [], pinned: new Set() };
    const pinned = new Set(pinnedReleaseEvidence(issueId, homeWorkspace, doc.plan).map(releasePrereqKey));
    return { waits: open.map((item) => ({ ...(item.repo ? { repo: item.repo } : {}), releasePrereqs: item.releasePrereqs! })), pinned };
  } catch {
    return { waits: [], pinned: new Set() };
  }
}

export const defaultMemberStatusReaders: MemberStatusReaders = {
  compare: (repo, base, head) => compareMemberCheckout(repo, base, head),
  memberPrFacts: (issueId, members, mergeSet) => loadMemberPrFacts(
    issueId,
    members,
    new Map((mergeSet?.repos ?? []).map((row) => [row.repoKey, row.repoMerge] as const)),
    { github: (path) => readRepoPullRequestsStaleOk(path), gitlab: (path) => readRepoMergeRequestsStaleOk(path), choose: choosePrForBranch },
  ),
  bookReleases: (issueId) => currentBookReleases(issueId),
  planReleases: homePlanReleases,
  releaseState: (prereq) => releaseEvidenceCache.peek(prereq),
};
