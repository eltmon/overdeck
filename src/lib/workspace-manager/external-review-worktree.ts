/**
 * Review of a worktree that `pan start` did not create (PAN-7003).
 *
 * `pan review request <id> --workspace <path> [--branch <name>]` points the
 * reviews of an issue at a worktree somebody made by hand, on a branch named by
 * the team's own convention. The association is one fact, kept where the other
 * "this issue is on that branch" facts live: the home entry of the issue's
 * membership record (`issue-members.ts`, `branch` plus `reviewWorktree`). It
 * lives outside every checkout, so an isolated agent cannot write it.
 *
 * Overdeck does not own the folder. This module only reads it, and the readers
 * of the record keep every cleanup path away from it
 * (`isExternalReviewWorktree`). What Overdeck does there is what a review
 * needs: it runs the quality gates, writes its own untracked files
 * (`.overdeck/`, `.pan/review/`, `.pan/feedback/`) and pushes the branch,
 * without force. It never merges, resets, commits, switches or deletes.
 *
 * The checks ask the project's registered checkout which worktrees it has,
 * never the folder itself, so a decoy `.git` proves nothing. They run on every
 * request, not only the first: the folder can move or change branch between two
 * reviews, and Overdeck must not review something else in silence.
 */
import { execFile } from 'node:child_process';
import { readdir, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, sep } from 'node:path';
import { promisify } from 'node:util';

import { getAgentState } from '../agents/agent-state-read.js';
import { hostGitEnv } from '../git/folder-git.js';
import { getMergeSet, upsertMergeSet } from '../merge-set.js';
import { getRepoTargetBranch, resolveProjectReposForIssue } from '../project-repos.js';
import { getProjectSync, listProjectsSync, resolveProjectFromIssueSync, type ProjectConfig } from '../projects.js';
import {
  externalReviewCheckout,
  homeWorkspacePath,
  issueMembersDir,
  isPlainBranchName,
  memberRepositoryIdentity,
  readIssueMembersSync,
  updateIssueMembers,
  type ExternalReviewCheckout,
  type IssueMemberEntry,
} from './issue-members.js';
import { ensureOwnedExcludeBlock } from './sync-exclude.js';
import { RALLY_ID } from '../issue-id-pattern.js';

const execFileAsync = promisify(execFile);

/** Overdeck's own files in the folder, kept out of its owner's `git status`. */
const REVIEW_FILE_PATTERNS = ['/.overdeck/', '/.pan/review/', '/.pan/feedback/'];

export type ExternalReviewRefusalReason =
  | 'invalid-input' | 'no-project' | 'polyrepo' | 'member-projects' | 'agent-running'
  | 'missing' | 'primary-checkout' | 'overdeck-workspace' | 'other-issue' | 'not-a-worktree'
  | 'detached' | 'wrong-branch' | 'target-branch' | 'unsafe-branch' | 'unrelated-history';

export interface ExternalReviewRefusal {
  ok: false;
  reason: ExternalReviewRefusalReason;
  error: string;
  hint: string;
}

export type ExternalReviewCheck =
  /** `pipeline`: the path is the issue's own pipeline workspace, so there is nothing external about it. */
  | { ok: true; kind: 'external' | 'pipeline'; checkout: ExternalReviewCheckout; entry?: IssueMemberEntry }
  | ExternalReviewRefusal;

export interface ExternalReviewDeps {
  /** Git in the registered checkout; resolves stdout, rejects on a non-zero exit. */
  git?: (args: readonly string[], cwd: string) => Promise<string>;
  /** True while a work agent for the issue runs. */
  workAgentRunning?: (issueId: string) => boolean;
}

async function defaultGit(args: readonly string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync('git', [...args], { cwd, env: await hostGitEnv(cwd), encoding: 'utf-8', timeout: 15_000 });
  return stdout.trim();
}

function defaultWorkAgentRunning(issueId: string): boolean {
  const status = getAgentState(`agent-${issueId.toLowerCase()}`)?.status;
  return status === 'running' || status === 'starting';
}

