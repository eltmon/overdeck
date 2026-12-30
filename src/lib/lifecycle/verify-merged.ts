import { exec } from 'child_process';
import { promisify } from 'util';
import { stepOk, stepSkipped, stepFailed, type LifecycleContext, type StepResult } from './types.js';
import { getForgeAdapter } from '../forge.js';
import { commitsNotInLocalTarget, localLanding } from '../overdeck/derived-local-review.js';
import { resolveProjectReposForIssue } from '../project-repos.js';
import { BRANCH_ABSENT_MERGE_ERROR } from './dod.js';
import { isReviewFreeBookkeepingPath } from '../cloister/bookkeeping-paths.js';
import { runGh } from '../github-quota/run-gh.js';
import type { IssuePrEndpointResponse } from '../overdeck/pull-requests.js';
import { hasRegisteredMembers } from '../workspace-manager/issue-members.js';
import { verifyEveryMemberPr } from '../cloister/merge-completeness.js';
import { fetchAgain } from '../git/fetch-again.js';

const execAsync = promisify(exec);

const stateOf = (json: unknown): string => (json as { state: string }).state;

/**
 * Bound on each network git call (`ls-remote`, `fetch`) so a hung remote fails
 * the check closed instead of holding the caller (PAN-5959: the closed-issue
 * reaper waits on this check before it releases a stack).
 */
const GIT_REMOTE_TIMEOUT_MS = 30_000;
/** Bound on the local git calls added for PAN-5979. */
const GIT_LOCAL_TIMEOUT_MS = 30_000;

export interface MergeVerificationRoot {
  repoKey: string;
  dir: string;
  sourceBranch: string;
  targetBranch: string;
  forge: 'github' | 'gitlab';
  comparison?: TargetComparison;
  /**
   * The forge's merged PR for this root's source branch (PAN-5959). The
   * squash-merge check judges the branch tips against its head instead of
   * looking a PR up, so it works without `ctx.github`. Base, merge commit and
   * fork fields are checked by {@link mergedIntoTargetRefusal} (PAN-5979).
   */
  mergedPr?: MergedPrFacts;
  /**
   * PAN-5979: set on every root in `requireBranchCovered` mode. A merged PR
   * must be from this repository, based on the target and have its merge
   * commit on the target; the post-merge delta allowance narrows to
   * review-free bookkeeping; merge commits after the PR head are examined.
   */
  requireBranchCovered?: boolean;
}

/** What the merged check needs from a merged GitHub PR. */
export interface MergedPrFacts {
  number?: number;
  headRefOid: string;
  baseRefName?: string | null;
  mergeCommitOid?: string | null;
  isCrossRepository?: boolean | null;
}

/** `gh` returns `mergeCommit` as `{ oid }` (or, from some callers, the bare sha). */
export function mergeCommitOidOf(mergeCommit: unknown): string | null {
  if (typeof mergeCommit === 'string') return mergeCommit || null;
  if (mergeCommit && typeof mergeCommit === 'object') {
    const oid = (mergeCommit as { oid?: unknown }).oid;
    return typeof oid === 'string' && oid.length > 0 ? oid : null;
  }
  return null;
}

export interface VerifyBranchMergedOptions {
  /**
   * PAN-5959: a merged PR alone is not enough; every repo's `feature/<id>` tip
   * (local and remote) must also be covered by the merge, as
   * `judgePostMergeDelta` decides. The closed-issue reaper sets this because
   * it force-removes the worktree and deletes both branches. No strike-branch
   * fallback: the reaper deletes the feature branch, so that is what must be
   * covered.
   */
  requireBranchCovered?: boolean;
  /** The issue's pull request, when the caller has just read it (PAN-7465). */
  readPullRequest?: (issueId: string) => Promise<IssuePrEndpointResponse>;
}

/** The ref the merged check compares against, and why when it is not origin/<target>. */
export type TargetComparison =
  | { ref: string; note?: string }
  | { ref: null; error: string };

function fetchFailureReason(err: unknown): string {
  const e = err as { stderr?: unknown; message?: unknown } | null | undefined;
  for (const candidate of [e?.stderr, e?.message, err]) {
    const text = typeof candidate === 'string' ? candidate : candidate == null ? '' : String(candidate);
    const line = text.split('\n').map((l) => l.trim()).find((l) => l.length > 0);
    if (line) return line.slice(0, 200);
  }
  return String(err).slice(0, 200);
}

