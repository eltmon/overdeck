/**
 * Workspace branch sync for verification (PAN-4810).
 *
 * Verification used to merge `origin/<target>` into the workspace as it stood.
 * That assumed the work agent commits in the workspace, so the workspace holds
 * the newest copy of the branch. Commits also reach a PR from elsewhere: a
 * handoff worktree, the merge train's sibling rebase, a GitHub suggestion. Then
 * verification checked a tree that was not the PR head, and the review push
 * after a pass was not a fast-forward, so no review followed.
 *
 * `syncWorkspaceToPrHead` runs first, per repo root, and brings the workspace
 * to `origin/<source>`:
 *
 *   - At the PR head, or ahead of it (unpushed commits or merges): no move.
 *   - Behind it: fast-forward.
 *   - Its only local-only commits are machine merges (no non-merge commit
 *     outside `origin/<source>` and `origin/<target>`): reset to the PR head.
 *     A dirty tracked tree refuses instead, because a reset would destroy it.
 *     A fast-forward refuses a dirty tree too, except when the only change is
 *     the issue's own continue file, which Overdeck writes (PAN-5925).
 *   - Both sides have real commits: refuse. The refusal becomes a failed
 *     `sync-target-branch` check routed to the agent; nothing verifies silently.
 *
 * A root on another branch (detached, untouched polyrepo sub-repo) or whose
 * branch is not on origin yet is left as it is. A move is journaled as
 * `workspace.synced-to-pr-head`.
 *
 * `syncSingleRepo` (the merge of `origin/<target>`) lives here too, and so does
 * `skipCleanTargetMerge` (PAN-6113), which leaves the branch at its PR head
 * when CI already tests it merged with the target.
 *
 * PAN-6772: every git process runs through the git dir the project's
 * registered checkout records for the root (`workspaceRootGitEnv`), never the
 * root's own `.git` file, whose config could run a clean filter during the
 * status, merge or reset. A root that is no worktree of its registered
 * checkout is refused: no git runs there and the refusal fails the sync check.
 *
 * PAN-6855: the merge of `origin/<target>` and the clean-merge probe run in a
 * private tree (`private-worktree.ts`), never in the workspace, where a
 * submodule's config could name a command git runs.
 */
import { execFile } from 'child_process';
import { basename } from 'path';
import { promisify } from 'util';

import { mergeInPrivateWorktree, mergeTreeEnv, moveWorkspace, readHead, withPrivateWorktree } from '../git/private-worktree.js';
import { workspaceRootGitEnv } from '../git/trusted-git-env.js';
import { resolveWorkspaceRepoRoots, type WorkspaceRepoRoot } from '../project-repos.js';
import { issueStaysLocal } from '../projects/stays-local.js';
import { execFileRead } from '../spawn-helper/client.js';
import { isKeyedRoot, layoutOfRoot } from '../workspace-root-layout.js';
import { hasChangesBeyondContinueFile } from './bookkeeping-paths.js';
import { appendPipelineEntry } from './pipeline-journal.js';
import { fetchAgain } from '../git/fetch-again.js';

const execFileAsync = promisify(execFile);

export interface SyncResult {
  repoDir: string;
  repoName: string;
  targetBranch: string;
  success: boolean;
  alreadyUpToDate?: boolean;
  /** PAN-6113: the target merges cleanly and was left out; HEAD is this many commits behind it. */
  commitsBehind?: number;
  /** Set with `commitsBehind`: where the branch left the target. */
  mergeBase?: string;
  hasConflicts?: boolean;
  conflictLines?: string;
  errorOutput?: string;
}

