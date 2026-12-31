/**
 * PAN-6944: tearing down the worktrees of an issue that spans registered
 * projects. The home workspace sits at `workspaces/feature-<issue>`; each
 * member worktree at `workspaces/.members/<key>/feature-<issue>`, a worktree of
 * that member's own registered clone. The three teardown doors (the
 * closed-issue reaper, `teardownWorkspace` and `removeWorkspace`) ask
 * {@link checkSpanningTeardown} before anything destructive and, when it says
 * `ready`, call {@link removeMemberWorktrees} before they remove the home.
 *
 * The gate refuses, and the caller keeps every worktree, unless all of these hold:
 * - every member's own PR is proven merged on its forge (`verifyEveryMemberPr`);
 * - no worktree holds local changes, untracked files, precious ignored files,
 *   an operation in progress or commits on no kept branch
 *   (`checkWorkspaceUncommittedWork`, which walks the member roots too);
 * - no worktree's HEAD holds a commit outside the merged change: `git rev-list
 *   HEAD --not origin/<target> <merged PR head>` is empty. The local feature
 *   branch does not count as holding a commit, since a commit made on it after
 *   the merge was never reviewed. The merged head is fetched first when it is
 *   missing locally. A commit that changes only planning notes does not count
 *   (PAN-8279, `pathsNeedingReview`): the merge door leaves such commits in
 *   the workspace;
 * - a member worktree never outlives the home: a missing home with a member
 *   left behind is refused.
 * Every failure, a thrown membership read included, is a refusal with a reason.
 *
 * Removal runs `git worktree remove --force` from each member's registered
 * clone, members in record order, and stops at the first failure, so the
 * caller keeps the home. `--force` because the gate already judged the files
 * (it tolerates pipeline exhaust such as `.pan/test/`, which a plain remove
 * refuses); a locked worktree still refuses. There is no `rm` fallback, and only an empty
 * `.members/<key>` folder is removed (never recursively): other issues'
 * worktrees live there. A retry needs no stored progress: a member whose
 * folder is gone is skipped, and a stale entry in its clone's worktree list is
 * pruned. The membership record and the merge set are never touched, so the
 * member identities and PR links stay readable after teardown.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { rmdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { promisify } from 'node:util';

import { changedGitlinks, parseGitlinks, parseRawDiffZ, pathsNeedingReview } from '../cloister/bookkeeping-paths.js';
import { verifyEveryMemberPr } from '../cloister/merge-completeness.js';
import { workspaceRootGitEnv } from '../git/trusted-git-env.js';
import { cleanRemovalEnv, worktreeAdminDir } from '../git/worktree-admin.js';
import { issueMemberRoots, type IssueMemberRoot } from '../workspaces/closed-issue-workspaces.js';
import { checkWorkspaceUncommittedWork } from '../workspaces/uncommitted-work.js';
import { hasRegisteredMembers, resolveIssueMembers } from './issue-members.js';

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 30_000;
/** `ls-tree -r` of a large repository is far past the 1 MiB default. */
const GIT_MAX_BUFFER = 256 * 1024 * 1024;
const FULL_SHA = /^[0-9a-f]{40}$/i;

export type SpanningTeardownGate =
  /** Not a spanning issue: the caller tears down as before. */
  | { kind: 'ordinary' }
  /** Keep every worktree. */
  | { kind: 'refused'; reason: string }
  /** Remove `members` (home excluded) with {@link removeMemberWorktrees}, then the home. */
  | { kind: 'ready'; members: IssueMemberRoot[] };

export interface MemberWorktreeRemoval {
  /** One line per member worktree removed or pruned. */
  actions: string[];
  /** Set when a removal failed; the caller keeps the home and every member not yet removed. */
  failure?: string;
}

function errorLine(err: unknown): string {
  const stderr = err && typeof err === 'object' && 'stderr' in err ? String((err as { stderr?: unknown }).stderr ?? '').trim() : '';
  return (stderr || (err instanceof Error ? err.message : String(err))).split('\n')[0] ?? '';
}

function lines(stdout: string): string[] {
  return stdout.split('\n').map((line) => line.trim()).filter(Boolean);
}

/** PAN-8279: true for a commit with one parent whose own change is only planning notes, which need no review. */
async function isPlanningNote(git: (args: string[]) => Promise<string>, commit: string): Promise<boolean> {
  const parents = (await git(['rev-list', '--parents', '-n', '1', commit])).trim().split(/\s+/).slice(1);
  if (parents.length !== 1) return false;
  const touched = parseRawDiffZ(await git(['diff-tree', '-r', '-z', '--raw', '--no-renames', '--ignore-submodules=none', parents[0]!, commit]));
  if (touched.length === 0 || pathsNeedingReview(touched).length > 0) return false;
  // Submodule pointers are read from the trees too, as the merge door does: no ignore setting hides one there.
  const links = async (tree: string) => parseGitlinks(await git(['ls-tree', '-r', '-z', tree]));
  return changedGitlinks(await links(parents[0]!), await links(commit)).length === 0;
}

