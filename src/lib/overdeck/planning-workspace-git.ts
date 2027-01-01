/**
 * The planning workspace's git, split out of planning-promotion.ts (PAN-6735), which re-exports it:
 * staging and committing the plan artifacts when planning completes, and how far host git may trust
 * the workspace's `.git` (`resolvePlanningWorkspaceGit`).
 */
import { execFile } from 'node:child_process';
import { existsSync, lstatSync } from 'node:fs';
import { readFile, realpath } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';

import { gitEnvForWorkspaceDir, resolveTrustedWorkspaceRepoRoots, type WorkspaceDirGit } from '../git/trusted-git-env.js';
import { getProjectSync, resolveProjectFromIssueSync } from '../projects.js';
import { planStaysOutOfGit } from '../projects/plan-place.js';
import { isPlainFolderIssue } from '../projects/plain-folder.js';
import { ensurePolyrepoWorkspaceGitignore, type PolyrepoWorkspaceRepoRef } from '../workspace-manager/polyrepo-gitignore.js';
import { isPreWorktreeMetadataOnlyDir } from '../workspace-manager/worktree-ops.js';
import { formatPlanFinalizedTrailer, planFinalizedHash } from '../xbrief/plan-finalized.js';
import { prepareLocalPlan } from './local-plan-prepare.js';

const execFileAsync = promisify(execFile);

export function completePlanningWorkspaceGitAddCommands(gitRoot: string): string[][] {
  const commands: string[][] = [];
  if (existsSync(join(gitRoot, '.pan'))) {
    commands.push(['add', '.pan/']);
  }
  // PAN-2386: the polyrepo scaffold .gitignore is created during workspace setup
  // but the workspace may not be a git repo yet, leaving it untracked. Stage it
  // as part of the planning commit so auto-start sees a clean tree.
  if (existsSync(join(gitRoot, '.gitignore'))) {
    commands.push(['add', '.gitignore']);
  }
  return commands;
}

/** PAN-6735: how host git runs at a planning workspace (`resolvePlanningWorkspaceGit`). */
export interface PlanningWorkspaceGit {
  /** The environment for git at the workspace; none for a polyrepo wrapper, which the host initialised. */
  readonly env?: NodeJS.ProcessEnv;
  /** How git may run in another repository the spec lives in (`gitEnvForWorkspaceDir`). */
  readonly gitFor: (dir: string) => Promise<WorkspaceDirGit>;
  /** The workspace's repository roots, each a worktree of its registered checkout. */
  readonly repoDirs: readonly string[];
  /** PAN-6135: a polyrepo project's member names (`workspace.repos[].name`); absent otherwise. */
  readonly polyrepoMembers?: readonly PolyrepoWorkspaceRepoRef[];
}

/** PAN-6135: a polyrepo project's member names for `issueId`; undefined for a monorepo or on any failure to resolve. */
function polyrepoMembersFor(issueId: string): readonly PolyrepoWorkspaceRepoRef[] | undefined {
  try {
    const resolved = resolveProjectFromIssueSync(issueId);
    const workspace = resolved ? getProjectSync(resolved.projectKey)?.workspace : undefined;
    if (workspace?.type !== 'polyrepo' || !workspace.repos?.length) return undefined;
    return workspace.repos.map((repo) => ({ name: repo.name }));
  } catch {
    return undefined;
  }
}

/**
 * PAN-6735: host git at a planning workspace runs only where Overdeck can trust the git dir. A
 * workspace that is itself a repository root runs through the git dir the registered checkout
 * records for it. A polyrepo wrapper runs plain git only when each member present resolves to a
 * worktree of its registered checkout (an absent member runs no git, PAN-6788): the workspace was
 * then created by Overdeck, which initialises the wrapper before any launch
 * (`initPolyrepoWorkspaceGitAsync`), so the sandbox write-denies its git dir. Any
 * other `.git` (one an isolated planning agent made in a pre-worktree metadata directory, say) is
 * refused: this throws, naming the directory.
 */
export async function resolvePlanningWorkspaceGit(gitRoot: string, issueId: string): Promise<PlanningWorkspaceGit> {
  const roots = await resolveTrustedWorkspaceRepoRoots(issueId, gitRoot);
  const top = roots.find((root) => root.dir === gitRoot);
  const members = polyrepoMembersFor(issueId);
  return {
    ...(top ? { env: top.gitEnv } : {}),
    ...(members ? { polyrepoMembers: members } : {}),
    gitFor: (dir) => gitEnvForWorkspaceDir(dir, gitRoot, roots),
    repoDirs: roots.map((root) => root.dir),
  };
}

