/**
 * Who may land in a batch promote: the member answers `promoteUatGeneration`'s
 * synchronous `memberEligibility` gate reads. Split out of uat-train.ts.
 *
 * A normal promote asks the merge gate for every member (PAN-3917 FR-9,
 * PAN-5680), and for a polyrepo project also requires the member in the
 * ready set (PAN-5641) at its reviewed heads (PAN-5786).
 *
 * PAN-5995: a partially promoted generation (a repo already stamped
 * `promoted_at`) cannot pass that gate. Its landed repos merged the members'
 * PRs and MRs there, so the members read as merged and leave the ready set.
 * For such a generation, and only for it, the merge gate and the ready-set
 * check are replaced: every member PR or MR in a repo still pending must be
 * open, without changes requested, and at the head assembly bundled, and the
 * PAN-5786 reviewed-heads check still applies to a member with a pending repo
 * (it reads review records, not the PR). The promote then confirms each landed
 * repo's merge on its target and each pending repo's uat head
 * (`uat-promote.ts`), and its trial merges check the targets, so any failure
 * refuses with nothing published.
 */
import type { UatGeneration } from '../../../lib/overdeck/merge-types.js';
import type { ProjectConfig } from '../../../lib/projects.js';
import { evaluateIssueMergeGate } from '../../../lib/cloister/merge-gate.js';
import { isUatGenerationPartiallyPromoted } from '../../../lib/cloister/uat-promote-inflight.js';
import { memberReposForProject } from '../../../lib/overdeck/ready-set.js';
import { listReadyIssuesForProject } from './derived-issue-state.js';
import { memberReviewedHeadsRefusal } from './uat-reviewed-heads.js';
import { openReviewFor, sameCommit, type DepartureEvidenceDeps, type DepartureRepo } from './uat-departure-evidence.js';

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
    timer = setTimeout(() => reject(new Error(`the forge reads did not answer within ${Math.round(ms / 1000)} s`)), ms);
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
      return await withDeadline(resumeMemberStates(current, repos), PROMOTE_MEMBER_READ_DEADLINE_MS);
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
  const polyrepo = projectConfig?.workspace?.type === 'polyrepo';
  const readyIds = polyrepo
    ? withDeadline(listReadyIssuesForProject(root), PROMOTE_MEMBER_READ_DEADLINE_MS)
      .then((ready) => new Set(ready.map((issue) => issue.issueId.toUpperCase())))
    : null;
  // Read once for every member below; a rejection is handled there.
  readyIds?.catch(() => {});
  const memberStates = new Map<string, MemberState>();
  await Promise.all(current.members.map(async (member) => {
    const issueId = member.issueId.toUpperCase();
    try {
      const gate = await withDeadline(evaluateIssueMergeGate(issueId), PROMOTE_MEMBER_READ_DEADLINE_MS);
      if (!gate.ready) {
        memberStates.set(issueId, { eligible: false, reason: `is not ready to merge: ${gate.reason ?? 'the merge gate gave no reason'}` });
        return;
      }
      // PAN-5786: and only at the heads its review approved.
      const moved = polyrepo ? await memberReviewedHeadsRefusal(member) : null;
      memberStates.set(issueId, readyIds && !(await readyIds).has(issueId)
        ? { eligible: false, reason: 'is not ready to merge: one of its member-repo PRs or MRs is not ready' }
        : moved ? { eligible: false, reason: moved } : { eligible: true });
    } catch (error) {
      memberStates.set(issueId, unreadable(error));
    }
  }));
  return memberStates;
}

/**
 * PAN-5995: the gate for a partially promoted generation. A member is cleared
 * when, in every repo still pending, its PR or MR is open, has no changes
 * requested, and is at the head the generation bundled. A member that only
 * contributed to landed repos is cleared: its work already merged there.
 * GitLab listings carry no review state, so "changes requested" is judged on
 * GitHub only, as the train-off departure evidence does.
 */
export async function resumeMemberStates(
  gen: UatGeneration,
  repos: readonly DepartureRepo[],
  deps?: DepartureEvidenceDeps,
  reviewedHeadsRefusal: typeof memberReviewedHeadsRefusal = memberReviewedHeadsRefusal,
): Promise<Map<string, MemberState>> {
  const pendingKeys = new Set((gen.repos ?? []).filter((r) => !r.promotedAt).map((r) => r.repoKey));
  const byKey = new Map(repos.map((r) => [r.repoKey, r]));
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
      const pendingContributions = (member.repos ?? []).filter((r) => pendingKeys.has(r.repoKey));
      for (const contribution of pendingContributions) {
        const key = contribution.repoKey;
        const repo = byKey.get(key);
        const review = repo ? await openReviewFor(repo, contribution.branch, deps) : undefined;
        const why = review === undefined ? `${key} is not a configured member repo`
          : review === 'unknown' ? `its PR in ${key} is missing from a truncated listing, so it cannot be confirmed open`
            : review === null ? `its PR or MR in ${key} is no longer open`
              : review.changesRequested ? `its PR in ${key} had changes requested`
                : review.headSha && !sameCommit(review.headSha, contribution.headSha)
                  ? `its branch in ${key} moved since the batch was assembled`
                  : null;
        if (why) { refuse(why); refused = true; break; }
      }
      // PAN-5786: work still to land lands only at the heads its review approved.
      const moved = !refused && pendingContributions.length > 0 ? await reviewedHeadsRefusal(member) : null;
      if (moved) refuse(moved);
      else if (!refused) states.set(issueId, { eligible: true });
    } catch (error) {
      states.set(issueId, unreadable(error));
    }
  }
  return states;
}
