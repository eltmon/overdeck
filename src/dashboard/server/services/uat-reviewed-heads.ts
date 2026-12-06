/**
 * PAN-5786: a UAT batch lands each polyrepo member only at the heads its
 * review approved, the same record the per-issue merge route reads
 * (`reviewedHeadsForMerge`, `reviewedHeadFor`), and never falls back to the
 * pushed branch.
 *
 * - Build: {@link pinReadySetToReviewedHeads} drops a member from the polyrepo
 *   ready set when its review record refuses or a repo's pushed branch is not
 *   its reviewed head, and pins every other contribution to its reviewed head,
 *   which assembly then merges by SHA. A dropped member returns to the ready
 *   set once a new review records its heads, which rebuilds the batch.
 * - Promote: {@link memberReviewedHeadsRefusal} compares each repo head the
 *   batch merged (`uat_generation_member_repos.head_sha`) with the reviewed
 *   head. A member that moved refuses the promote through the existing
 *   `member-not-ready` path, and the reconciler rebuilds the batch without it.
 */
import { createHash } from 'node:crypto';

import { emitActivityEntryOnce } from '../../../lib/activity-logger.js';
import { reviewedHeadsForMerge } from '../../../lib/cloister/reviewed-heads-record.js';
import { reviewedHeadFor, type ProvenReviewedHeads } from '../../../lib/cloister/reviewed-heads.js';
import { buildUatGenerationGitDeps, featureNamespaceOf } from '../../../lib/cloister/uat-generation-deps.js';
import type { ReadyFeature } from '../../../lib/cloister/uat-generation-engine.js';
import type { PolyrepoRepoContribution } from '../../../lib/flywheel-merge-order.js';
import type { UatGenerationMember } from '../../../lib/overdeck/merge-sync.js';

export interface UatReviewedHeadsDeps {
  reviewedHeads: (issueId: string) => Promise<ProvenReviewedHeads | { refusal: string }>;
  /** The pushed head of one contribution's branch (`origin/<branch>`); throws when it cannot be read. */
  pushedHead: (contribution: PolyrepoRepoContribution) => Promise<string>;
}

const defaultDeps: UatReviewedHeadsDeps = {
  reviewedHeads: reviewedHeadsForMerge,
  pushedHead: async (contribution) => {
    const git = buildUatGenerationGitDeps(contribution.repoPath, {
      targetBranch: contribution.targetBranch,
      // The same configured namespace assembly uses.
      featureBranchPrefix: featureNamespaceOf(contribution.branch),
    });
    return git.branchHeadSha(contribution.branch);
  },
};

const short = (sha: string | null | undefined) => (sha ? sha.slice(0, 12) : 'an unreadable head');
const sameSha = (a: string | null | undefined, b: string) => Boolean(a) && a!.trim().toLowerCase() === b.trim().toLowerCase();

/** `needs re-review: …` for a refusal from the record, without its "Cannot merge:" lead. */
function needsReReview(refusal: string): string {
  return `needs re-review: ${refusal.replace(/^Cannot merge: /, '')}`;
}

/**
 * The polyrepo ready set with every contribution pinned to its reviewed head.
 * A feature whose record refuses, or one of whose repos' pushed branch is not
 * the reviewed head, is left out and reported through `onDropped`. A pushed
 * head that cannot be read throws, so the reconciler skips the tick: an outage
 * must never look like members that moved, which would shrink the ready set
 * and invalidate the live batch.
 */