async function refResolves(dir: string, ref: string): Promise<boolean> {
  try {
    await execAsync(`git rev-parse --verify --quiet ${ref}^{commit}`, { cwd: dir, encoding: 'utf-8' });
    return true;
  } catch {
    return false;
  }
}

export async function resolveTargetComparison(dir: string, targetBranch: string): Promise<TargetComparison> {
  try {
    await fetchAgain(() => execAsync(
      `git fetch origin +refs/heads/${targetBranch}:refs/remotes/origin/${targetBranch}`,
      { cwd: dir, encoding: 'utf-8', timeout: GIT_REMOTE_TIMEOUT_MS },
    ));
    return { ref: `origin/${targetBranch}` };
  } catch (err) {
    const reason = fetchFailureReason(err);
    if (await refResolves(dir, `refs/remotes/origin/${targetBranch}`)) {
      return {
        ref: `origin/${targetBranch}`,
        note: `Checked against the last-fetched origin/${targetBranch} because git fetch origin ${targetBranch} failed: ${reason}`,
      };
    }
    if (await refResolves(dir, `refs/heads/${targetBranch}`)) {
      return { ref: targetBranch, note: `Checked against local ${targetBranch} because git fetch origin ${targetBranch} failed: ${reason}` };
    }
    return { ref: null, error: `Cannot verify merge: git fetch origin ${targetBranch} failed (${reason}) and neither origin/${targetBranch} nor a local ${targetBranch} branch exists` };
  }
}

function withComparisonNote(result: StepResult | null, note: string | undefined): StepResult | null {
  if (!result || !note) return result;
  if (result.success || result.skipped) {
    return { ...result, details: [...(result.details ?? []), note] };
  }
  return { ...result, error: `${result.error} (${note})` };
}

async function verifyRootConventionBranches(ctx: LifecycleContext, root: MergeVerificationRoot, issueLower: string): Promise<StepResult | null> {
  const comparison = root.comparison ?? await resolveTargetComparison(root.dir, root.targetBranch);
  const featureResult = await verifyConventionBranchMerged(ctx, { ...root, comparison });
  if (featureResult?.success) return featureResult;

  const strikeResult = await verifyConventionBranchMerged(ctx, { ...root, sourceBranch: `strike/${issueLower}`, comparison });
  if (strikeResult?.success && !strikeResult.skipped) {
    return stepOk('close-out:verify-merged', [
      ...(strikeResult.details ?? []),
      `Superseded ${root.sourceBranch} residual: ${featureResult?.error ?? BRANCH_ABSENT_MERGE_ERROR}`,
    ]);
  }
  return featureResult;
}

export async function verifyBranchMergedImpl(
  ctx: LifecycleContext,
  options: VerifyBranchMergedOptions = {},
): Promise<StepResult> {
  const membership = { spanning: false };
  const result = await verifyBranchMergedChecks(ctx, options, membership);
  return membership.spanning && result.success && !result.skipped ? { ...result, spanning: true } : result;
}

