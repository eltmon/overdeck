/**
 * Real wiring for the merge-train reconciler (PAN-1691). Lazy-loaded from
 * merge-train.ts only when the merge-train flag is on.
 *
 * PAN-4801: the post-merge path now reaches this on every merge, so each piece
 * of I/O is injectable (`TrainIo`) and unit-tested:
 *
 * - Siblings are the merged issue's own project's approved PRs. The cached
 *   `mergeable` flag is ignored: right after a merge GitHub still reports a
 *   just-conflicted sibling as mergeable, or has not computed it yet.
 * - A rebase runs only on a clean workspace on the feature branch whose HEAD
 *   is the PR head, and the push is leased on that head. A workspace in any
 *   other state, or a failed push, is an `error` outcome, never a `conflict`.
 * - A clean rebase that leaves the PR's own patch unchanged (`git patch-id
 *   --stable` of merge-base..head, before and after) carries the approval:
 *   an approval pinned to the new head is posted and journaled as
 *   `review.approval-carried`. CI still re-runs on the new head.
 * - Any other rebased sibling is re-reviewed through the guarded review door
 *   (its breaker and in-flight check), not a direct review spawn.
 * - A real conflict is left to the conflict-repair patrol (PAN-4384), which
 *   messages the issue's work agent once per conflicting head. Starting a
 *   second agent here would double that.
 */
import { exec, execFile } from 'child_process';
import { existsSync } from 'fs';
import { join } from 'path';
import { promisify } from 'util';
import { withDeftInstallLifted } from '../deft/lift.js';
import { moveWorkspace, withPrivateWorktree } from '../git/private-worktree.js';
import { workspaceGitEnvFor } from '../git/trusted-git-env.js';
import { resolveProjectFromIssueSync } from '../projects.js';
import { operatorPushRefusal } from '../projects/push-policy.js';
import type { MergeGateResult } from './merge-gate.js';
import type { ApprovalCarry, ReconcileDeps, RebaseStatus } from './merge-train-reconciler.js';
import { appendPipelineEntry, type PipelineJournalEntry } from './pipeline-journal.js';
import type { PrFacts } from './pr-facts.js';
import type { PostReviewVerdictInput, PostReviewVerdictResult } from './pr-review-verdict.js';
import { getGuardedReviewRequester, type GuardedReviewRequester } from './request-review-pipeline.js';

const execFileAsync = promisify(execFile);
const execAsync = promisify(exec);
const SHA_RE = /^[0-9a-f]{40}$/i;

export interface TrainIo {
  /** Run git in `cwd` with `env` when given; resolves stdout, rejects on a non-zero exit. */
  git: (cwd: string, args: string[], env?: NodeJS.ProcessEnv) => Promise<string>;
  /**
   * PAN-6735: the trusted git environment of the sibling's workspace (`workspaceRootGitEnv`): git
   * runs through the git dir the registered checkout records for it, never its `.git` file. Throws
   * for a workspace that is no worktree of its registered checkout (a polyrepo wrapper).
   */
  gitEnvFor: (issueId: string, workspacePath: string) => Promise<NodeJS.ProcessEnv>;
  /** The sibling's pipeline workspace, or null when it has none. */
  workspacePathFor: (issueId: string) => string | null;
  /** In-flight issues with an open PR in the merged issue's project. */
  listProjectIssuesWithPr: (mergedIssueId: string) => Promise<string[]>;
  evaluateGate: (issueId: string) => Promise<MergeGateResult>;
  /** PAN-4753: the sibling waits for the batch window, so the roll leaves it alone; `issueWaitsForBatch` by default. */
  waitsForBatch: (issueId: string) => Promise<boolean>;
  reviewRequester: () => GuardedReviewRequester | null;
  /** `git patch-id --stable` of `git diff base head`; empty when the diff is. */
  patchId: (cwd: string, base: string, head: string, env?: NodeJS.ProcessEnv) => Promise<string>;
  /** The PR's facts, read fresh (no cache). */
  readFacts: (issueId: string) => Promise<PrFacts>;
  postApproval: (input: PostReviewVerdictInput) => Promise<PostReviewVerdictResult>;
  journal: (workspacePath: string, entry: Omit<PipelineJournalEntry, 'at'>) => void;
  log: (line: string) => void;
  /** PAN-4820: run a git operation with a hidden Deft install lifted; `withDeftInstallLifted` by default. */
  withDeftInstallLifted: <T>(worktree: string, targetRef: string, fn: (gitEnv?: NodeJS.ProcessEnv) => Promise<T>, env?: NodeJS.ProcessEnv) => Promise<T>;
  /** PAN-6855: the private tree a rebase runs in; `withPrivateWorktree` by default. */
  withPrivateWorktree: typeof withPrivateWorktree;
  /** Moves the workspace to the result, only from the commit it was at; `moveWorkspace` by default. */
  moveWorkspace: typeof moveWorkspace;
}