const real = (path: string): Promise<string | null> => realpath(path).catch(() => null);
const inside = (path: string, folder: string): boolean => path === folder || path.startsWith(folder + sep);

interface ListedWorktree {
  path: string;
  /** Null for a detached HEAD, which a rebase in progress also has. */
  branch: string | null;
}

/** `git worktree list --porcelain`, main worktree first. */
function parseWorktreeList(porcelain: string): ListedWorktree[] {
  return porcelain.split(/\n\s*\n/).flatMap((block) => {
    const lines = block.split('\n');
    const path = lines.find((line) => line.startsWith('worktree '))?.slice('worktree '.length);
    const ref = lines.find((line) => line.startsWith('branch '))?.slice('branch '.length);
    return path ? [{ path, branch: ref?.replace(/^refs\/heads\//, '') ?? null }] : [];
  });
}

/** The issue a pipeline branch (`feature/<id>`, `strike/<id>`, `bypass/<id>`) belongs to, upper-case, or null. */
function pipelineBranchIssue(branch: string): string | null {
  return new RegExp(`^(?:feature|strike|bypass)/(${RALLY_ID}|[a-z][a-z0-9]*-\\d+)$`, 'i').exec(branch)?.[1]?.toUpperCase() ?? null;
}

/**
 * Whether reviews of `issueId` may read the worktree at `request.path`. Reads
 * only. Every refusal has its own reason, message and fix.
 */
export async function checkExternalReviewWorktree(
  issueId: string,
  request: { path: string; branch?: string },
  deps: ExternalReviewDeps = {},
): Promise<ExternalReviewCheck> {
  const id = issueId.toUpperCase();
  const git = deps.git ?? defaultGit;
  const refuse = (reason: ExternalReviewRefusalReason, error: string, hint: string): ExternalReviewRefusal => ({ ok: false, reason, error, hint });
  const { path } = request;

  if (!isAbsolute(path)) {
    return refuse('invalid-input', `--workspace must be an absolute path, not ${JSON.stringify(path)}`, 'Pass the full path of the worktree.');
  }
  const resolved = resolveProjectFromIssueSync(id);
  const config = resolved ? getProjectSync(resolved.projectKey) : null;
  if (!resolved || !config) {
    return refuse('no-project', `no registered project owns ${id}`, 'Register the project with pan project add, then ask again.');
  }
  if (config.workspace?.type === 'polyrepo' || (config.workspace?.repos?.length ?? 0) > 1) {
    return refuse('polyrepo', `${resolved.projectKey} is a polyrepo project, and one worktree cannot hold a review of it`, `Run pan workspace create ${id} and build there.`);
  }
  const record = readIssueMembersSync(id);
  if ((record?.members.length ?? 0) > 1 || record?.members[0]?.adopted) {
    return refuse('member-projects', `${id} tracks member projects or adopted PRs, so it has its own recorded branches`, `Run pan review request ${id} without --workspace.`);
  }
  if ((deps.workAgentRunning ?? defaultWorkAgentRunning)(id)) {
    return refuse('agent-running', `a work agent for ${id} is running in its pipeline workspace`, `Stop it first with pan kill ${id}, or let it finish.`);
  }

  const folder = await real(path);
  if (!folder || !(await stat(folder).then((info) => info.isDirectory(), () => false))) {
    return refuse('missing', `${path} is not an existing folder`, `Pass the path of the worktree that holds the work: pan review request ${id} --workspace <path>.`);
  }
  const checkout = await real(config.path);
  if (!checkout) return refuse('no-project', `the registered checkout ${config.path} of ${resolved.projectKey} does not exist`, 'Fix the project path, then ask again.');
  if (folder === checkout) {
    return refuse('primary-checkout', `${path} is the primary checkout of ${resolved.projectKey}`, 'Give the branch a git worktree of its own and pass that path.');
  }

  let worktrees: ListedWorktree[];
  try {
    worktrees = parseWorktreeList(await git(['worktree', 'list', '--porcelain'], config.path));
  } catch (error) {
    return refuse('not-a-worktree', `could not list the worktrees of ${config.path}: ${(error as Error).message}`, `Check that repository with git -C ${config.path} worktree list.`);
  }
  const located = await Promise.all(worktrees.map(async (worktree) => ({ ...worktree, real: await real(worktree.path) })));
  if (located[0]?.real === folder) {
    return refuse('primary-checkout', `${path} is the primary checkout of the repository of ${resolved.projectKey}`, 'Give the branch a git worktree of its own and pass that path.');
  }
  const own = await real(homeWorkspacePath(config, id));
  if (folder !== own) {
    const roots = await Promise.all(listProjectsSync().map(({ config: project }) => real(join(project.path, project.workspace?.workspaces_dir || 'workspaces'))));
    if (roots.some((root) => root !== null && inside(folder, root))) {
      return refuse('overdeck-workspace', `${path} is inside a workspaces folder that Overdeck manages, and it is not the workspace of ${id}`, 'Pass a worktree you made yourself, outside that folder.');
    }
  }
  const worktree = located.find((candidate) => candidate.real === folder);
  if (!worktree) {
    const enclosing = located.slice(1).find((candidate) => candidate.real !== null && inside(folder, candidate.real));
    return refuse(
      'not-a-worktree',
      `${path} is not a git worktree of ${config.path}, the repository registered for ${id}`,
      enclosing ? `It is a folder inside the worktree ${enclosing.path}; pass that path.` : 'A separate clone does not count: the folder must be a git worktree made from the registered repository.',
    );
  }
  if (worktree.branch === null) {
    return refuse('detached', `${path} has a detached HEAD, so there is no branch to review`, `Finish any rebase there, switch to the branch (git -C ${path} switch <branch>), then ask again.`);
  }
  const { branch } = worktree;
  if (request.branch !== undefined && request.branch !== branch) {
    return refuse('wrong-branch', `${path} is on ${branch}, not ${request.branch}`, `Overdeck never switches the branch of a worktree it does not own. Switch it yourself, or run pan review request ${id} --workspace ${path} to review ${branch}.`);
  }
  if (!isPlainBranchName(branch)) {
    return refuse('unsafe-branch', `the branch name ${JSON.stringify(branch)} has characters Overdeck does not pass to git and the forge`, 'Rename the branch to letters, digits, dots, dashes, underscores and slashes.');
  }
  if (folder === own) return { ok: true, kind: 'pipeline', checkout: { path: folder, branch } };

  const targetBranch = getRepoTargetBranch(config.workspace?.repos?.[0], config);
  const defaultBranch = config.workspace?.default_branch ?? targetBranch;
  if (branch === targetBranch || branch === defaultBranch) {
    return refuse('target-branch', `${path} is on ${branch}, the branch the work would merge into`, 'Put the work on a branch of its own.');
  }
  const branchIssue = pipelineBranchIssue(branch);
  if (branchIssue && branchIssue !== id) {
    return refuse('other-issue', `${path} is on ${branch}, the pipeline branch of ${branchIssue}`, `Run pan review request ${branchIssue}, or pass the worktree of ${id}.`);
  }
  const claimedBy = await issueReviewedFrom(folder, branch, id);
  if (claimedBy) {
    return refuse('other-issue', `${path} is already the review worktree of ${claimedBy}`, `One worktree holds the work of one issue. Pass the worktree of ${id}.`);
  }
  // `origin/<target>` first: the local branch of that name may be far behind.
  let baseSha = '';
  for (const base of [`refs/remotes/origin/${targetBranch}`, `refs/heads/${targetBranch}`]) {
    baseSha ||= await git(['merge-base', `refs/heads/${branch}`, base], config.path).catch(() => '');
  }
  if (!baseSha) {
    return refuse('unrelated-history', `${branch} shares no commit with ${targetBranch}, so there is no diff to review`, `Run git -C ${config.path} fetch origin ${targetBranch}, then ask again.`);
  }
  const originUrl = await git(['remote', 'get-url', 'origin'], config.path).catch(() => '');
  return {
    ok: true,
    kind: 'external',
    checkout: { path: folder, branch },
    entry: {
      key: resolved.projectKey,
      repository: memberRepositoryIdentity(config as Pick<ProjectConfig, 'github_repo' | 'gitlab_repo'>, originUrl),
      defaultBranch,
      targetBranch,
      state: 'ready',
      baseSha,
      branch,
      reviewWorktree: folder,
    },
  };
}

/**
 * Another issue whose reviews read `folder` on `branch`, or null. A folder that has moved on to
 * another branch since is free again. Unreadable records of other issues name nothing here.
 */
async function issueReviewedFrom(folder: string, branch: string, exceptIssue: string): Promise<string | null> {
  const names = await readdir(issueMembersDir()).catch(() => [] as string[]);
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const other = name.slice(0, -'.json'.length).toUpperCase();
    if (other === exceptIssue) continue;
    try {
      const recorded = externalReviewCheckout(other);
      if (recorded?.branch === branch && (await real(recorded.path)) === folder) return other;
    } catch {
      // That issue's own doors report its damaged record.
    }
  }
  return null;
}

/** A merge set stored before the branch changed names the old branch and its PR; the next review looks up the new one. */
function retargetMergeSet(issueId: string): void {
  const stored = getMergeSet(issueId);
  const sourceBranch = resolveProjectReposForIssue(issueId)?.[0]?.sourceBranch;
  const [repo] = stored?.repos ?? [];
  if (!stored || !repo || !sourceBranch || stored.repos.length !== 1 || repo.sourceBranch === sourceBranch) return;
  const { artifactUrl: _url, artifactId: _id, ...rest } = repo;
  upsertMergeSet({ ...stored, updatedAt: new Date().toISOString(), repos: [{ ...rest, sourceBranch }] });
}

/** Removes the recorded worktree, when there is one and it is on `branch` (any branch when not given). */
async function dropReviewWorktree(issueId: string, branch?: string): Promise<void> {
  await updateIssueMembers(issueId, (current) => {
    const home = current?.members[0];
    if (!current || !home?.reviewWorktree || (branch !== undefined && home.branch !== branch)) return null;
    const { reviewWorktree: _worktree, branch: _branch, ...rest } = home;
    return { ...current, members: [rest] };
  });
}

/**
 * PAN-7222: the pull request on `branch` was merged or closed, so reviews of the
 * issue no longer read its worktree. The folder and the branch stay as they are.
 * True when that worktree was the recorded one.
 */
export async function forgetExternalReviewWorktree(issueId: string, branch: string): Promise<boolean> {
  const id = issueId.toUpperCase();
  if (externalReviewCheckout(id)?.branch !== branch) return false;
  await dropReviewWorktree(id, branch);
  retargetMergeSet(id);
  return true;
}

/**
 * Check the requested worktree and record it, so this review and every later
 * one of the issue reads it. The issue's own pipeline workspace drops the
 * association instead.
 */
export async function recordExternalReviewWorktree(
  issueId: string,
  request: { path: string; branch?: string },
  deps: ExternalReviewDeps = {},
): Promise<ExternalReviewCheck> {
  const id = issueId.toUpperCase();
  const check = await checkExternalReviewWorktree(id, request, deps);
  if (!check.ok) return check;
  const { entry } = check;
  if (entry) await updateIssueMembers(id, (current) => ({ version: 1, issue: current?.issue ?? id, home: entry.key, members: [entry] }));
  else await dropReviewWorktree(id);
  retargetMergeSet(id);
  if (check.kind === 'external') {
    const excluded = await ensureOwnedExcludeBlock(check.checkout.path, 'review', REVIEW_FILE_PATTERNS);
    if (excluded.warning) console.warn(`[review] ${id}: Overdeck's files in ${check.checkout.path} are not hidden from git status: ${excluded.warning}`);
  }
  return check;
}

/**
 * The recorded external worktree of the issue, checked again: null when the
 * issue has none, a refusal when the folder is gone or no longer on the
 * recorded branch.
 */
export async function recheckExternalReviewWorktree(
  issueId: string,
  deps: ExternalReviewDeps = {},
): Promise<ExternalReviewCheck | null> {
  const recorded = externalReviewCheckout(issueId);
  return recorded ? checkExternalReviewWorktree(issueId, recorded, deps) : null;
}