async function verifyBranchMergedChecks(
  ctx: LifecycleContext,
  options: VerifyBranchMergedOptions,
  membership: { spanning: boolean },
): Promise<StepResult> {
  const step = 'close-out:verify-merged';
  const issueLower = ctx.issueId.toLowerCase();
  const defaultRoot: MergeVerificationRoot = { repoKey: issueLower, dir: ctx.projectPath, sourceBranch: `feature/${issueLower}`, targetBranch: 'main', forge: 'github' };
  const requireBranchCovered = options.requireBranchCovered === true;
  let forgeMergedPr: (MergedPrFacts & { headRefName: string }) | null = null;

  try {
    // PAN-6944: a spanning issue is merged only when every member's own PR is.
    // Neither the home PR nor git ancestry can stand in; the reaper's
    // branch-coverage checks still run per member root below.
    const spanning = hasRegisteredMembers(ctx.issueId);
    membership.spanning = spanning;
    if (spanning) {
      const proof = await verifyEveryMemberPr(ctx.issueId);
      if (!proof.merged) return stepFailed(step, proof.reason);
      if (!requireBranchCovered) return stepOk(step, [proof.reason]);
    }
    // PAN-8021: an issue that ends on this computer is judged by its record and the local target, without a fetch.
    const local = spanning ? null : await localLanding(ctx.issueId);
    if (local) {
      // Where only the branch may go, its commits count. An idle branch is always in its target, so "merged" needs the record.
      const lost = requireBranchCovered ? await commitsNotInLocalTarget(ctx.issueId) : local.merged ? null : local.reason;
      if (lost !== null) return stepFailed(step, lost);
      return stepOk(step, [requireBranchCovered ? 'Every commit of the branch is in the local target branch' : local.reason]);
    }
    // The forge owns "merged": ask it before falling back to git ancestry.
    if (!spanning) {
      try {
        const readPullRequest = options.readPullRequest ?? (await import('../overdeck/pull-requests.js')).fetchIssuePullRequest;
        const response = await readPullRequest(ctx.issueId);
        if (response.pr?.mergedAt) {
          if (!requireBranchCovered) {
            return stepOk(step, [`Pull request #${response.pr.number} merged at ${response.pr.mergedAt}`]);
          }
          if (response.pr.headRefOid) {
            forgeMergedPr = {
              number: response.pr.number,
              headRefOid: response.pr.headRefOid,
              headRefName: response.pr.headRefName,
              baseRefName: response.pr.baseRefName,
              mergeCommitOid: mergeCommitOidOf(response.pr.mergeCommit),
              isCrossRepository: response.pr.isCrossRepository,
            };
          }
        }
      } catch {
        // Forge unreachable — continue with the local git ancestry checks below.
      }
    }

    const resolvedRoots = resolveProjectReposForIssue(ctx.issueId)
      ?.filter((repo) => repo.required)
      .map((repo): MergeVerificationRoot => ({
        repoKey: repo.repoKey,
        dir: repo.repoPath,
        sourceBranch: repo.sourceBranch,
        targetBranch: repo.targetBranch,
        forge: repo.forge,
      }));
    const roots = (resolvedRoots?.length ? resolvedRoots : [defaultRoot])
      .map((root) => (requireBranchCovered ? { ...root, requireBranchCovered: true } : root));
    if (requireBranchCovered && roots.length === 1 && forgeMergedPr?.headRefName === roots[0].sourceBranch) {
      // The merged PR's head is a commit of this one repo, so the tips are
      // judged against it. A multi-repo project gets no such head: each member
      // must prove its own merge through git, or its own forge's merged PR or
      // MR (PAN-5964), below.
      const { headRefName: _headRefName, ...mergedPr } = forgeMergedPr;
      roots[0] = { ...roots[0], mergedPr };
    }
    const verifyRoot = (root: MergeVerificationRoot) => (requireBranchCovered
      ? verifyConventionBranchMerged(ctx, root)
      : verifyRootConventionBranches(ctx, root, issueLower));
    if (roots.length === 1) {
      return await verifyRoot(roots[0])
        ?? stepFailed(step, BRANCH_ABSENT_MERGE_ERROR);
    }

    // A member with no branch (null) is read as "not part of this issue" and
    // does not block the others' success. `branch --list` and `ls-remote`
    // end in `|| true`, so a failed probe also reads as absent; a member with
    // real work keeps its branch checked out in the live nested worktree, so
    // its local branch is found and judged.
    const results = await Promise.all(roots.map(async (root) => ({
      root,
      result: await verifyRoot(root),
    })));
    const failures = results.filter(({ result }) => result && !result.success);
    if (failures.length > 0) {
      return stepFailed(step, failures.map(({ root, result }) => `${root.repoKey}: ${result?.error}`).join('; '));
    }
    const successes = results.filter(({ result }) => result?.success);
    if (successes.length > 0) {
      return stepOk(step, successes.flatMap(({ root, result }) =>
        (result?.details ?? []).map((detail) => `${root.repoKey}: ${detail}`)));
    }
    return stepFailed(step, BRANCH_ABSENT_MERGE_ERROR);
  } catch (err) {
    return stepFailed(step, `Could not verify merge: ${(err as Error).message}`);
  }
}

interface GitLabMergeLookupCache {
  attempted: boolean;
  artifact?: {
    id?: string; url?: string; headSha?: string;
    baseRefName?: string; mergeCommitOid?: string; isCrossRepository?: boolean;
  } | null;
}