export async function pinReadySetToReviewedHeads(
  features: readonly ReadyFeature[],
  onDropped: (issueId: string, reason: string) => void,
  deps: UatReviewedHeadsDeps = defaultDeps,
): Promise<ReadyFeature[]> {
  const kept: ReadyFeature[] = [];
  for (const feature of features) {
    const reviewed = await deps.reviewedHeads(feature.issueId);
    if ('refusal' in reviewed) {
      onDropped(feature.issueId, needsReReview(reviewed.refusal));
      continue;
    }
    const pinned: PolyrepoRepoContribution[] = [];
    let dropped: string | null = null;
    for (const contribution of feature.repoContributions ?? []) {
      const recorded = reviewedHeadFor(reviewed.heads, contribution.repoKey, feature.issueId);
      if ('refusal' in recorded) {
        dropped = needsReReview(recorded.refusal);
        break;
      }
      const pushed = await deps.pushedHead(contribution).catch((error: unknown) => {
        throw new Error(`[uat-train] ${feature.issueId}: the pushed head of ${contribution.repoKey} could not be read (${error instanceof Error ? error.message : String(error)})`);
      });
      if (!pushed?.trim()) throw new Error(`[uat-train] ${feature.issueId}: the pushed head of ${contribution.repoKey} could not be read`);
      if (!sameSha(pushed, recorded.head)) {
        dropped = `needs re-review: ${contribution.repoKey} moved after approval (pushed ${short(pushed)}, reviewed ${short(recorded.head)})`;
        break;
      }
      pinned.push({ ...contribution, reviewedSha: recorded.head });
    }
    if (dropped || pinned.length === 0) {
      onDropped(feature.issueId, dropped ?? 'needs re-review: it contributes to no member repo');
      continue;
    }
    kept.push({ ...feature, repoContributions: pinned });
  }
  return kept;
}

/**
 * Assembly takes only features whose every contribution is pinned to a
 * reviewed head. The ready set pins them all, so this only fails closed if a
 * feature reached assembly by another path: it is left out, never merged at
 * its branch head.
 */
export function keepPinnedFeatures(features: readonly ReadyFeature[], onDropped: (issueId: string, reason: string) => void): ReadyFeature[] {
  return features.filter((feature) => {
    const pinned = (feature.repoContributions ?? []).length > 0 && (feature.repoContributions ?? []).every((c) => c.reviewedSha);
    if (!pinned) onDropped(feature.issueId, 'needs re-review: it reached the batch without a reviewed head for every repo');
    return pinned;
  });
}

/**
 * Why a polyrepo batch member may not be promoted at the heads the batch
 * merged, or null when every repo it merged is at its reviewed head.
 */
export async function memberReviewedHeadsRefusal(
  member: Pick<UatGenerationMember, 'issueId' | 'repos'>,
  deps: Pick<UatReviewedHeadsDeps, 'reviewedHeads'> = defaultDeps,
): Promise<string | null> {
  const repos = member.repos ?? [];
  if (repos.length === 0) return 'needs re-review: the batch recorded no repo head for it';
  const reviewed = await deps.reviewedHeads(member.issueId);
  if ('refusal' in reviewed) return needsReReview(reviewed.refusal);
  for (const repo of repos) {
    const recorded = reviewedHeadFor(reviewed.heads, repo.repoKey, member.issueId);
    if ('refusal' in recorded) return needsReReview(recorded.refusal);
    if (!sameSha(repo.headSha, recorded.head)) {
      return `needs re-review: ${repo.repoKey} moved after approval (the batch merged ${short(repo.headSha)}, the review approved ${short(recorded.head)})`;
    }
  }
  return null;
}

/** The reason each member was last logged as left out, so the log says it once per change. */
const loggedDrops = new Map<string, string>();

/**
 * Report a member dropped from the ready set: the reconciler log when its
 * reason changes, and the activity feed once per member and reason.
 */
export function reportDroppedMember(issueId: string, reason: string): void {
  if (loggedDrops.get(issueId) !== reason) {
    loggedDrops.set(issueId, reason);
    console.log(`[uat-train] ${issueId} left out of the polyrepo batch: ${reason}`);
  }
  void emitActivityEntryOnce({
    id: `uat-reviewed-heads:${issueId}:${createHash('sha1').update(reason).digest('hex').slice(0, 12)}`,
    source: 'cloister',
    level: 'warn',
    issueId,
    message: `${issueId} left out of the UAT batch: ${reason}`,
  }).catch(() => undefined);
}
