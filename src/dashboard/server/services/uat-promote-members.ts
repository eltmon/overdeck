/**
 * Who may land in a batch promote: the member answers `promoteUatGeneration`'s
 * synchronous `memberEligibility` gate reads. Split out of uat-train.ts.
 *
 * A normal promote asks the merge gate for every member (PAN-3917 FR-9,
 * PAN-5680), and for a polyrepo project also requires the member in the
 * ready set (PAN-5641) at its reviewed heads (PAN-5786). The gate finds a
 * polyrepo issue's PR through the project's `github_repo` or its GitLab
 * members, so a member whose contributions are all in GitHub member repos
 * reads there as having no PR. For that member alone the gate's checks run
 * per contribution instead (`uat-promote-github-members.ts`, PAN-5641).
 *
 * PAN-5995: a partially promoted generation (a repo already stamped
 * `promoted_at`) cannot pass that gate. Its landed repos merged the members'
 * PRs and MRs there, so the members read as merged and leave the ready set.
 * For such a generation, and only for it, the merge gate and the ready-set
 * check are replaced: every member PR or MR in a repo still pending must be
 * open, without changes requested, and at the head assembly bundled (or the
 * repo already landed without its stamp), and the
 * PAN-5786 reviewed-heads check still applies to a member with a pending repo
 * (it reads review records, not the PR). The promote then confirms each landed
 * repo's merge on its target and each pending repo's uat head
 * (`uat-promote.ts`), and its trial merges check the targets, so any failure
 * refuses with nothing published.
 */
import type { UatGeneration, UatGenerationRepo } from '../../../lib/overdeck/merge-types.js';
import type { ProjectConfig } from '../../../lib/projects.js';
import { evaluateIssueMergeGate } from '../../../lib/cloister/merge-gate.js';
import { buildPolyrepoUatPromoteGitDeps } from '../../../lib/cloister/uat-promote.js';
import { ABANDON_HINT } from '../../../lib/cloister/uat-promote-resume.js';
import { isUatGenerationPartiallyPromoted } from '../../../lib/cloister/uat-promote-inflight.js';
import { memberReposForProject } from '../../../lib/overdeck/ready-set.js';
import { listReadyIssuesForProject } from './derived-issue-state.js';
import { memberReviewedHeadsRefusal } from './uat-reviewed-heads.js';
import { gitHubOnlyContributions, gitHubOnlyMemberRefusal } from './uat-promote-github-members.js';
import { openReviewFor, sameCommit, type DepartureEvidenceDeps, type DepartureRepo } from './uat-departure-evidence.js';
import { burstPauseNotice } from '../../../lib/github-quota/pause-gate.js';
import { withNetworkLane } from '../../../lib/network/network-call.js';
import { spanningExclusion } from '../../../lib/workspace-manager/spanning-exclusion.js';

/**
 * PAN-5680: how long a batch merge waits for its members' merge-gate reads
 * before it refuses. The gate makes several forge reads per member (listing,
 * MR view, approvals, a 3 s mergeability re-read), each with its own 30 s
 * limit; one deadline bounds the click as a whole.
 */
export const PROMOTE_MEMBER_READ_DEADLINE_MS = 60_000;

export interface MemberState { eligible: boolean; reason?: string }

/** The work's answer, or a rejection once `ms` passes without one. */
async function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const pause = burstPauseNotice();
      // The pause can have nothing to do with these reads, so it is told beside the reason, not as the reason (PAN-7636).
      reject(new Error(`the forge reads did not answer within ${Math.round(ms / 1000)} s${pause ? `; meanwhile, ${pause}` : ''}`));
    }, ms);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

const unreadable = (error: unknown): MemberState => ({
  eligible: false,
  reason: `state could not be read (${error instanceof Error ? error.message : String(error)})`,
});