/** The PAN-2406 / FR-5 post-merge delta judgment, shared by the GitHub PR and GitLab MR paths. */
async function judgePostMergeDelta(input: {
  root: MergeVerificationRoot;
  branchRef: string;
  mergedHead: string;
  tipSha: string;
  targetRef: string;
  label: string;
  kind: 'PR' | 'MR';
  fallbackLabel: string;
}): Promise<StepResult> {
  const { root, branchRef, mergedHead, tipSha, targetRef, label, kind, fallbackLabel } = input;
  const step = 'close-out:verify-merged';
  const strict = root.requireBranchCovered === true;
  // PAN-5979: in the reaper's mode only review-free bookkeeping is exhaust;
  // `.pan/skills/`, `.pan/skill-overrides/` and `.pan/context/` are content
  // (PAN-5814) and would be deleted with the branch.
  const isExhaustPath = strict ? isReviewFreeBookkeepingPath : (f: string) => f.startsWith('.pan/');
  // Set when every post-head non-merge commit is on the target and only merge
  // commits are not: then an empty tree diff means a clean merge of the target
  // back into the branch, which still reaps. An empty diff from a commit and
  // its revert is not accepted.
  let onlyMergesOffTarget = false;
  const isCoveredDelta = (files: string[]): boolean => (files.length > 0 || onlyMergesOffTarget) && files.every(isExhaustPath);

  // A workspace may merge a newer target branch after its PR/MR head was pushed.
  // Ignore those merge commits and allow close-out when every post-merge commit
  // is already on the comparison ref; only branch-unique work is unsafe.
  let commitsNotOnTarget: string[] | null = null;
  try {
    const { stdout: commitsRaw } = await execAsync(
      `git log --no-merges --format=%H ${mergedHead}..${tipSha}`,
      { cwd: root.dir, encoding: 'utf-8' },
    );
    const commits = commitsRaw.split('\n').map((sha) => sha.trim()).filter(Boolean);
    const unmerged: string[] = [];
    for (const commit of commits) {
      try {
        await execAsync(
          `git merge-base --is-ancestor ${commit} ${targetRef}`,
          { cwd: root.dir, encoding: 'utf-8' },
        );
      } catch {
        unmerged.push(commit);
      }
    }
    // PAN-5979: a merge commit after the head can carry its own changes (a
    // conflict resolution), which `--no-merges` never shows. In strict mode one
    // that is not on the target sends the decision to the diff judgment below.
    if (strict && unmerged.length === 0) {
      const { stdout: mergesRaw } = await execAsync(
        `git log --merges --format=%H ${mergedHead}..${tipSha}`,
        { cwd: root.dir, encoding: 'utf-8', timeout: GIT_LOCAL_TIMEOUT_MS },
      );
      for (const merge of mergesRaw.split('\n').map((sha) => sha.trim()).filter(Boolean)) {
        try {
          await execAsync(`git merge-base --is-ancestor ${merge} ${targetRef}`, { cwd: root.dir, encoding: 'utf-8', timeout: GIT_LOCAL_TIMEOUT_MS });
        } catch {
          unmerged.push(merge);
        }
      }
      onlyMergesOffTarget = unmerged.length > 0;
    }
    if (unmerged.length === 0) {
      return stepOk(step, [
        `${label} is squash-merged; all ${commits.length} post-${kind} non-merge commit(s) on ${branchRef} are already on ${targetRef}`,
      ]);
    }

    commitsNotOnTarget = unmerged;
  } catch { /* containment check failure falls through to the state-plane policy */ }

  // PAN-2406 / state-plane policy rule 3: commits after the merged head that
  // touch ONLY legacy state-plane paths under .pan/ are pipeline exhaust —
  // e.g. 'chore: record merge status' — and must not block close-out.
  try {
    const { stdout: deltaRaw } = await execAsync(
      `git diff --name-only ${mergedHead}..${tipSha}`,
      { cwd: root.dir, encoding: 'utf-8' },
    );
    let deltaFiles = deltaRaw.split('\n').map((f) => f.trim()).filter(Boolean);
    let statePlaneOnly = isCoveredDelta(deltaFiles);
    if (!statePlaneOnly) {
      // Branch may have merged its target INTO itself after the PR/MR merged —
      // the two-dot delta then contains target-branch files. Judge only changes
      // UNIQUE to the branch (three-dot vs the comparison ref): if those are
      // state-plane-only, everything real is already on the target.
      const { stdout: uniqueRaw } = await execAsync(
        `git diff --name-only ${targetRef}...${tipSha}`,
        { cwd: root.dir, encoding: 'utf-8' },
      );
      deltaFiles = uniqueRaw.split('\n').map((f) => f.trim()).filter(Boolean);
      statePlaneOnly = isCoveredDelta(deltaFiles);
    }
    if (statePlaneOnly && deltaFiles.length === 0) {
      return stepOk(step, [`${label} is squash-merged; ${branchRef} has no content beyond a merged commit`]);
    }
    if (statePlaneOnly) {
      return stepOk(step, [
        `${label} is squash-merged; ${branchRef} is ahead only by state-plane commits (${deltaFiles.length} file(s): .pan) — accepted per state-plane policy`,
      ]);
    }
  } catch { /* diff failure falls through to the strict rejection below */ }

  if (commitsNotOnTarget) {
    return stepFailed(step, `${branchRef} has ${commitsNotOnTarget.length} commit(s) after merged ${fallbackLabel} that are not on ${targetRef}: ${commitsNotOnTarget.join(', ')}`);
  }
  return stepFailed(step, `${branchRef} does not match the head commit of merged ${fallbackLabel}; inspect before closing out.`);
}