/** `env`: the root's trusted git environment (`workspaceRootGitEnv`, PAN-6772). */
export async function syncSingleRepo(gitDir: string, targetBranch: string, env?: NodeJS.ProcessEnv): Promise<SyncResult> {
  const repoName = basename(gitDir);
  const result = { repoDir: gitDir, repoName, targetBranch };
  const failed = (output: string): SyncResult => {
    const errorOutput = output.length > 3000 ? output.slice(0, 3000) + '\n...(truncated)' : output || '(no output)';
    return { ...result, success: false, errorOutput };
  };
  const workspace = { dir: gitDir, env };
  try {
    const head = await readHead(workspace);
    return await withPrivateWorktree(workspace, head, async (tree): Promise<SyncResult> => {
      const target = await tree.fetch(targetBranch, { timeoutMs: 30_000 });
      const merge = await mergeInPrivateWorktree(tree, target, { message: `Merge remote-tracking branch 'origin/${targetBranch}'` });
      if (merge.kind === 'up-to-date') return { ...result, success: true, alreadyUpToDate: true };
      if (merge.kind === 'merged') {
        await moveWorkspace(workspace, head, merge.head);
        return { ...result, success: true, alreadyUpToDate: false };
      }
      const output = merge.stdout + merge.stderr;
      if (!output.includes('CONFLICT')) return failed(output);
      const conflictLines = output
        .split('\n')
        .filter((line) => line.startsWith('CONFLICT'))
        .map((line) => line.replace(/^CONFLICT \([^)]+\): /, '').replace(/Merge conflict in /, ''))
        .join('\n  - ');
      return { ...result, success: false, hasConflicts: true, conflictLines };
    });
  } catch (caught) {
    const error = caught as { stderr?: string; message?: string };
    return failed(error.stderr || error.message || '');
  }
}

/**
 * PAN-6113: verification's merge of `origin/<target>` was pushed for review,
 * and that push cancelled the CI run already testing the PR merged with the
 * target. Returns a successful result, with nothing merged, when the branch is
 * at most `maxBehind` commits behind the target and merges cleanly
 * (`git merge-tree`, which touches neither HEAD, the index nor the tree).
 * Returns null when the caller must merge (`syncSingleRepo`): a conflict, a
 * branch further behind, or any git error. GitHub's own `mergeable` is not
 * read: it is null right after a push, which is when verification runs.
 */
export async function skipCleanTargetMerge(
  gitDir: string,
  targetBranch: string,
  maxBehind: number,
  env?: NodeJS.ProcessEnv,
): Promise<SyncResult | null> {
  const result = { repoDir: gitDir, repoName: basename(gitDir), targetBranch, success: true };
  try {
    const workspace = { dir: gitDir, env };
    return await withPrivateWorktree(workspace, await readHead(workspace), async (tree) => {
      const git = prHeadGitWithEnv(mergeTreeEnv(tree));
      const target = await tree.fetch(targetBranch);
      const commitsBehind = Number(await git(tree.dir, ['rev-list', '--count', `${tree.head}..${target}`]));
      if (commitsBehind === 0) return { ...result, alreadyUpToDate: true };
      if (!(commitsBehind <= maxBehind)) return null;
      await git(tree.dir, ['merge-tree', '--write-tree', tree.head, target]);
      return { ...result, commitsBehind, mergeBase: await git(tree.dir, ['merge-base', tree.head, target]) };
    });
  } catch {
    return null;
  }
}

export type PrHeadSync =
  | { kind: 'at-pr-head' }
  | { kind: 'ahead' }
  | { kind: 'not-on-branch'; current: string }
  | { kind: 'no-pr-branch' }
  | { kind: 'moved'; mode: 'fast-forward' | 'reset'; from: string; to: string }
  | { kind: 'refused'; reason: 'diverged' | 'dirty-workspace' | 'fetch-failed' | 'git-failed'; detail: string };

/** Runs git with argv in `cwd`; resolves trimmed stdout; rejects on a non-zero exit. */
export type PrHeadGit = (cwd: string, args: string[]) => Promise<string>;

const PR_HEAD_READS = new Set(['ls-remote', 'merge-base', 'rev-list', 'rev-parse', 'status']);

/** A read starts in the spawn helper; a fetch, a merge or a reset must not run twice, so it never does (PAN-7253). */
async function runPrHeadGit(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  const reads = PR_HEAD_READS.has(args[0]!) || args.join(' ') === 'branch --show-current';
  return (await (reads ? execFileRead : execFileAsync)('git', args, { cwd, encoding: 'utf-8', timeout: 60_000, ...(env ? { env } : {}) })).stdout;
}

const defaultGit: PrHeadGit = async (cwd, args) => (await runPrHeadGit(cwd, args)).trim();

/** PAN-6772: `PrHeadGit` through a root's trusted git environment. */
export function prHeadGitWithEnv(env: NodeJS.ProcessEnv): PrHeadGit {
  return async (cwd, args) => (await runPrHeadGit(cwd, args, env)).trim();
}

/** The trusted git environment of one workspace root; throws when it is refused. */
export type ResolveRootGitEnv = (issueId: string, root: WorkspaceRepoRoot) => Promise<NodeJS.ProcessEnv>;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * PAN-5925: whether the only uncommitted tracked change, staged or not, is the
 * issue's own continue file, which Overdeck writes itself. Reads
 * `git status --porcelain` untrimmed (the trimmed `PrHeadGit` output would lose
 * the leading status space of the first line) and judges it with
 * `hasChangesBeyondContinueFile`, which sees index and worktree changes alike.
 */