/** Each member's answer, keyed by upper-cased issue id. */
export async function readPromoteMemberStates(
  current: UatGeneration,
  root: string,
  projectConfig: ProjectConfig | null | undefined,
): Promise<Map<string, MemberState>> {
  if (isUatGenerationPartiallyPromoted(current)) {
    const ids = current.members.map((m) => m.issueId.toUpperCase());
    try {
      if (!projectConfig) throw new Error('the project config could not be found');
      const repos = memberReposForProject(root, projectConfig)
        .map((r) => ({ repoKey: r.repoKey, repoPath: r.repoPath, forge: r.forge }));
      const repoGit = buildPolyrepoUatPromoteGitDeps(current.repos ?? []);
      const landedMerge = async (repo: UatGenerationRepo) =>
        (repo.headSha ? repoGit.get(repo.repoKey)?.findLandedMerge(repo.branch, repo.headSha) : null) ?? null;
      return await withDeadline(resumeMemberStates(current, repos, { landedMerge }), PROMOTE_MEMBER_READ_DEADLINE_MS);
    } catch (error) {
      return new Map(ids.map((id) => [id, unreadable(error)]));
    }
  }

  // PAN-3917 FR-9: a member may land only if its own PR is still ready —
  // approved, green, mergeable. `uat-promote`'s gate is synchronous, so the
  // answers are read up front and the closure reads them.
  //
  // PAN-5680: the answer is the merge gate's own verdict. It used to be the
  // derived state, which reads only the forge listing: a GitLab listing row
  // carries no pipeline and no approval, and a polyrepo root is not a repo,
  // so no MYN member could ever derive `ready`. The gate reads each MR's view,
  // approvals and member CI. All the reads share one deadline, so a slow or
  // rate-limited forge refuses with a reason instead of holding the click.
  //
  // The gate judges one MR per issue. A polyrepo issue has one per member
  // repo, so a polyrepo member must also still be in the ready set, which
  // requires every one of its member PRs and MRs to be ready (PAN-5641).
  // PAN-6908: that is the only check of its second and later MRs, so it reads
  // them now; the ready set's shared facts may be many minutes old.
  const polyrepo = projectConfig?.workspace?.type === 'polyrepo';
  const readyIds = polyrepo
    ? withDeadline(
      listReadyIssuesForProject(root, { freshFactsFor: new Set(current.members.map((m) => m.issueId.toUpperCase())) }),
      PROMOTE_MEMBER_READ_DEADLINE_MS,
    )
      .then((ready) => new Set(ready.map((issue) => issue.issueId.toUpperCase())))
    : null;
  // Read once for every member below; a rejection is handled there.
  readyIds?.catch(() => {});
  let memberRepos: ReturnType<typeof memberReposForProject> | undefined;
  const gitHubRepos = () => (memberRepos ??= projectConfig ? memberReposForProject(root, projectConfig) : []);
  const memberStates = new Map<string, MemberState>();
  await Promise.all(current.members.map(async (member) => {
    const issueId = member.issueId.toUpperCase();
    try {
      // PAN-6944: refused before any forge read; an unreadable membership record lands in the catch below.
      const spanning = spanningExclusion(issueId, 'batch promotion');
      if (spanning) { memberStates.set(issueId, { eligible: false, reason: spanning }); return; }
      const gate = await withDeadline(withNetworkLane('foreground', () => evaluateIssueMergeGate(issueId)), PROMOTE_MEMBER_READ_DEADLINE_MS);
      // PAN-5641: the gate reads a polyrepo issue's PR through the project's
      // `github_repo` or its GitLab members, so a member whose contributions
      // are all in GitHub member repos reads there as having no PR. Only for
      // such a member, and only when the gate's read found none without
      // failing, its contributions are judged one by one with the gate's rules.
      const gitHubOnly = polyrepo && !gate.ready && gate.facts?.exists === false && !gate.facts.error
        ? gitHubOnlyContributions(member, gitHubRepos())
        : null;
      const refusal = gitHubOnly
        ? await withDeadline(gitHubOnlyMemberRefusal(issueId, gitHubOnly), PROMOTE_MEMBER_READ_DEADLINE_MS)
        : gate.ready ? null : gate.reason ?? 'the merge gate gave no reason';
      if (refusal) {
        memberStates.set(issueId, { eligible: false, reason: `is not ready to merge: ${refusal}` });
        return;
      }
      // PAN-5786: and only at the heads its review approved. PAN-5926: the
      // check runs git (the door's chain check), so it shares the deadline.
      const moved = polyrepo ? await withDeadline(memberReviewedHeadsRefusal(member), PROMOTE_MEMBER_READ_DEADLINE_MS) : null;
      memberStates.set(issueId, readyIds && !(await readyIds).has(issueId)
        ? { eligible: false, reason: 'is not ready to merge: one of its member-repo PRs or MRs is not ready' }
        : moved ? { eligible: false, reason: moved } : { eligible: true });
    } catch (error) {
      memberStates.set(issueId, unreadable(error));
    }
  }));
  return memberStates;
}