interface GitLabMergeMatch {
  result: StepResult;
  reused: boolean;
}

export async function verifyConventionBranchMerged(ctx: LifecycleContext, root: MergeVerificationRoot): Promise<StepResult | null> {
  const comparison = root.comparison ?? await resolveTargetComparison(root.dir, root.targetBranch);
  if (comparison.ref === null) return stepFailed('close-out:verify-merged', comparison.error);
  const result = await verifyConventionBranchAgainst(ctx, root, comparison);
  return withComparisonNote(result, comparison.note);
}

async function verifyConventionBranchAgainst(
  ctx: LifecycleContext,
  root: MergeVerificationRoot,
  comparison: { ref: string },
): Promise<StepResult | null> {
  const step = 'close-out:verify-merged';
  const gitlabLookup: GitLabMergeLookupCache = { attempted: false };
  const { stdout: branchExists } = await execAsync(
    `git branch --list "${root.sourceBranch}" 2>/dev/null || true`,
    { cwd: root.dir, encoding: 'utf-8' },
  );

  if (branchExists.trim()) {
    // Use merge-base --is-ancestor: checks if the branch tip is reachable from main
    try {
      await execAsync(
        `git merge-base --is-ancestor ${root.sourceBranch} ${comparison.ref}`,
        { cwd: root.dir, encoding: 'utf-8' },
      );
      const remoteCheck = await verifyRemoteBranchIfPresent(ctx, root, comparison, gitlabLookup);
      if (remoteCheck && !remoteCheck.success) return remoteCheck;
      return stepOk(step, ['All commits merged to main', ...(remoteCheck?.details ?? [])]);
    } catch {
      // --is-ancestor fails for squash merges where the branch still exists.
      const gitlabMerged = await verifySquashMergedMrByBranch(root, root.sourceBranch, comparison, gitlabLookup);
      if (gitlabMerged?.result.success) {
        const remoteCheck = await verifyRemoteBranchIfPresent(ctx, root, comparison, gitlabLookup);
        if (remoteCheck && !remoteCheck.success) return remoteCheck;
        return stepOk(step, [...(gitlabMerged.result.details ?? []), ...(remoteCheck?.details ?? [])]);
      }

      try {
        const { stdout: codeDiff } = await execAsync(
          `git diff ${comparison.ref}...${root.sourceBranch} -- ':!.planning' ':!docs/prds' ':!.overdeck/prompts' 2>/dev/null || true`,
          { cwd: root.dir, encoding: 'utf-8' },
        );
        if (!codeDiff.trim()) {
          const remoteCheck = await verifyRemoteBranchIfPresent(ctx, root, comparison, gitlabLookup);
          if (remoteCheck && !remoteCheck.success) return remoteCheck;
          return stepOk(step, [
            'Code changes squash-merged to main (only planning artifacts remain on branch)',
            ...(remoteCheck?.details ?? []),
          ]);
        }
      } catch {
        // diff failed — fall through to unmerged report
      }

      if (gitlabMerged && !gitlabMerged.result.success) return gitlabMerged.result;

      const githubMerged = root.forge === 'github'
        ? await verifySquashMergedPrByBranch(root, root.sourceBranch, comparison)
        : null;
      if (githubMerged?.success) {
        const remoteCheck = await verifyRemoteBranchIfPresent(ctx, root, comparison, gitlabLookup);
        if (remoteCheck && !remoteCheck.success) return remoteCheck;
        return stepOk(step, [
          ...(githubMerged.details ?? []),
          ...(remoteCheck?.details ?? []),
        ]);
      }
      if (githubMerged) return githubMerged;

      const { stdout: unmerged } = await execAsync(
        `git log ${comparison.ref}..${root.sourceBranch} --oneline 2>/dev/null || true`,
        { cwd: root.dir, encoding: 'utf-8' },
      );
      const count = unmerged.trim() ? unmerged.trim().split('\n').length : 0;

      if (ctx.github && root.forge === 'github') {
        try {
          const { stdout: issueState } = await runGh(
            ['issue', 'view', String(ctx.github.number), '--repo', `${ctx.github.owner}/${ctx.github.repo}`, '--json', 'state'],
            { caller: 'lifecycle', cwd: root.dir, timeout: 0, pick: stateOf },
          );
          if (issueState.trim().toUpperCase() === 'CLOSED') {
            return stepSkipped(step, [`Issue already closed on GitHub; ${count} unmerged commit(s) remain on ${root.sourceBranch}`]);
          }
        } catch {
          // gh check failed — fall through to hard fail
        }
      }

      return stepFailed(step, `${count} unmerged commit(s) on ${root.sourceBranch}. Merge before closing out.`);
    }
  }

  // Check remote
  const { stdout: remoteBranch } = await execAsync(
    `git ls-remote --heads origin "${root.sourceBranch}" 2>/dev/null || true`,
    { cwd: root.dir, encoding: 'utf-8', timeout: GIT_REMOTE_TIMEOUT_MS },
  );

  if (remoteBranch.trim()) {
    await fetchAgain(() => execAsync(`git fetch origin ${root.sourceBranch}`, { cwd: root.dir, timeout: GIT_REMOTE_TIMEOUT_MS })).catch(() => {});
    const remoteCheck = await verifyRemoteBranchIfPresent(ctx, root, comparison, gitlabLookup);
    if (remoteCheck) return remoteCheck;
  }

  return null;
}