async function onlyContinueFileDirty(dir: string, issueId: string, env: NodeJS.ProcessEnv | undefined): Promise<boolean> {
  const stdout = await runPrHeadGit(dir, ['status', '--porcelain', '--untracked-files=no'], env);
  return stdout.trim().length > 0 && !hasChangesBeyondContinueFile(stdout, issueId);
}

/**
 * Bring one repo root to its PR head (`origin/<source>`), or say why not. Never throws.
 * `issueId` (PAN-5925) lets a fast-forward proceed past the issue's own
 * uncommitted continue file: `merge --ff-only` keeps it, and refuses by
 * itself if the incoming commits touch it. A reset would discard it, so a
 * reset still refuses any dirt. `env` (PAN-6772) is the root's trusted git
 * environment for the untrimmed status read; `git` should run with it too.
 */
export async function syncWorkspaceToPrHead(
  dir: string,
  source: string,
  target: string,
  git: PrHeadGit = defaultGit,
  issueId?: string,
  env?: NodeJS.ProcessEnv,
): Promise<PrHeadSync> {
  try {
    const current = await git(dir, ['branch', '--show-current']);
    if (current !== source) return { kind: 'not-on-branch', current };
    try {
      await fetchAgain(() => git(dir, ['fetch', 'origin', target, `+refs/heads/${source}:refs/remotes/origin/${source}`]));
    } catch (err) {
      const listed = await git(dir, ['ls-remote', '--heads', 'origin', source]).catch(() => null);
      if (listed === '') return { kind: 'no-pr-branch' };
      return { kind: 'refused', reason: 'fetch-failed', detail: `could not fetch ${source} from origin: ${errorMessage(err)}` };
    }
    const remote = `refs/remotes/origin/${source}`;
    const head = await git(dir, ['rev-parse', 'HEAD']);
    const prHead = await git(dir, ['rev-parse', remote]);
    if (head === prHead) return { kind: 'at-pr-head' };
    const isAncestor = (a: string, b: string) =>
      git(dir, ['merge-base', '--is-ancestor', a, b]).then(() => true, () => false);
    if (await isAncestor(remote, 'HEAD')) return { kind: 'ahead' };

    const behind = await isAncestor('HEAD', remote);
    if (!behind) {
      const localOnly = await git(dir, ['rev-list', '--no-merges', 'HEAD', `^${remote}`, `^refs/remotes/origin/${target}`]);
      if (localOnly) {
        const shas = localOnly.split('\n').map((sha) => sha.slice(0, 12));
        return {
          kind: 'refused',
          reason: 'diverged',
          detail: `the workspace and the PR head ${prHead.slice(0, 12)} both have commits the other lacks; `
            + `local-only commits: ${shas.join(', ')}. Push them to ${source} (merge origin/${source} first), `
            + 'or drop them, so the workspace matches the PR head.',
        };
      }
    }
    const dirty = Boolean(await git(dir, ['status', '--porcelain', '--untracked-files=no']));
    if (dirty && !(behind && issueId && await onlyContinueFileDirty(dir, issueId, env))) {
      return {
        kind: 'refused',
        reason: 'dirty-workspace',
        detail: `the workspace is at ${head.slice(0, 12)}, the PR head is ${prHead.slice(0, 12)}, and the workspace has `
          + 'uncommitted changes to tracked files. Commit and push them, or discard them, so it can move to the PR head.',
      };
    }
    if (behind) await git(dir, ['merge', '--ff-only', remote]);
    else await git(dir, ['reset', '--hard', remote]);
    return { kind: 'moved', mode: behind ? 'fast-forward' : 'reset', from: head, to: prHead };
  } catch (err) {
    return { kind: 'refused', reason: 'git-failed', detail: `could not move to ${source}: ${errorMessage(err)}` };
  }
}

/**
 * Bring every repo root of the workspace to its PR head before verification.
 * Returns one failed `SyncResult` per refused root, for the runner's
 * `sync-target-branch` failure path. Never throws.
 */