/**
 * Git-init (when needed), stage, and commit the workspace planning artifacts,
 * then push when a remote exists.
 *
 * Skipped entirely for pre-worktree metadata-only directories (only `.pan/`
 * and/or `.overdeck/`): git-init'ing those leaves a staged `.git` that makes
 * `pan workspace create` refuse with "Workspace already exists" — and the
 * canonical spec was already committed on the state branch by the time this
 * runs. The `git init` stays for every other shape: a PAN-2386 polyrepo
 * scaffold created before PAN-6735 is not a git repo until this commit lands
 * (see the comment on completePlanningWorkspaceGitAddCommands); workspace
 * creation now initialises the wrapper before any launch.
 *
 * PAN-1728: with `specPath`, the commit holding the spec carries
 * `Plan-Finalized: <sha256>` — the reference the plan-integrity gate reads.
 * When the spec lives in a nested plan-home repo (polyrepo `pan_records.repo`),
 * the wrapper commit stays as before and a second commit there carries it.
 *
 * PAN-6735: `access` (`resolvePlanningWorkspaceGit`, resolved here when omitted) gives the git
 * environment of the workspace and of the spec's repository; an untrusted `.git` throws.
 */
export async function commitCompletePlanningWorkspaceGit(
  gitRoot: string,
  issueId: string,
  taskWarning: string | null,
  execImpl: typeof execFileAsync = execFileAsync,
  specPath?: string,
  access?: PlanningWorkspaceGit,
  /** PAN-7128: an issue whose plan stays out of git commits only the polyrepo wrapper's scaffold, never the spec's repository. */
  options: { skipSpecRepoCommit?: boolean } = {},
): Promise<{ taskWarning: string | null }> {
  if (isPreWorktreeMetadataOnlyDir(gitRoot)) {
    console.log('[complete-planning] workspace ' + gitRoot + ' is a pre-worktree metadata dir; skipping workspace git init/commit');
    return { taskWarning };
  }
  const git = access ?? await resolvePlanningWorkspaceGit(gitRoot, issueId);
  const inRoot = { cwd: gitRoot, encoding: 'utf-8' as const, ...(git.env ? { env: git.env } : {}) };

  // PAN-6135: a polyrepo wrapper whose setup never wrote its .gitignore would be committed with every
  // member untracked. Write it first. lstat, so a planted (even dangling) symlink is never written through.
  if (git.polyrepoMembers?.length && !hasEntry(join(gitRoot, '.gitignore'))) {
    ensurePolyrepoWorkspaceGitignore(gitRoot, git.polyrepoMembers);
  }

  const subject = `chore(plan): complete planning for ${issueId}`;
  const finalized = await planFinalizedTarget(gitRoot, issueId, specPath, execImpl, git.repoDirs);
  const isGitRepo = existsSync(join(gitRoot, '.git'));
  // PAN-6135: a git init with no .gitignore leaves a repository with zero commits and every member
  // untracked, and the work-agent start is refused as dirty. Leave such a root a plain directory.
  if (!isGitRepo && !isRegularFile(join(gitRoot, '.gitignore'))) {
    console.warn(`[complete-planning] ${gitRoot} has no .git and no regular .gitignore; skipped the workspace planning commit for ${issueId} (its .pan/, if any, stays uncommitted) rather than create a repository that would show every member untracked`);
  } else {
    if (!isGitRepo) {
      await execImpl('git', ['init'], inRoot);
    }

    for (const args of completePlanningWorkspaceGitAddCommands(gitRoot)) {
      await execImpl('git', args, inRoot);
    }

    try {
      await execImpl('git', ['diff', '--cached', '--quiet'], inRoot);
    } catch {
      const trailerArgs = finalized?.inGitRoot ? ['-m', finalized.trailer] : [];
      await execImpl('git', ['commit', '-m', subject, ...trailerArgs, '--no-verify'], inRoot);
    }
  }
  if (finalized && !finalized.inGitRoot && !options.skipSpecRepoCommit) {
    try {
      const specGit = await git.gitFor(finalized.specRepo);
      if (!specGit.run) throw new Error(specGit.reason);
      const inSpec = { cwd: finalized.specRepo, encoding: 'utf-8' as const, ...(specGit.env ? { env: specGit.env } : {}) };
      await execImpl('git', ['add', '.pan/'], inSpec);
      await execImpl('git', ['diff', '--cached', '--quiet'], inSpec).catch(async () => {
        await execImpl('git', ['commit', '-m', subject, '-m', finalized.trailer, '--no-verify'], inSpec);
      });
    } catch (error) {
      console.warn(`[complete-planning] Could not commit the ${issueId} spec in ${finalized.specRepo}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { taskWarning };
}

/**
 * PAN-7128: the planning commit, wherever the plan lives. An ordinary issue runs
 * `commitCompletePlanningWorkspaceGit` as before. An issue whose plan stays out of
 * git (`planStaysOutOfGit`: operator-push, or tickets kept apart from the code)
 * moves the finalized spec into the local plan store (`prepareLocalPlan`) and commits
 * nothing on its branch: only a polyrepo wrapper (a root that
 * is no repository root, so it has no remote) commits its scaffold, because the
 * start guard needs it clean. `planStaysLocal` tells the caller to skip the plan
 * artifact commit; an operator-push refuses on its own (`pushFeatureBranch`).
 * PAN-8091: in a project without Git the spec stays in the issue folder, whatever
 * `push_policy` says, and there is nothing to commit.
 */
export async function commitCompletePlanningForPolicy(
  gitRoot: string,
  issueId: string,
  taskWarning: string | null,
  specPath: string,
  access: PlanningWorkspaceGit | null,
): Promise<{ taskWarning: string | null; planStaysLocal: boolean }> {
  if (isPlainFolderIssue(issueId)) return { taskWarning, planStaysLocal: false };
  if (!planStaysOutOfGit(issueId)) {
    const committed = await commitCompletePlanningWorkspaceGit(gitRoot, issueId, taskWarning, undefined, specPath, access ?? undefined);
    return { ...committed, planStaysLocal: false };
  }
  await prepareLocalPlan({ issueId, workspacePath: gitRoot, specPath });
  if (access && !access.repoDirs.includes(gitRoot)) {
    await commitCompletePlanningWorkspaceGit(gitRoot, issueId, taskWarning, undefined, specPath, access, { skipSpecRepoCommit: true });
  }
  return { taskWarning, planStaysLocal: true };
}

/** PAN-6135: true when `path` exists, a symlink included (lstat, never followed). */
function hasEntry(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/** PAN-6135: true only when `path` is a regular file; a symlink (dangling or not) is never one. */
function isRegularFile(path: string): boolean {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

async function realpathOrSelf(path: string): Promise<string> {
  return realpath(path).catch(() => path);
}

/**
 * PAN-1728: the spec's `Plan-Finalized` trailer and the repo that holds it; null when the spec is in no repo.
 * PAN-6735: a spec inside the workspace belongs to the deepest registered root that holds it, else to
 * the workspace itself; git discovery is used only outside the workspace, because a replaced `.git`
 * (`core.worktree`) would point it at a repository of the agent's choosing. PAN-6778: inside and
 * outside are decided on the path as written, never through symlinks the agent controls, and a spec
 * whose real path leaves that repository (a symlinked `.pan/specs`) is refused.
 */
async function planFinalizedTarget(
  gitRoot: string,
  issueId: string,
  specPath: string | undefined,
  execImpl: typeof execFileAsync,
  repoDirs: readonly string[],
): Promise<{ trailer: string; specRepo: string; inGitRoot: boolean } | null> {
  if (!specPath) return null;
  try {
    const trailer = formatPlanFinalizedTrailer(planFinalizedHash(await readFile(specPath)));
    const [spec, top] = [resolve(specPath), resolve(gitRoot)];
    if (spec.startsWith(top + sep)) {
      let specRepo = gitRoot;
      let depth = top.length;
      for (const dir of repoDirs) {
        const lexical = resolve(dir);
        if (lexical.length > depth && spec.startsWith(lexical + sep)) [specRepo, depth] = [dir, lexical.length];
      }
      if (!(await realpathOrSelf(specPath)).startsWith((await realpathOrSelf(specRepo)) + sep)) {
        throw new Error(`${specPath} resolves outside ${specRepo} through a symlink; its spec commit is refused`);
      }
      return { trailer, specRepo, inGitRoot: specRepo === gitRoot };
    }
    const { stdout } = await execImpl('git', ['rev-parse', '--show-toplevel'], { cwd: dirname(specPath), encoding: 'utf-8' });
    const specRepo = stdout.trim();
    return { trailer, specRepo, inGitRoot: (await realpathOrSelf(specRepo)) === (await realpathOrSelf(gitRoot)) };
  } catch (error) {
    console.warn(`[complete-planning] No Plan-Finalized trailer for ${issueId}: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}