async function verifySquashMergedMrByBranch(
  root: MergeVerificationRoot,
  branchRef: string,
  comparison: { ref: string },
  lookup: GitLabMergeLookupCache,
): Promise<GitLabMergeMatch | null> {
  if (root.forge !== 'gitlab') return null;
  try {
    const { stdout } = await execAsync(`git rev-parse ${branchRef} 2>/dev/null`, { cwd: root.dir, encoding: 'utf-8' });
    const tipSha = stdout.trim();
    if (!tipSha) return null;
    const reused = lookup.attempted;
    if (!reused) {
      lookup.attempted = true;
      lookup.artifact = await getForgeAdapter('gitlab').findMergedArtifact({
        sourceBranch: root.sourceBranch,
        targetBranch: root.targetBranch,
        cwd: root.dir,
      });
    }
    const artifact = lookup.artifact;
    if (!artifact?.headSha) return null;

    // PAN-5990: the same proof the GitHub path demands (PAN-5979), checked
    // before the head match: same project, based on the target, merge commit
    // on the target. A missing fact is a refusal.
    if (root.requireBranchCovered) {
      const refusal = await mergedIntoTargetRefusal(root, {
        headRefOid: artifact.headSha,
        baseRefName: artifact.baseRefName,
        mergeCommitOid: artifact.mergeCommitOid,
        isCrossRepository: artifact.isCrossRepository,
      }, comparison.ref, artifact.id ? `MR !${artifact.id}` : 'the merged GitLab MR');
      if (refusal) {
        return {
          result: stepFailed('close-out:verify-merged', `Merge into ${root.targetBranch} not proven for ${branchRef}: ${refusal}`),
          reused,
        };
      }
    }

    if (tipSha === artifact.headSha) {
      const label = artifact.id ? `MR !${artifact.id}` : 'GitLab MR';
      const url = artifact.url ? ` (${artifact.url})` : '';
      return {
        result: stepOk('close-out:verify-merged', [`${label} is merged and ${branchRef} matches the merged MR head${url}`]),
        reused,
      };
    }

    const label = artifact.id ? `MR !${artifact.id}` : 'GitLab MR';
    const fallbackLabel = artifact.id ? `MR !${artifact.id}` : 'merged GitLab MR';
    const result = await judgePostMergeDelta({
      root, branchRef, mergedHead: artifact.headSha, tipSha, targetRef: comparison.ref,
      label, kind: 'MR', fallbackLabel,
    });
    return { result, reused };
  } catch {
    return null;
  }
}