/** Why `dir`'s HEAD holds a commit outside the merged change, or null. Throws when git cannot tell. */
async function commitsOutsideMergedChange(
  issueId: string,
  root: { key: string; dir: string },
  targetBranch: string,
  mergedHead: string | undefined,
): Promise<string | null> {
  const where = `member ${root.key} (${root.dir})`;
  if (!mergedHead || !FULL_SHA.test(mergedHead)) {
    return `cannot tell which commits ${where} merged: the forge reported no head commit for its merged PR`;
  }
  const env = await workspaceRootGitEnv(issueId, { repoKey: root.key, dir: root.dir });
  const git = async (args: string[]): Promise<string> => (await execFileAsync('git', ['--no-optional-locks', '--no-replace-objects', ...args], {
    cwd: root.dir, env, encoding: 'utf8', timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER,
  })).stdout;
  const present = await git(['cat-file', '-e', `${mergedHead}^{commit}`]).then(() => true, () => false);
  if (!present) await git(['fetch', '--no-tags', '--quiet', 'origin', mergedHead]);
  const commits: string[] = [];
  for (const commit of lines(await git(['rev-list', 'HEAD', '--not', `refs/remotes/origin/${targetBranch}`, mergedHead]))) {
    if (!await isPlanningNote(git, commit)) commits.push(commit);
  }
  if (commits.length === 0) return null;
  const shown = commits.slice(0, 5).map((sha) => sha.slice(0, 12)).join(', ');
  return `${where} holds ${commits.length} commit(s) outside its merged PR (head ${mergedHead.slice(0, 12)}) and origin/${targetBranch}: ${shown}`;
}

/**
 * Whether the worktrees of `issueId`, whose home workspace is `homeWorkspacePath`, may be torn down.
 * `ordinary` for an issue that spans no registered projects; see the module header for the rest.
 */
export async function checkSpanningTeardown(
  issueId: string,
  homeWorkspacePath: string,
  options: { tmpIsKept?: boolean } = {},
): Promise<SpanningTeardownGate> {
  const refused = (reason: string): SpanningTeardownGate => ({ kind: 'refused', reason });
  try {
    if (!hasRegisteredMembers(issueId)) return { kind: 'ordinary' };
  } catch (err) {
    return refused(`cannot read the member projects of ${issueId}: ${errorLine(err)}`);
  }
  try {
    const resolved = resolveIssueMembers(issueId) ?? [];
    const members = issueMemberRoots(issueId, homeWorkspacePath);
    const proof = await verifyEveryMemberPr(issueId);
    if (!proof.merged) return refused(proof.reason);

    if (!existsSync(homeWorkspacePath)) {
      const left = members.filter((member) => existsSync(member.dir)).map((member) => `${member.key} (${member.dir})`);
      if (left.length > 0) return refused(`the home workspace ${homeWorkspacePath} is gone but member worktrees remain: ${left.join(', ')}`);
      return { kind: 'ready', members };
    }

    const work = await checkWorkspaceUncommittedWork(homeWorkspacePath, issueId, undefined, options);
    if (!work.clean) return refused(work.reason);

    const heads = new Map(proof.repos.map((repo) => [repo.repoKey, repo.mergedHeadSha]));
    const roots = [{ key: resolved[0]!.key, dir: homeWorkspacePath }, ...members];
    for (const root of roots) {
      if (!existsSync(root.dir)) continue;
      const member = resolved.find((candidate) => candidate.key === root.key);
      if (!member) return refused(`member ${root.key} is not in the membership record of ${issueId}`);
      const outside = await commitsOutsideMergedChange(issueId, root, member.entry.targetBranch, heads.get(root.key));
      if (outside) return refused(outside);
    }
    return { kind: 'ready', members };
  } catch (err) {
    return refused(`cannot check the member worktrees of ${issueId}: ${errorLine(err)}`);
  }
}

async function listsWorktree(adminDir: string, dir: string): Promise<boolean> {
  const { stdout } = await execFileAsync('git', ['worktree', 'list', '--porcelain'], { cwd: adminDir, encoding: 'utf8', timeout: GIT_TIMEOUT_MS });
  return lines(stdout).some((line) => line.startsWith('worktree ') && resolve(line.slice('worktree '.length)) === resolve(dir));
}

/** Removes `.members/<key>` and then `.members` when each is empty; never recursive. */
export async function removeEmptyParents(dir: string): Promise<void> {
  const keyDir = dirname(dir);
  for (const parent of [keyDir, dirname(keyDir)]) {
    try {
      await rmdir(parent);
    } catch {
      return;
    }
  }
}

/**
 * Removes each member worktree through its own registered clone, in order, and stops at the first
 * failure. Call only after {@link checkSpanningTeardown} returned `ready`, and remove the home after.
 */
export async function removeMemberWorktrees(members: readonly IssueMemberRoot[]): Promise<MemberWorktreeRemoval> {
  const actions: string[] = [];
  for (const member of members) {
    const where = `member ${member.key} worktree ${member.dir}`;
    try {
      const adminDir = await worktreeAdminDir(member.projectPath);
      if (existsSync(member.dir)) {
        const env = await cleanRemovalEnv(member.dir);
        await execFileAsync('git', ['worktree', 'remove', '--force', member.dir], { cwd: adminDir, timeout: GIT_TIMEOUT_MS, ...(env ? { env } : {}) });
        actions.push(`removed ${where}`);
      } else if (await listsWorktree(adminDir, member.dir)) {
        await execFileAsync('git', ['worktree', 'prune'], { cwd: adminDir, timeout: GIT_TIMEOUT_MS });
        actions.push(`pruned the stale entry of ${where}`);
      }
    } catch (err) {
      return { actions, failure: `could not remove ${where}: ${errorLine(err)}` };
    }
    await removeEmptyParents(member.dir);
  }
  return { actions };
}
