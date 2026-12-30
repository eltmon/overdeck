import { exec } from 'node:child_process';
import { promisify } from 'node:util';

import { resolveProjectFromIssueSync } from '../projects.js';
import { localMergeVerdict } from '../overdeck/derived-local-review.js';
import { issueStaysLocal } from '../projects/stays-local.js';
import { listPullRequestsForHead } from '../github-app.js';
import { appCoversRepo } from '../github-app-installations.js';
import type { ListBranchPullRequests } from '../github-pr-lookup.js';
import { runGh } from '../github-quota/run-gh.js';
import { codeRepositoryFor } from '../lifecycle/code-repository.js';
import { getMergeSet } from '../merge-set.js';
import { ownRepositoryRows } from '../pr-head-repository.js';
import { resolveGitHubIssue } from '../tracker-utils.js';
import { hasRegisteredMembers, reviewBranchFor } from '../workspace-manager/issue-members.js';
import { assessMergeCompleteness, hasPositiveMergedEvidence, verifyEveryMemberPr } from './merge-completeness.js';

const execAsync = promisify(exec);

/**
 * One repo's positive merge evidence from a polyrepo batch promotion
 * (PAN-3093): a real merge commit, in a real git repo, against the branch that
 * repo actually targets.
 */
export interface VerifiedMergedRepo {
  repoKey: string;
  /** Absolute path to that member repo's git root — NOT the wrapper. */
  repoPath: string;
  /** The merge commit published to `targetBranch`. */
  mergeSha: string;
  /** The branch it was published to; often but not always `main`. */
  targetBranch: string;
}