/**
 * PAN-5979: why a merged PR does not prove a merge into `root.targetBranch`,
 * or null when it does. The PR must come from this repository (a fork's PR
 * can share the branch name, and `gh pr list --head` does not filter by
 * owner), its base must be the target, and its merge commit must be on the
 * target ref. A missing field is a refusal. PAN-5990: a merged GitLab MR is
 * judged the same way, under its own `label`.
 */
export async function mergedIntoTargetRefusal(
  root: Pick<MergeVerificationRoot, 'dir' | 'targetBranch'>,
  pr: MergedPrFacts,
  targetRef: string,
  label = typeof pr.number === 'number' ? `PR #${pr.number}` : 'the merged GitHub PR',
): Promise<string | null> {
  if (pr.isCrossRepository !== false) {
    return pr.isCrossRepository === true
      ? `${label} comes from another repository (a fork)`
      : `${label} does not say whether it comes from another repository`;
  }
  if (pr.baseRefName !== root.targetBranch) {
    return `${label} was merged into ${pr.baseRefName ?? 'an unknown base'}, not ${root.targetBranch}`;
  }
  const oid = pr.mergeCommitOid ?? '';
  if (!/^[0-9a-f]{7,64}$/i.test(oid)) return `${label} has no merge commit`;
  try {
    await execAsync(`git merge-base --is-ancestor ${oid} ${targetRef}`, { cwd: root.dir, encoding: 'utf-8', timeout: GIT_LOCAL_TIMEOUT_MS });
  } catch {
    return `the merge commit ${oid} of ${label} is not on ${targetRef}`;
  }
  return null;
}

async function verifyRemoteBranchIfPresent(
  ctx: LifecycleContext,
  root: MergeVerificationRoot,
  comparison: { ref: string },
  gitlabLookup: GitLabMergeLookupCache,
): Promise<StepResult | null> {
  const step = 'close-out:verify-merged';
  const remoteRef = `origin/${root.sourceBranch}`;

  const { stdout: remoteBranch } = await execAsync(
    `git ls-remote --heads origin "${root.sourceBranch}" 2>/dev/null || true`,
    { cwd: root.dir, encoding: 'utf-8', timeout: GIT_REMOTE_TIMEOUT_MS },
  );
  if (!remoteBranch.trim()) return null;

  await fetchAgain(() => execAsync(`git fetch origin ${root.sourceBranch}`, { cwd: root.dir, timeout: GIT_REMOTE_TIMEOUT_MS })).catch(() => {});

  try {
    await execAsync(
      `git merge-base --is-ancestor ${remoteRef} ${comparison.ref}`,
      { cwd: root.dir, encoding: 'utf-8' },
    );
    return stepOk(step, ['Remote branch fully merged']);
  } catch {
    // Squash-merge detection for remote branch
    try {
      const { stdout: codeDiff } = await execAsync(
        `git diff ${comparison.ref}...${remoteRef} -- ':!.planning' ':!docs/prds' ':!.overdeck/prompts' 2>/dev/null || true`,
        { cwd: root.dir, encoding: 'utf-8' },
      );
      if (!codeDiff.trim()) {
        return stepOk(step, ['Remote code changes squash-merged to main (only planning artifacts remain on branch)']);
      }
    } catch {
      // diff failed — fall through
    }

    const gitlabMerged = await verifySquashMergedMrByBranch(root, remoteRef, comparison, gitlabLookup);
    if (gitlabMerged) {
      return (gitlabMerged.reused && gitlabMerged.result.success)
        ? stepOk(step, [`Remote ${remoteRef} matches the merged MR head`])
        : gitlabMerged.result;
    }

    const githubMerged = root.forge === 'github'
      ? await verifySquashMergedPrByBranch(root, remoteRef, comparison)
      : null;
    if (githubMerged) return githubMerged;

    const { stdout: remoteUnmerged } = await execAsync(
      `git log ${comparison.ref}..${remoteRef} --oneline 2>/dev/null || true`,
      { cwd: root.dir, encoding: 'utf-8' },
    );
    const count = remoteUnmerged.trim() ? remoteUnmerged.trim().split('\n').length : 0;

    if (ctx.github && root.forge === 'github') {
      try {
        const { stdout: issueState } = await runGh(
          ['issue', 'view', String(ctx.github.number), '--repo', `${ctx.github.owner}/${ctx.github.repo}`, '--json', 'state'],
          { caller: 'lifecycle', cwd: root.dir, timeout: 0, pick: stateOf },
        );
        if (issueState.trim().toUpperCase() === 'CLOSED') {
          return stepSkipped(step, [`Issue already closed on GitHub; ${count} unmerged commit(s) remain on remote ${root.sourceBranch}`]);
        }
      } catch {
        // gh check failed — fall through to hard fail
      }
    }

    return stepFailed(step, `${count} unmerged commit(s) on remote ${root.sourceBranch}.`);
  }
}