export async function syncWorkspaceRootsToPrHead(
  issueId: string,
  workspacePath: string,
  logPrefix: string,
  deps: { roots?: WorkspaceRepoRoot[]; git?: PrHeadGit; journal?: typeof appendPipelineEntry; resolveGitEnv?: ResolveRootGitEnv } = {},
): Promise<SyncResult[]> {
  if (issueStaysLocal(issueId)) return []; // PAN-8021: there is no pull request, so the workspace's own commit is verified.
  let roots: WorkspaceRepoRoot[];
  try {
    roots = deps.roots ?? resolveWorkspaceRepoRoots(issueId, workspacePath);
  } catch {
    return [];
  }
  const journal = deps.journal ?? appendPipelineEntry;
  const failures: SyncResult[] = [];
  for (const root of roots) {
    // PAN-6944: a wrapper or members root is named by its key (member worktrees share a basename).
    const keyed = isKeyedRoot(root);
    const repoName = keyed ? root.repoKey : basename(root.dir);
    let git = deps.git;
    let env: NodeJS.ProcessEnv | undefined;
    if (!git) {
      try {
        env = await (deps.resolveGitEnv ?? workspaceRootGitEnv)(issueId, root);
      } catch (err) {
        console.log(`[${logPrefix}] ${repoName}: ${errorMessage(err)}`);
        failures.push({ repoDir: root.dir, repoName, targetBranch: root.sourceBranch, success: false, errorOutput: errorMessage(err) });
        continue;
      }
      git = prHeadGitWithEnv(env);
    }
    const outcome = await syncWorkspaceToPrHead(root.dir, root.sourceBranch, root.targetBranch, git, issueId, env);
    if (outcome.kind === 'moved') {
      console.log(`[${logPrefix}] ${repoName}: moved ${outcome.from.slice(0, 12)} → PR head ${outcome.to.slice(0, 12)} (${outcome.mode})`);
      journal(workspacePath, {
        type: 'workspace.synced-to-pr-head',
        issueId,
        source: logPrefix,
        data: { branch: root.sourceBranch, from: outcome.from, to: outcome.to, mode: outcome.mode, ...(keyed ? { repo: root.repoKey } : {}) },
      });
    } else if (outcome.kind === 'refused') {
      console.log(`[${logPrefix}] ${repoName}: not moved to the PR head (${outcome.reason}): ${outcome.detail}`);
      failures.push({
        repoDir: root.dir,
        repoName,
        targetBranch: root.sourceBranch,
        success: false,
        errorOutput: `Verification checks the PR head, and the workspace is not at it (${outcome.reason}): ${outcome.detail}`,
      });
    }
  }
  return failures;
}

/**
 * PAN-5760: the PR head of every repo root as one short identity
 * (`<repoKey>@<sha8>` per root in a polyrepo, the bare sha8 otherwise). Only
 * the agent's pushes move it. Verification's own merge of `origin/<target>`
 * does not, and neither does the unpushed merge commit a deferred run leaves
 * in the workspace. Reads the remote-tracking refs `syncWorkspaceRootsToPrHead`
 * fetched. Undefined for a degraded polyrepo (its wrapper is not the code,
 * PAN-3254) or when no root has a PR branch. Never throws.
 */
export async function readPrHeadIdentity(
  issueId: string,
  workspacePath: string,
  deps: { roots?: WorkspaceRepoRoot[]; git?: PrHeadGit; resolveGitEnv?: ResolveRootGitEnv } = {},
): Promise<string | undefined> {
  let roots: WorkspaceRepoRoot[];
  try {
    roots = deps.roots ?? resolveWorkspaceRepoRoots(issueId, workspacePath);
  } catch {
    return undefined;
  }
  if (roots.some((root) => root.degradedPolyrepo)) return undefined;
  const composite = roots.some((root) => layoutOfRoot(root) !== 'single');
  const heads: string[] = [];
  // PAN-8021: verification adds no commit there, so the local branch says the same.
  const refs = issueStaysLocal(issueId) ? 'refs/heads' : 'refs/remotes/origin';
  for (const root of roots) {
    // PAN-6772: a root refused its trusted git dir gives no identity at all.
    let git = deps.git;
    if (!git) {
      try {
        git = prHeadGitWithEnv(await (deps.resolveGitEnv ?? workspaceRootGitEnv)(issueId, root));
      } catch {
        return undefined;
      }
    }
    try {
      const sha = (await git(root.dir, ['rev-parse', '--verify', `${refs}/${root.sourceBranch}`])).slice(0, 8);
      if (sha) heads.push(composite ? `${root.repoKey}@${sha}` : sha);
    } catch { /* no PR branch for this root — omit it */ }
  }
  return heads.length > 0 ? heads.join(' ') : undefined;
}