export interface PostMergeLifecycleOptions {
  allowVerifiedNoPrMerge?: boolean;
  verifiedMergedRef?: string;
  /**
   * Per-repo merge evidence for a batch promotion that spans several repos.
   * The single-ref `verifiedMergedRef` cannot express this: its ancestry check
   * runs one `git merge-base` against `origin/main` in the PROJECT path, which
   * for a polyrepo project is a wrapper with no git repo, and the repos may
   * target branches other than main.
   */
  verifiedMergedRepos?: readonly VerifiedMergedRepo[];
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

/**
 * Positive ancestry results for a (repo, merge, target) tuple.
 *
 * A batch promotion fans the SAME generation-wide evidence out to every member,
 * so an N-member batch across R repos ran N x R identical `git merge-base`
 * processes, N of them concurrently. Only positives are cached: once a commit is
 * an ancestor of a branch it stays one, whereas a negative can become positive
 * as soon as the merge lands, so caching that would be wrong.
 */
const provenAncestry = new Set<string>();
/** Bound the set so a long-lived server cannot accumulate entries forever. */
const PROVEN_ANCESTRY_LIMIT = 512;

/**
 * Checks currently running, so concurrent callers share one process.
 *
 * The cache alone is not enough: every member's lifecycle consults it BEFORE
 * any first check has settled, so all of them miss and each spawns the same
 * `git merge-base`. A 100-member, 3-repo generation still meant ~300 duplicate
 * checks and ~100 concurrent processes per repo. Coalescing on the in-flight
 * promise collapses that to one process per distinct tuple.
 */
const inFlightAncestry = new Map<string, Promise<boolean>>();

async function mergeIsAncestorOfTarget(evidence: VerifiedMergedRepo): Promise<boolean> {
  const key = `${evidence.repoPath}|${evidence.mergeSha}|${evidence.targetBranch}`;
  if (provenAncestry.has(key)) return true;

  const running = inFlightAncestry.get(key);
  if (running) return running;

  const check = (async () => {
    try {
      await execAsync(
        `git merge-base --is-ancestor ${shellQuote(evidence.mergeSha)} ${shellQuote(`origin/${evidence.targetBranch}`)}`,
        { cwd: evidence.repoPath },
      );
    } catch {
      return false;
    }
    // Only successes are retained: an ancestor stays an ancestor, whereas a
    // negative becomes positive the moment the merge lands.
    if (provenAncestry.size >= PROVEN_ANCESTRY_LIMIT) provenAncestry.clear();
    provenAncestry.add(key);
    return true;
  })();

  inFlightAncestry.set(key, check);
  try {
    return await check;
  } finally {
    inFlightAncestry.delete(key);
  }
}

async function requireCompletePolyrepoMerge(
  issueId: string,
  mergedResult: { merged: true; reason: string },
): Promise<{ merged: boolean; reason: string }> {
  try {
    const mergeSet = getMergeSet(issueId);
    if (!mergeSet || mergeSet.repos.length <= 1) return mergedResult;

    const completeness = await assessMergeCompleteness(issueId);
    if (!completeness.complete) {
      return {
        merged: false,
        reason: `sibling repo(s) unmerged: ${completeness.summary}`,
      };
    }
    return mergedResult;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { merged: false, reason: `sibling repo merge state is unverifiable: ${message}` };
  }
}

/**
 * PAN-5851: an open PR on the branch beside its merged one is a follow-up
 * still owed a review — unless its head is the merged PR's head, which means
 * it carries nothing the merge did not already land.
 */
function openFollowUpPr(
  prs: ReadonlyArray<{ number: number; open: boolean; headSha?: string | null }>,
  mergedHeadSha: string | null | undefined,
): number | undefined {
  return prs.find((pr) => pr.open && !(pr.headSha && mergedHeadSha && pr.headSha === mergedHeadSha))?.number;
}

/**
 * The merge verdict for an issue branch. `merged` alone is the lifecycle
 * answer. `followUpPr` is set beside a merged verdict when the same branch also
 * carries an open follow-up PR (PAN-5851); only the dispatch guard reads it.
 */
export interface MergeVerdict {
  merged: boolean;
  reason: string;
  followUpPr?: number;
  /** PAN-5868: the forge read failed, so `merged: false` says nothing about the PR. */
  unreadable?: true;
}

export async function verifyMergedBeforeLifecycle(
  issueId: string,
  projectPath: string,
  sourceBranch?: string,
  options?: Pick<PostMergeLifecycleOptions, 'allowVerifiedNoPrMerge' | 'verifiedMergedRef' | 'verifiedMergedRepos'> & { listPullRequests?: ListBranchPullRequests },
): Promise<MergeVerdict> {
  // PAN-6944: a spanning issue merges only when every member's own PR is proven
  // merged. Nothing below (batch evidence, a verified ref against the home's
  // main, a caller-verified no-PR merge, the home PR) can stand in for that.
  try {
    if (hasRegisteredMembers(issueId)) {
      const verdict = await verifyEveryMemberPr(issueId);
      return { merged: verdict.merged, reason: verdict.reason, ...(verdict.unreadable ? { unreadable: true as const } : {}) };
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { merged: false, reason: `Member merge state of ${issueId} is unverifiable: ${message}`, unreadable: true };
  }

  // PAN-1531: GitHub PR state remains the authoritative merge oracle. A caller-
  // supplied merged ref is only accepted when git proves it is reachable from main.
  const branchName = sourceBranch?.trim() || `feature/${issueId.toLowerCase()}`;

  // PAN-8021: an issue merged on this computer has a record of it, and git says whether the commit is still in the target.
  // The record also stands when the project's policy changed since, until its branch goes on.
  const local = await localMergeVerdict(issueId);
  if (local.merged || issueStaysLocal(issueId)) return local;

  // Batch promotion across several repos proves itself directly: each repo's
  // merge commit must be an ancestor of the branch it was published to, checked
  // inside that repo. This runs before the GitHub PR oracle because the
  // per-feature PRs of a polyrepo batch are not what landed — the uat branch
  // was — and because non-GitHub members are rejected outright below.
  const verifiedRepos = options?.verifiedMergedRepos ?? [];
  if (verifiedRepos.length > 0) {
    const unproven: string[] = [];
    for (const evidence of verifiedRepos) {
      if (!/^[0-9a-f]{7,40}$/i.test(evidence.mergeSha)) {
        unproven.push(`${evidence.repoKey} (no merge sha recorded)`);
        continue;
      }
      if (!(await mergeIsAncestorOfTarget(evidence))) {
        unproven.push(`${evidence.repoKey}@${evidence.mergeSha.slice(0, 9)} not on origin/${evidence.targetBranch}`);
      }
    }
    if (unproven.length === 0) {
      return {
        merged: true,
        reason: `batch promotion verified in ${verifiedRepos.length} repo(s): ${verifiedRepos.map((r: VerifiedMergedRepo) => r.repoKey).join(', ')}`,
      };
    }
    return { merged: false, reason: `batch promotion unverified: ${unproven.join('; ')}` };
  }

  const ghResolved = resolveGitHubIssue(issueId);
  const code = codeRepositoryFor({ issueId, ...(ghResolved.isGitHub ? { github: ghResolved } : {}) });
  if (!code) {
    try {
      const completeness = await assessMergeCompleteness(issueId);
      const mergedRepos = completeness.repos.filter((repo) => repo.state === 'merged');
      if (completeness.complete && hasPositiveMergedEvidence(completeness.repos)) {
        return {
          merged: true,
          reason: `Forge confirms merge complete for ${mergedRepos.map((repo) => repo.repoKey).join(', ')}`,
        };
      }
      return { merged: false, reason: completeness.summary };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { merged: false, reason: `Non-GitHub merge state is unverifiable: ${message}` };
    }
  }

  const { owner, repo } = code;
  try {
    const given = options?.listPullRequests;
    if (given || await appCoversRepo(owner, repo)) {
      const prs = await (given ? given(owner, repo, branchName) : listPullRequestsForHead(owner, repo, branchName, 'all'));
      const mergedPr = prs.find((pr) => pr.merged === true || pr.mergedAt != null);
      if (mergedPr) {
        const followUpPr = openFollowUpPr(
          prs.map((pr) => ({ number: pr.number, open: pr.state === 'open' && !pr.merged, headSha: pr.headSha })),
          mergedPr.headSha,
        );
        const verdict = await requireCompletePolyrepoMerge(issueId, {
          merged: true,
          reason: `GitHub PR #${mergedPr.number} is merged`,
        });
        return followUpPr === undefined ? verdict : { ...verdict, followUpPr };
      }

      const verifiedMergedRef = options?.verifiedMergedRef?.trim();
      if (verifiedMergedRef) {
        try {
          await execAsync(`git merge-base --is-ancestor ${shellQuote(verifiedMergedRef)} origin/main`, { cwd: projectPath });
          return { merged: true, reason: `${verifiedMergedRef} is an ancestor of origin/main` };
        } catch {
          // Fall through to the normal PR/no-PR refusal.
        }
      }

      if (prs.length === 0) {
        if (options?.allowVerifiedNoPrMerge) {
          return { merged: true, reason: `No PR found for ${branchName}; accepting caller-verified non-PR merge` };
        }
        return { merged: false, reason: `No PR found for ${branchName}; refusing to infer merge from branch state alone` };
      }
      return { merged: false, reason: `GitHub PR for ${branchName} is open and not merged` };
    }

    const { stdout } = await runGh(
      ['pr', 'list', '--repo', `${owner}/${repo}`, '--state', 'all', '--head', branchName, '--json', 'number,state,mergedAt,headRefOid,isCrossRepository', '--limit', '100'],
      { caller: 'merge', cwd: projectPath, timeout: 0 },
    );
    const prs = ownRepositoryRows(JSON.parse(stdout || '[]') as Array<{ number: number; state: 'open' | 'closed' | 'MERGED'; mergedAt: string | null; headRefOid?: string; isCrossRepository?: boolean }>);
    const mergedPr = prs.find((pr) => (pr.state === 'closed' || pr.state === 'MERGED') && pr.mergedAt != null);
    if (mergedPr) {
      const followUpPr = openFollowUpPr(
        prs.map((pr) => ({ number: pr.number, open: String(pr.state).toUpperCase() === 'OPEN', headSha: pr.headRefOid })),
        mergedPr.headRefOid,
      );
      const verdict = await requireCompletePolyrepoMerge(issueId, {
        merged: true,
        reason: `GitHub PR #${mergedPr.number} is merged`,
      });
      return followUpPr === undefined ? verdict : { ...verdict, followUpPr };
    }

    const verifiedMergedRef = options?.verifiedMergedRef?.trim();
    if (verifiedMergedRef) {
      try {
        await execAsync(`git merge-base --is-ancestor ${shellQuote(verifiedMergedRef)} origin/main`, { cwd: projectPath });
        return { merged: true, reason: `${verifiedMergedRef} is an ancestor of origin/main` };
      } catch {
        // Fall through to the normal PR/no-PR refusal.
      }
    }

    if (prs.length === 0) {
      if (options?.allowVerifiedNoPrMerge) {
        return { merged: true, reason: `No PR found for ${branchName}; accepting caller-verified non-PR merge` };
      }
      return { merged: false, reason: `No PR found for ${branchName}; refusing to infer merge from branch state alone` };
    }
    return { merged: false, reason: `GitHub PR for ${branchName} is open and not merged` };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message.slice(0, 200) : 'unknown';
    return { merged: false, reason: `Unable to verify merge state for ${branchName} via GitHub PR API: ${message}`, unreadable: true };
  }
}

export interface SkipDispatchAsMergedDeps {
  resolveProject?: (issueId: string) => { projectPath: string } | null;
  verifyMerged?: (
    issueId: string,
    projectPath: string,
    sourceBranch?: string,
    options?: { listPullRequests?: ListBranchPullRequests },
  ) => Promise<MergeVerdict>;
  /** PAN-7497: the pull requests of a branch, shared with the steps that follow. */
  listPullRequests?: ListBranchPullRequests;
}

/**
 * GitHub-authoritative pre-dispatch guard. Returns `skip: true` only when we can
 * positively confirm the PR is already merged. Any failure to resolve the project
 * or read PR state fails open (`skip: false`) so a transient GitHub hiccup never
 * blocks a legitimate dispatch.
 *
 * PAN-5851: a merged PR does not end the branch. When the feature branch also
 * carries an open follow-up PR, that PR is what the dispatch is for, so the
 * guard does not skip. The same listing answers both questions.
 */
export async function shouldSkipDispatchAsMerged(
  issueId: string,
  deps: SkipDispatchAsMergedDeps = {},
): Promise<{ skip: boolean; reason: string; followUpPr?: number; unreadable?: true }> {
  // PAN-8021: no pull request can say it, and a review is asked for only while the local branch has something new.
  if (issueStaysLocal(issueId)) return { skip: false, reason: `${issueId} stays on this computer` };
  try {
    const resolveProject = deps.resolveProject ?? resolveProjectFromIssueSync;
    const project = resolveProject(issueId);
    if (!project) {
      return { skip: false, reason: `Project unresolved for ${issueId}` };
    }

    // PAN-7222: a dispatch works on the branch under review. After the first PR merged that can be a follow-up's.
    const branch = reviewBranchFor(issueId);
    const verifyMerged = deps.verifyMerged ?? verifyMergedBeforeLifecycle;
    const result = await verifyMerged(issueId, project.projectPath, branch, ...(deps.listPullRequests ? [{ listPullRequests: deps.listPullRequests }] : []));
    if (result.merged && result.followUpPr !== undefined) {
      return {
        skip: false,
        reason: `${result.reason}, but follow-up PR #${result.followUpPr} on ${branch} is open`,
        followUpPr: result.followUpPr,
      };
    }
    return { skip: result.merged, reason: result.reason, ...(result.unreadable ? { unreadable: true as const } : {}) };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return { skip: false, reason: `Merged-PR guard error: ${message}`, unreadable: true };
  }
}