/** `git patch-id --stable` of `git diff base head`; empty when the diff is. */
export async function gitPatchId(cwd: string, base: string, head: string, env?: NodeJS.ProcessEnv): Promise<string> {
  if (!SHA_RE.test(base) || !SHA_RE.test(head)) throw new Error(`patch-id needs full shas, got ${base}..${head}`);
  const { stdout } = await execAsync(`git diff ${base} ${head} | git patch-id --stable`, {
    cwd,
    encoding: 'utf-8',
    ...(env ? { env } : {}),
    maxBuffer: 64 * 1024 * 1024,
  });
  return stdout.trim().split(/\s+/)[0] ?? '';
}

const defaultIo: TrainIo = {
  withDeftInstallLifted,
  withPrivateWorktree,
  moveWorkspace,
  git: async (cwd, args, env) => (await execFileAsync('git', args, { cwd, encoding: 'utf-8', ...(env ? { env } : {}) })).stdout,
  gitEnvFor: (issueId, workspacePath) => workspaceGitEnvFor(issueId)(workspacePath),
  workspacePathFor: (issueId) => {
    const project = resolveProjectFromIssueSync(issueId);
    if (!project) return null;
    const path = join(project.projectPath, 'workspaces', `feature-${issueId.toLowerCase()}`);
    return existsSync(path) ? path : null;
  },
  listProjectIssuesWithPr: async (mergedIssueId) => {
    const project = resolveProjectFromIssueSync(mergedIssueId);
    if (!project) return [];
    const [{ getProjectSync }, { listInFlightIssuesWithPr }] = await Promise.all([
      import('../projects.js'),
      import('./merge-ready-set.js'),
    ]);
    const config = getProjectSync(project.projectKey);
    if (!config) return [];
    return listInFlightIssuesWithPr({ listProjects: async () => [{ key: project.projectKey, config }] });
  },
  evaluateGate: async (issueId) => (await import('./merge-gate.js')).evaluateIssueMergeGate(issueId),
  waitsForBatch: async (issueId) => (await import('./auto-merge-eligibility.js')).issueWaitsForBatch(issueId),
  reviewRequester: getGuardedReviewRequester,
  patchId: gitPatchId,
  readFacts: async (issueId) => (await import('./pr-facts.js')).getPrFacts(
    issueId,
    {},
    { preferBranch: `feature/${issueId.toLowerCase()}`, fresh: true },
  ),
  postApproval: async (input) => (await import('./pr-review-verdict.js')).postReviewVerdict(input),
  journal: (workspacePath, entry) => {
    appendPipelineEntry(workspacePath, entry);
  },
  log: (line) => console.log(line),
};

/**
 * A train sibling: merge-ready, or merge-ready in every respect the forge can
 * judge before it recomputes mergeability. It is open, not a draft, has no
 * changes requested and no failed UAT at its head, its checks are not red, and
 * its approval stands at its head. Pending or absent CI passes for a PR that is
 * not `mergeable: true`: GitHub builds no merge ref for a conflicting PR.
 */
function isTrainSibling({ ready, facts }: MergeGateResult): boolean {
  if (ready) return true;
  return facts.open
    && !facts.draft
    && !facts.changesRequested
    && facts.mergeable !== true
    && facts.checks !== 'red'
    && facts.approvedAtHead === true
    && facts.uatVerdict?.status !== 'failed';
}