export interface ResumeGateDeps {
  /** The open PR / MR listings (the train-off departure evidence's reader). */
  listings?: DepartureEvidenceDeps;
  /** PAN-5786's reviewed-heads check. */
  reviewedHeadsRefusal?: typeof memberReviewedHeadsRefusal;
  /**
   * The merge that already brought this repo's recorded uat head into its
   * target, or null (`findLandedMerge`). Asked only for a repo with a recorded
   * head. Omitted = nothing counts as landed.
   */
  landedMerge?: (repo: UatGenerationRepo) => Promise<string | null>;
}

/**
 * PAN-5995: the gate for a partially promoted generation. A member is cleared
 * when, in every repo still pending, its PR or MR is open, has no changes
 * requested, and is at the head the generation bundled, or when that repo
 * already landed without its stamp (a push the remote accepted before a crash
 * or a timeout): the forge then reads the PR as merged, and the promote's
 * recovery stamps the repo before anything else runs. A member that only
 * contributed to landed repos is cleared: its work already merged there.
 */
export async function resumeMemberStates(
  gen: UatGeneration,
  repos: readonly DepartureRepo[],
  deps: ResumeGateDeps = {},
): Promise<Map<string, MemberState>> {
  const reviewedHeadsRefusal = deps.reviewedHeadsRefusal ?? memberReviewedHeadsRefusal;
  const pending = new Map((gen.repos ?? []).filter((r) => !r.promotedAt).map((r) => [r.repoKey, r]));
  const byKey = new Map(repos.map((r) => [r.repoKey, r]));
  // One landed-merge probe per repo, shared by every member that needs it.
  const landed = new Map<string, Promise<string | null>>();
  const hasLanded = (repo: UatGenerationRepo) => {
    if (!deps.landedMerge) return Promise.resolve(null);
    let probe = landed.get(repo.repoKey);
    if (!probe) { probe = deps.landedMerge(repo); landed.set(repo.repoKey, probe); }
    return probe;
  };
  const states = new Map<string, MemberState>();
  for (const member of gen.members) {
    const issueId = member.issueId.toUpperCase();
    const refuse = (why: string) => states.set(issueId, { eligible: false, reason: `cannot resume the promote: ${why}` });
    if ((member.repos ?? []).length === 0) {
      refuse('the generation recorded no per-repo branches for it');
      continue;
    }
    try {
      let refused = false;
      let stillToLand = 0;
      for (const contribution of (member.repos ?? []).filter((r) => pending.has(r.repoKey))) {
        const key = contribution.repoKey;
        const repo = byKey.get(key);
        const review = repo ? await openReviewFor(repo, contribution.branch, deps.listings) : undefined;
        // B1: a PR the forge closed because its repo landed is not a departure.
        // Landed is proven only at the uat head assembly recorded.
        const pendingRepo = pending.get(key)!;
        if (review === null && pendingRepo.headSha && await hasLanded(pendingRepo)) continue;
        const why = review === undefined ? `${key} is not a configured member repo`
          : review === null && !pendingRepo.headSha
            ? `its PR or MR in ${key} is no longer open, and assembly recorded no uat head for ${key}, so whether it landed cannot be proven; ${ABANDON_HINT}`
          : review === 'unknown' ? `its PR in ${key} is missing from a truncated listing, so it cannot be confirmed open`
            : review === null ? `its PR or MR in ${key} is no longer open, and ${key} has not landed`
              : review.changesRequested ? `its PR or MR in ${key} had changes requested`
                : review.headSha && !sameCommit(review.headSha, contribution.headSha)
                  ? `its branch in ${key} moved since the batch was assembled`
                  : null;
        if (why) { refuse(why); refused = true; break; }
        stillToLand += 1;
      }
      // PAN-5786: work still to land lands only at the heads its review approved.
      const moved = !refused && stillToLand > 0 ? await reviewedHeadsRefusal(member) : null;
      if (moved) refuse(moved);
      else if (!refused) states.set(issueId, { eligible: true });
    } catch (error) {
      states.set(issueId, unreadable(error));
    }
  }
  return states;
}