async function verifySquashMergedPrByBranch(
  root: MergeVerificationRoot,
  branchRef: string,
  comparison: { ref: string },
): Promise<StepResult | null> {
  if (root.forge !== 'github') return null;

  const step = 'close-out:verify-merged';
  const remoteTargetRef = comparison.ref;

  try {
    let mergedPr: MergedPrFacts | undefined;
    if (root.mergedPr) {
      // PAN-5959: the forge already answered; judge the tip against its head.
      mergedPr = root.mergedPr;
    } else {
      // PAN-5964: ask this member's own forge, as DoD rows 1-2 do
      // (dod-forge-merge.ts), not the issue's tracker repo. `ctx.github` is
      // set only for GitHub-tracked issues and names the issue's repo, so a
      // Linear-tracked polyrepo's GitHub squash merges could never pass here.
      // The lookup drops fork PRs and reports base, merge commit and fork
      // flag, which {@link mergedIntoTargetRefusal} checks below (PAN-5979).
      const artifact = await getForgeAdapter('github').findMergedArtifact({
        sourceBranch: root.sourceBranch,
        targetBranch: root.targetBranch,
        cwd: root.dir,
      });
      if (artifact?.headSha) {
        const number = artifact.id ? Number.parseInt(artifact.id, 10) : Number.NaN;
        mergedPr = {
          number: Number.isFinite(number) ? number : undefined,
          headRefOid: artifact.headSha,
          baseRefName: artifact.baseRefName,
          mergeCommitOid: artifact.mergeCommitOid,
          isCrossRepository: artifact.isCrossRepository,
        };
      }
    }
    if (!mergedPr?.headRefOid) return null;

    if (root.requireBranchCovered) {
      const refusal = await mergedIntoTargetRefusal(root, mergedPr, remoteTargetRef);
      if (refusal) return stepFailed(step, `Merge into ${root.targetBranch} not proven for ${branchRef}: ${refusal}`);
    }

    const { stdout: tipShaRaw } = await execAsync(
      `git rev-parse ${branchRef} 2>/dev/null`,
      { cwd: root.dir, encoding: 'utf-8' },
    );
    const tipSha = tipShaRaw.trim();
    if (!tipSha) return null;

    if (tipSha === mergedPr.headRefOid) {
      const prLabel = typeof mergedPr.number === 'number' ? `PR #${mergedPr.number}` : 'GitHub PR';
      return stepOk(step, [`${prLabel} is squash-merged and ${branchRef} matches the merged PR head`]);
    }

    const label = typeof mergedPr.number === 'number' ? `PR #${mergedPr.number}` : 'GitHub PR';
    const fallbackLabel = typeof mergedPr.number === 'number' ? `PR #${mergedPr.number}` : 'merged GitHub PR';
    return await judgePostMergeDelta({
      root, branchRef, mergedHead: mergedPr.headRefOid, tipSha, targetRef: remoteTargetRef,
      label, kind: 'PR', fallbackLabel,
    });
  } catch {
    return null;
  }
}
