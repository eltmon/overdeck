/**
 * The merge state of an issue that spans registered projects (PAN-6944), as
 * the derived issue state reads it.
 *
 * A spanning issue has one PR per member project. Its home PR alone says
 * nothing about the issue: the issue is merged only when every member PR
 * landed. This module reads each member's PR from that member's own forge
 * listing (the cached listing the derived read uses for any repo, never a
 * per-derive forge call), adds the stored merge set's per-member `repoMerge`,
 * and folds them into one answer: merged or not, how many landed, and which PR
 * to show.
 *
 * Unknown is never merged. A member whose listing could not be read, a member
 * on a host with no PR listing (`git:` origin) and a membership record or
 * merge set that cannot be read all count as not landed. A false "merged"
 * here would make the merge door refuse the retry that merges the remaining
 * member ("Already merged"). A member that is absent from a listing whose
 * older finished PRs are not read yet has no open PR, so there the merge set's
 * `merged` record counts (PAN-7434).
 *
 * A leaf of `derived-issue-state.ts`, which passes its row reader in as
 * {@link MemberListingReaders}; this module must not import it.
 */
import { getMergeSet, type MergeSetRepoMergeStatus } from '../merge-set.js';
import { hasRegisteredMembers, memberSourceBranch, resolveIssueMembers, type ResolvedIssueMember } from '../workspace-manager/issue-members.js';
import { type GlabMrRow, type LoadedPr, mrFromGlabRow } from './gitlab-mr-listing.js';
import { type GhPrRow, isPartialListing, mayMissOpen } from './pr-listing.js';

/** One member's evidence, in membership-record order. */
export interface MemberPrFact {
  readonly key: string;
  /** The member's PR on the issue branch: null when its listing has none, undefined when it is not known. */
  readonly pr: LoadedPr | null | undefined;
  /** Absent from a listing whose older finished PRs are not read yet; no open one exists (PAN-7434). */
  readonly olderUnread?: true;
  /** The stored merge set's `repoMerge` for the member, when the set has a row for it. */
  readonly repoMerge?: MergeSetRepoMergeStatus;
}

export interface MemberMergeAggregate {
  /** True only when every member landed. */
  readonly prMerged: boolean;
  readonly landedCount: number;
  readonly requiredCount: number;
  /**
   * The issue's PR for display: the first unmerged member PR in record order,
   * else the last one, but none while an `olderUnread` member has not landed:
   * a landed PR would read as an open one. Its `merged` is the issue's (`prMerged`), so no reader
   * of `pr.merged` takes one landed member for the issue shipping; a landed PR
   * shown while the issue is not merged reports unknown mergeability, so it
   * never derives `ready`. With two or more open member PRs it names them all
   * in `openPrUrls` (PAN-8036).
   */
  readonly primaryPr: LoadedPr | null;
  /** There is no PR to show and one member's PR is not known, so there may be one (PAN-7396, PAN-7434). */
  readonly prUnknown?: true;
}

/** How the member reads get each forge's listing; the derived read passes its own. */
export interface MemberListingReaders {
  /** One GitHub repo's PR listing; null when the read failed. */
  readonly github: (repoPath: string) => Promise<readonly GhPrRow[] | null>;
  /** One GitLab repo's MR listing; null when the read failed. */
  readonly gitlab: (repoPath: string) => Promise<readonly GlabMrRow[] | null>;
  /** `choosePrForBranch`: the open PR on the branch, else its newest merged one. */
  readonly choose: (rows: readonly GhPrRow[], branch: string) => LoadedPr | null;
}

/**
 * A member landed when its forge listing reports its PR merged. A listing that
 * was read and holds no PR for the branch (an old merge that left the listing
 * window, or one not read yet: `olderUnread`) falls back to the merge set's
 * record of the door's merge. An open PR wins over the set; an unread listing
 * is unknown and never landed.
 */
function memberLanded(fact: MemberPrFact): boolean {
  if (fact.pr) return fact.pr.merged;
  if (fact.pr === undefined && !fact.olderUnread) return false;
  return fact.repoMerge === 'merged';
}