export function buildRealReconcileDeps(overrides: Partial<TrainIo> = {}): ReconcileDeps {
  const io: TrainIo = { ...defaultIo, ...overrides };

  return {
    getReadySiblings: async (mergedIssueId) => {
      const merged = mergedIssueId.toUpperCase();
      const siblings: string[] = [];
      for (const issueId of await io.listProjectIssuesWithPr(merged)) {
        if (issueId.toUpperCase() === merged) continue;
        // PAN-4753: a feature waiting for the batch window is assembled on
        // current main by the batch; rebasing it would only restart its CI.
        if (await io.waitsForBatch(issueId).catch(() => false)) continue;
        if (isTrainSibling(await io.evaluateGate(issueId))) siblings.push(issueId);
      }
      return siblings;
    },

    rebaseSibling: async (issueId): Promise<{ status: RebaseStatus; carry?: ApprovalCarry }> => {
      // PAN-7128: the train never rebases and force-pushes an operator-push branch; it records the refusal as an error.
      const policyRefusal = operatorPushRefusal(issueId);
      if (policyRefusal) throw new Error(policyRefusal);
      const ws = io.workspacePathFor(issueId);
      if (!ws) throw new Error(`no workspace for ${issueId}`);
      const env = await io.gitEnvFor(issueId, ws);
      const git = (...args: string[]) => io.git(ws, args, env).then((out) => out.trim());
      const branch = `feature/${issueId.toLowerCase()}`;

      const current = await git('branch', '--show-current');
      if (current !== branch) throw new Error(`workspace is on ${current || 'a detached HEAD'}, not ${branch}`);
      if (await git('status', '--porcelain', '--untracked-files=no')) {
        throw new Error('workspace has uncommitted changes');
      }
      await git('fetch', 'origin', branch);
      const head = await git('rev-parse', 'HEAD');
      const prHead = await git('rev-parse', `refs/remotes/origin/${branch}`);
      if (head !== prHead) {
        throw new Error(`workspace HEAD ${head.slice(0, 12)} is not the PR head ${prHead.slice(0, 12)}`);
      }
      // PAN-6855: the rebase runs in a private tree, onto the commit fetched there, so nothing in the
      // workspace or its refs decides what is rebased or what the approval is carried over.
      return io.withPrivateWorktree({ dir: ws, env }, head, async (tree) => {
        const inTree = (...args: string[]) => io.git(tree.dir, args, tree.env).then((out) => out.trim());
        const main = await tree.fetch('main');
        if (await inTree('rev-list', '--count', `${head}..${main}`) === '0') return { status: 'up-to-date' };
        const forkPoint = await inTree('merge-base', head, main);
        const patchBefore = await io.patchId(tree.dir, forkPoint, prHead, tree.env);
        await tree.checkout();
        try {
          await inTree('rebase', main);
        } catch {
          return { status: 'conflict' };
        }
        const newHead = await inTree('rev-parse', 'HEAD');

        // PAN-4820: a Deft issue's hidden install is lifted while the workspace moves
        // (skip-worktree files abort it). Without an install this runs the body alone.
        await io.withDeftInstallLifted(ws, 'origin/main', async (liftedEnv) => {
          const workspace = { dir: ws, env: liftedEnv ?? env };
          await io.moveWorkspace(workspace, head, newHead);
          try {
            await inTree('push', `--force-with-lease=refs/heads/${branch}:${prHead}`, 'origin', `${newHead}:refs/heads/${branch}`);
          } catch (err) {
            // Put the workspace back on the PR head it had, so the agent's next
            // push is not a surprise rebase.
            await io.moveWorkspace(workspace, newHead, prHead).catch(() => {});
            const message = err instanceof Error ? err.message : String(err);
            throw new Error(`push of the rebased ${branch} failed: ${message}`);
          }
        }, env);
        const patchAfter = await io.patchId(tree.dir, main, newHead, tree.env);
        return patchBefore && patchBefore === patchAfter
          ? { status: 'clean', carry: { from: prHead, to: newHead, patchId: patchAfter } }
          : { status: 'clean' };
      });
    },

    carryApproval: async (issueId, carry: ApprovalCarry) => {
      const facts = await io.readFacts(issueId);
      if (facts.forge !== 'github') return false;
      if (facts.headSha?.toLowerCase() !== carry.to.toLowerCase()) return false;
      const result = await io.postApproval({
        issueId,
        verdict: 'approve',
        facts,
        reviewedHead: carry.to,
        pinHead: carry.to,
        body: [
          `Approval carried forward by the merge train (PAN-4801). Rebasing onto main moved the head from`,
          `${carry.from} to ${carry.to}, and this PR's own patch is unchanged (patch-id ${carry.patchId}).`,
          'CI re-runs on the new head.',
        ].join(' '),
      });
      if (!result.posted) {
        io.log(`[merge-train] ${issueId}: approval not carried to ${carry.to.slice(0, 12)}: ${result.reason}`);
        return false;
      }
      const ws = io.workspacePathFor(issueId);
      if (ws) {
        io.journal(ws, {
          type: 'review.approval-carried',
          issueId,
          source: 'merge-train',
          data: { from: carry.from, to: carry.to, patchId: carry.patchId, ...(result.via ? { via: result.via } : {}) },
        });
      }
      return true;
    },

    reDispatchVerification: async (issueId) => {
      const requester = io.reviewRequester();
      if (!requester) throw new Error('no guarded review door in this process');
      const outcome = await requester(issueId, {
        source: 'merge-train',
        message: 'the merge train rebased this branch onto main; re-review the new head',
      });
      if (outcome.kind !== 'started' && outcome.kind !== 'already-running') {
        io.log(`[merge-train] ${issueId}: re-review after the rebase not started (${outcome.kind})`);
      }
    },

    dispatchConflictResolver: async (issueId, mergedIssueId) => {
      io.log(
        `[merge-train] ${issueId} conflicts with main after ${mergedIssueId}; ` +
          'the conflict-repair patrol routes it to the work agent',
      );
    },
  };
}
