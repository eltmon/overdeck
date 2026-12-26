/**
 * Polyrepo merge-set members — the door's member preflight, in one place.
 *
 * PAN-6070: the merge door (`merge-ops.ts` `triggerMerge`) and the automatic
 * merge-set gate must judge exactly the same member repos, so the preflight
 * that decides which members still merge lives here and both call it.
 *
 * `resolveMergeSetMembers` reads the forge and git on every call (PAN-3917):
 * nothing stores a verdict. It returns the merge set with discovered artifact
 * URLs and landed states applied, but never writes it — the caller decides
 * whether to `upsertMergeSet`.
 *
 * This module imports only `src/lib/**` (plus `merge-target.ts` and
 * `polyrepo-member-update.ts` if it ever needs them), so the door helpers and
 * `services/merge-set-gate.ts` can both import it without an import cycle.
 */
import { createHash } from 'node:crypto';
import { assessRepoMergeCompleteness, type MergeCompletenessRepoResult } from '../../../../lib/cloister/merge-completeness.js';
import { getForgeAdapter } from '../../../../lib/forge.js';
import { ensureMergeSetForIssue, withRepoState, type MergeSet, type MergeSetRepoState } from '../../../../lib/merge-set.js';
import { resolveIssueMembers } from '../../../../lib/workspace-manager/issue-members.js';

export interface MergeSetMembers {
  /** The merge set with discovered artifact URLs and landed states applied (NOT upserted). */
  mergeSet: MergeSet;
  /** Repo keys already merged, or with no changes to merge. */
  alreadyLanded: ReadonlySet<string>;
  /** Members still to merge: not landed and with an artifact; sorted by mergeOrder. */
  activeRepos: MergeSetRepoState[];
  /** Reasons a required repo blocks the set. */
  blockers: string[];
}

export interface MergeSetMembersDeps {
  ensureMergeSet?: (issueId: string) => MergeSet | null;
  discoverArtifact?: (repo: MergeSetRepoState) => Promise<{ url?: string; id?: string } | null>;
  assess?: (repo: MergeSetRepoState) => Promise<MergeCompletenessRepoResult>;
}

const defaultDiscoverArtifact = (repo: MergeSetRepoState) =>
  getForgeAdapter(repo.forge).discoverArtifact({ sourceBranch: repo.sourceBranch, cwd: repo.repoPath });

/**
 * Which members of the issue's merge set still need merging, asked of the
 * forge and git now. Only a required repo with no review artifact can block
 * the set; one that HAS an artifact is simply not merged yet.
 */
export async function resolveMergeSetMembers(
  issueId: string,
  deps: MergeSetMembersDeps = {},
): Promise<MergeSetMembers | { missing: string }> {
  const ensureMergeSet = deps.ensureMergeSet ?? ensureMergeSetForIssue;
  const discoverArtifact = deps.discoverArtifact ?? defaultDiscoverArtifact;
  // PAN-5963: ensure adds configured repos the stored set lacks.
  let mergeSet = ensureMergeSet(issueId);
  if (!mergeSet) return { missing: `No merge set found for ${issueId}` };

  const blockers: string[] = [];
  const alreadyLanded = new Set<string>();
  // PAN-6944: every member of a spanning issue lands only through its own
  // merged PR; "no changes" is never a landing, and a member with no row blocks.
  // The stored set's layout comes from the host membership record (`getMergeSet`).
  const spanning = mergeSet.layout === 'members';
  const assess = deps.assess ?? ((repo: MergeSetRepoState) => assessRepoMergeCompleteness(repo, issueId, spanning));
  if (spanning) {
    const rowKeys = new Set(mergeSet.repos.map(repo => repo.repoKey));
    for (const member of resolveIssueMembers(issueId) ?? []) {
      if (!rowKeys.has(member.key)) blockers.push(`${member.key} is a member project of ${issueId} but has no row in its merge set`);
    }
  }
  for (const repo of mergeSet.repos.filter(candidate => spanning || candidate.required)) {
    if (!repo.artifactUrl) {
      let discovered: { url?: string; id?: string } | null = null;
      try {
        discovered = await discoverArtifact(repo);
      } catch (discoverErr) {
        blockers.push(`${repo.repoKey} artifact discovery is unverifiable: ${(discoverErr as { message?: string } | null)?.message ?? String(discoverErr)}`);
        continue;
      }
      if (discovered?.url) {
        mergeSet = withRepoState(mergeSet, repo.repoKey, { artifactUrl: discovered.url, artifactId: discovered.id });
        continue;
      }
    }
    const assessed = await assess(repo);
    if (assessed.state === 'merged' || (assessed.state === 'no-changes' && !spanning)) {
      alreadyLanded.add(repo.repoKey);
      mergeSet = withRepoState(mergeSet, repo.repoKey, assessed.state === 'merged'
        ? { repoMerge: 'merged', ...(assessed.artifactUrl ? { artifactUrl: assessed.artifactUrl, artifactId: assessed.artifactId } : {}) }
        : { repoMerge: 'skipped' });
    } else if (!repo.artifactUrl) {
      blockers.push(assessed.reason);
    }
  }

  const activeRepos = mergeSet.repos
    .filter(repo => !alreadyLanded.has(repo.repoKey) && !!repo.artifactUrl)
    .sort((a, b) => a.mergeOrder - b.mergeOrder);
  return { mergeSet, alreadyLanded, activeRepos, blockers };
}

/** PAN-6070: the merge-set head, sha1(anchor) as 40 lowercase hex. A leaf here so the door helpers and the gate share it without a cycle. */
export function mergeSetHead(anchor: string): string {
  return createHash('sha1').update(anchor).digest('hex');
}

/**
 * PAN-6070 review: the merge set's stable artifact, the identity of its
 * auto-merge row (`pr_url`): the first member by `mergeOrder` that has an
 * artifact, landed or not. It does not move when a member lands, so a set that
 * failed halfway (one member merged, the next failed) keeps its row's identity
 * and stays failed until a new review changes the merge-set head.
 */
export function mergeSetPrimaryArtifact(mergeSet: MergeSet): { url: string | null; forge: MergeSetRepoState['forge'] | null } {
  const primary = mergeSet.repos.filter(repo => !!repo.artifactUrl).sort((a, b) => a.mergeOrder - b.mergeOrder)[0];
  return { url: primary?.artifactUrl ?? null, forge: primary?.forge ?? null };
}

/** PAN-6070: the refusal when the merge-set head is not the one an automatic merge was scheduled at. */
export function mergeSetHeadChanged(current: string | null, scheduled: string): string {
  return `Cannot merge automatically: the review approval changed since the auto-merge was scheduled (merge-set head ${current ? current.slice(0, 8) : 'none'}, scheduled ${scheduled.slice(0, 8)})`;
}

/** Repo keys the review approved that the merge set does not include (PAN-5963). */
export function unknownReviewedRepos(
  reviewed: { heads: Record<string, string> } | { refusal: string },
  mergeSet: MergeSet,
): string[] {
  if (!('heads' in reviewed)) return [];
  const setRepoKeys = new Set(mergeSet.repos.map(repo => repo.repoKey));
  return Object.keys(reviewed.heads).filter(repoKey => !setRepoKeys.has(repoKey));
}