/** The pure aggregate over the members' evidence, in membership-record order. */
export function aggregateMemberPrs(facts: readonly MemberPrFact[]): MemberMergeAggregate {
  const landedCount = facts.filter(memberLanded).length;
  const prMerged = facts.length > 0 && landedCount === facts.length;
  const prs = facts.flatMap((fact) => (fact.pr ? [fact.pr] : []));
  const olderMayDecide = facts.some((fact) => fact.olderUnread && !memberLanded(fact));
  const open = prs.filter((pr) => !pr.merged);
  const first = open[0] ?? (olderMayDecide ? null : prs.at(-1) ?? null);
  // A copy, because the PR is an object of the cached listing. Never `openHeads`: the approval rule reads that one.
  const primary = first && open.length > 1 ? { ...first, openPrUrls: open.map(({ url }) => url) } : first;
  return {
    prMerged,
    landedCount,
    requiredCount: facts.length,
    primaryPr: primary && primary.merged && !prMerged ? { ...primary, merged: false, mergeable: null } : primary,
    ...(!primary && facts.some((fact) => fact.pr === undefined) ? { prUnknown: true as const } : {}),
  };
}

/** The open MR on the branch, else its newest merged one (`choosePrForBranch` for GitLab rows). */
function chooseMrForBranch(rows: readonly GlabMrRow[], branch: string): LoadedPr | null {
  let newestMerged: LoadedPr | null = null;
  for (const row of rows) {
    if (row.source_branch !== branch) continue;
    const mr = mrFromGlabRow(row);
    if (!mr) continue;
    if (!mr.merged) return mr;
    if (!newestMerged || mr.number > newestMerged.number) newestMerged = mr;
  }
  return newestMerged;
}

type MemberPrRead = Pick<MemberPrFact, 'pr' | 'olderUnread'>;

/** One member's PR from its own forge listing, by the forge its record names; `pr` undefined when unknown. */
async function readMemberPr(issueId: string, member: ResolvedIssueMember, readers: MemberListingReaders): Promise<MemberPrRead> {
  const branch = memberSourceBranch(issueId, member.entry);
  const kind = member.entry.repository.slice(0, member.entry.repository.indexOf(':'));
  try {
    if (kind === 'github') {
      const rows = await readers.github(member.checkout);
      if (rows === null) return { pr: undefined };
      const pr = readers.choose(rows, branch);
      if (!pr && mayMissOpen(rows, branch)) return { pr: undefined };
      return !pr && isPartialListing(rows, branch) ? { pr: undefined, olderUnread: true } : { pr };
    }
    if (kind === 'gitlab') {
      const rows = await readers.gitlab(member.checkout);
      return { pr: rows === null ? undefined : chooseMrForBranch(rows, branch) };
    }
  } catch {
    // A failed read is unknown, the same as a listing that answered null.
  }
  return { pr: undefined };
}

const UNREADABLE: MemberMergeAggregate = { prMerged: false, landedCount: 0, requiredCount: 0, primaryPr: null };

/**
 * The member aggregate for a spanning issue, or null for an ordinary issue
 * (one stat of the absent record). A record or merge set that cannot be read
 * derives the issue as not merged with no PR rather than throwing: the board
 * reads many issues at once, and the operator repairs the record (the merge
 * door and closure still refuse it with the record's own error).
 */
export async function loadMemberMergeAggregate(issueId: string, readers: MemberListingReaders): Promise<MemberMergeAggregate | null> {
  let members: ResolvedIssueMember[] | null;
  let repoMerge: ReadonlyMap<string, MergeSetRepoMergeStatus>;
  try {
    if (!hasRegisteredMembers(issueId)) return null;
    members = resolveIssueMembers(issueId);
    repoMerge = new Map((getMergeSet(issueId)?.repos ?? []).map((row) => [row.repoKey, row.repoMerge]));
  } catch {
    return UNREADABLE;
  }
  if (!members || members.length < 2) return UNREADABLE;
  return aggregateMemberPrs(await loadMemberPrFacts(issueId, members, repoMerge, readers));
}

/**
 * Each member's PR evidence, in record order, from the same listings the
 * aggregate reads: the facts behind {@link aggregateMemberPrs}, for a reader
 * that shows each member's PR (the members route).
 */
export async function loadMemberPrFacts(
  issueId: string,
  members: readonly ResolvedIssueMember[],
  repoMerge: ReadonlyMap<string, MergeSetRepoMergeStatus>,
  readers: MemberListingReaders,
): Promise<MemberPrFact[]> {
  const reads = await Promise.all(members.map((member) => readMemberPr(issueId, member, readers)));
  return members.map((member, index) => {
    const setState = repoMerge.get(member.key);
    return { key: member.key, ...reads[index]!, ...(setState ? { repoMerge: setState } : {}) };
  });
}

/** The counts the derived state exposes for a spanning issue; nothing for an ordinary or unreadable one. */
export function memberCountFacts(aggregate: MemberMergeAggregate | null): { landedCount?: number; requiredCount?: number } {
  return aggregate && aggregate.requiredCount > 0
    ? { landedCount: aggregate.landedCount, requiredCount: aggregate.requiredCount }
    : {};
}
