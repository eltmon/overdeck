/**
 * PAN-5979: does a workspace folder hold uncommitted work in any of its git
 * checkouts? The closed-issue reaper force-removes the folder (and every
 * `.swarm/worker-<n>` worktree inside it), so it asks this first and keeps the
 * folder, the branches and the volumes when the answer is not a clean "no".
 *
 * Fail closed: a git call that errors or times out, or a folder that cannot be
 * read, is reported as dirty with the reason. Callers never reap on doubt.
 *
 * What counts as work: any `git status` entry (modified, staged, conflicted, or
 * untracked and not ignored) except pipeline exhaust, which is narrower than
 * the `pan done` gate's set because here the file is deleted, not left on disk:
 * - the `.pan/` state plane (`isStatePlanePath`: continues, specs, test,
 *   review, feedback, `.tasks/`), the pipeline's own records;
 * - the generated `.husky/_/` hooks;
 * - untracked files under `.overdeck/` with the exact names Overdeck writes
 *   there (`isOverdeckRuntimeFile`, PAN-5990). Any other file under
 *   `.overdeck/`, and a change to a tracked one such as `.overdeck/context/`,
 *   is work;
 * - in the workspace root, untracked files Overdeck wrote there as they were
 *   written (`loadOverdeckWrittenPaths`: synced skills, agents and commands,
 *   the rendered `.mcp.json`, …, PAN-5990).
 * Everything else under `.pan/` (drafts, notes, …) is work, and so are the
 * bookkeeping folders agents read as instructions (`.pan/skills/`,
 * `.pan/skill-overrides/`, `.pan/context/`, `.overdeck/memory/`, PAN-5814).
 *
 * PAN-5990 adds what `git status` cannot see, each also a reason to keep:
 * - committed work the merged branch does not hold, and a rebase, merge,
 *   cherry-pick, revert or bisect in progress (`unheld-commits.ts`);
 * - known-precious gitignored files: `.env*`, database dumps, `.tmp/`
 *   (`ignored-work.ts`);
 * - gitignored files in the root's synced `.claude/skills|commands|agents/`
 *   that the sync did not write.
 * PAN-6006: a git checkout inside a gitignored folder (`vendor/x/`) is found
 * too (`findIgnoredNestedCheckouts`) and judged like every other checkout.
 *
 * PAN-6772: every checkout but a polyrepo wrapper runs git through the git dir
 * the project's registered checkout records for it (`registeredWorktreeGitEnv`),
 * never through its own `.git` file, which an isolated agent can point at a
 * repository whose config runs a clean filter during `git status`. A checkout
 * that is no worktree of a registered checkout keeps the folder. A polyrepo
 * wrapper runs plain git once every member has resolved, the rule planning
 * completion applies (PAN-6735): the host initialises the wrapper before any
 * launch, so the sandbox write-denies its git dir. A wrapper in a workspace
 * created before PAN-6735 may still hold a `.git` a planning agent made.
 *
 * PAN-6944: a spanning issue's member worktrees sit in `.members` beside the
 * folder. Each is checked as a root, through the git dir of its own project's
 * registered checkout (`workspaceRootGitEnv`, exact key), and named by key.
 */
import { execFile } from 'node:child_process';
import type { Dirent } from 'node:fs';
import { existsSync, readdirSync } from 'node:fs';
import { join, sep } from 'node:path';
import { promisify } from 'node:util';

import { isReviewRequiredBookkeepingPath } from '../cloister/bookkeeping-paths.js';
import { isOldIndexTemp } from '../docs/index-temp.js';
import { registeredWorktreeGitEnv, workspaceRootGitEnv } from '../git/trusted-git-env.js';
import { resolveWorkspaceRepoRoots, type WorkspaceRepoRoot } from '../project-repos.js';
import {
  isGeneratedGitHookPath,
  isStatePlanePath,
  parsePorcelainStatusEntries,
  type PorcelainStatusEntry,
} from '../state-plane.js';
import { findCheckoutsInTmp, findIgnoredNestedCheckouts, findPreciousIgnoredFiles, findUnwrittenSyncFolderFiles, isInTmpFolder } from './ignored-work.js';
import { isOverdeckRuntimeFile } from './overdeck-runtime-files.js';
import { loadOverdeckWrittenPaths } from './overdeck-written-paths.js';
import { findUnheldCommitWork, type CheckoutGitEnvOf, type CheckoutRole, type CommitHolders } from './unheld-commits.js';

const execFileAsync = promisify(execFile);

/** Bound on each `git status`, so a hung repo fails the check closed. */
const GIT_STATUS_TIMEOUT_MS = 30_000;
const GIT_STATUS_MAX_BUFFER = 32 * 1024 * 1024;

export type UncommittedWorkVerdict =
  | { clean: true; checked: string[] }
  | { clean: false; reason: string };

/** True when a `git status` entry is pipeline exhaust, never work product; see the module header. */
export function isPipelineExhaustEntry(entry: PorcelainStatusEntry): boolean {
  const { status, path } = entry;
  if (isReviewRequiredBookkeepingPath(path)) return false;
  if (isStatePlanePath(path) || isGeneratedGitHookPath(path)) return true;
  return status === '??' && isOverdeckRuntimeFile(path);
}

/**
 * The work paths in `git status --porcelain --untracked-files=all` output
 * (empty when clean). `written` holds untracked paths Overdeck wrote, as they
 * were written; a tracked file is work whatever the set says.
 */
export function uncommittedWorkPaths(porcelain: string, written: ReadonlySet<string> = new Set()): string[] {
  return parsePorcelainStatusEntries(porcelain)
    .filter((entry) => !isPipelineExhaustEntry(entry))
    .filter((entry) => !(entry.status === '??' && written.has(entry.path.replace(/\\/g, '/'))))
    .map((entry) => entry.path);
}

function describePaths(paths: string[]): string {
  const shown = paths.slice(0, 5).join(', ');
  return paths.length > 5 ? `${shown} and ${paths.length - 5} more` : shown;
}

function hasGit(dir: string): boolean {
  return existsSync(join(dir, '.git'));
}

function childDirs(dir: string): Dirent[] {
  return readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory());
}

/**
 * Every git checkout the reaper would destroy with the folder: the folder
 * itself when it is a repo, any child with its own `.git` (polyrepo members,
 * required or not), and every checkout under a `.swarm/` (worker and slot
 * worktrees, which the parent repo's status never shows because `.swarm/` is
 * ignored). Ordinary source folders are not walked. Throws when a folder it
 * must read cannot be read.
 */
export function findWorkspaceCheckouts(workspacePath: string): string[] {
  const found = new Set<string>();
  const visit = (dir: string, depth: number): void => {
    if (depth > 6) return;
    if (hasGit(dir)) found.add(dir);
    for (const child of childDirs(dir)) {
      if (child.name === '.git' || child.name === 'node_modules') continue;
      const path = join(dir, child.name);
      if (child.name === '.swarm') {
        for (const slot of childDirs(path)) visit(join(path, slot.name), depth + 2);
      } else if (hasGit(path)) {
        visit(path, depth + 1);
      }
    }
  };
  visit(workspacePath, 0);
  return [...found];
}

async function readStatus(dir: string, env: NodeJS.ProcessEnv | undefined): Promise<string> {
  const { stdout } = await execFileAsync(
    'git',
    ['--no-optional-locks', 'status', '--porcelain', '--untracked-files=all'],
    { cwd: dir, encoding: 'utf-8', timeout: GIT_STATUS_TIMEOUT_MS, maxBuffer: GIT_STATUS_MAX_BUFFER, ...(env ? { env } : {}) },
  );
  return stdout;
}

/** PAN-6772: the trusted git environment of a checkout; throws when it is no registered worktree. */
export type ResolveCheckoutGitEnv = (issueId: string, dir: string) => Promise<NodeJS.ProcessEnv>;

/** The checkouts of a workspace folder, each with the git environment that host git needs in it. */
export interface SettledCheckouts {
  checkouts: string[];
  roots: WorkspaceRepoRoot[];
  /** No entry for a polyrepo wrapper: it runs plain git, see the module header. */
  envs: Map<string, NodeJS.ProcessEnv>;
  /** The worktrees of member projects (PAN-6944), which lie beside the folder. */
  members: ReadonlyMap<string, WorkspaceRepoRoot>;
  /** How a message names the checkout. */
  where: (dir: string) => string;
}

/** Every checkout of the folder has its git dir settled before any git runs. Throws with the reason when one cannot be. */
export async function settleWorkspaceCheckouts(
  workspacePath: string,
  issueId: string,
  resolveGitEnv: ResolveCheckoutGitEnv = (id, dir) => registeredWorktreeGitEnv(id, dir),
): Promise<SettledCheckouts> {
  let checkouts: string[];
  let roots: WorkspaceRepoRoot[];
  try {
    checkouts = findWorkspaceCheckouts(workspacePath);
    roots = resolveWorkspaceRepoRoots(issueId, workspacePath);
    // Configured member repos laid out under a path name (PAN-3254) are found
    // by the resolver even when the scan above missed them.
    for (const root of roots) {
      if (!root.degradedPolyrepo && hasGit(root.dir) && !checkouts.includes(root.dir)) checkouts.push(root.dir);
    }
  } catch (err) {
    throw new Error(`cannot list the checkouts in ${workspacePath}: ${errorLine(err)}`);
  }

  const polyrepo = isWrapperLayout(roots);
  const members = new Map(roots.filter((root, index) => index > 0 && root.layout === 'members').map((root) => [root.dir, root]));
  const where = (dir: string): string => {
    const member = members.get(dir);
    return member ? `member ${member.repoKey} (${dir})` : dir;
  };
  const envs = new Map<string, NodeJS.ProcessEnv>();
  for (const dir of checkouts) {
    if (dir === workspacePath && polyrepo) continue;
    const member = members.get(dir);
    try {
      envs.set(dir, member ? await workspaceRootGitEnv(issueId, member) : await resolveGitEnv(issueId, dir));
    } catch (err) {
      throw new Error(`cannot check ${where(dir)} safely: ${errorLine(err)}`);
    }
  }
  return { checkouts, roots, envs, members, where };
}

/** Whether the issue's workspace folder holds uncommitted work; see the module header. */
export async function checkWorkspaceUncommittedWork(
  workspacePath: string,
  issueId: string,
  resolveGitEnv: ResolveCheckoutGitEnv = (id, dir) => registeredWorktreeGitEnv(id, dir),
  /** PAN-7304, PAN-7311: which refs keep a commit, when the caller has no proof that the merge covers the feature branch. */
  options: {
    heldBy?: CommitHolders;
    /** PAN-7770: a left-over file of an index build is no loss, in the folder of a closed ticket. */
    oldIndexTempsAreCache?: boolean;
    /** PAN-7991: the caller copies the ignored files under `.tmp/` first (`keepFolderRecords`), so only a git repository there is lost. */
    tmpIsKept?: boolean;
  } = {},
): Promise<UncommittedWorkVerdict> {
  if (!existsSync(workspacePath)) return { clean: true, checked: [] };

  let settled: SettledCheckouts;
  try {
    settled = await settleWorkspaceCheckouts(workspacePath, issueId, resolveGitEnv);
  } catch (err) {
    return { clean: false, reason: errorLine(err) };
  }
  const { checkouts, roots, where, envs } = settled;
  const envOf: CheckoutGitEnvOf = (dir) => envs.get(dir);
  // The copy knows these checkouts only, not one that is found in an ignored folder below.
  const copied = new Set(options.tmpIsKept ? checkouts : []);

  let written: Set<string>;
  try {
    written = await loadOverdeckWrittenPaths(workspacePath, issueId);
  } catch (err) {
    return { clean: false, reason: `cannot list the files Overdeck wrote in ${workspacePath}: ${errorLine(err)}` };
  }

  for (const dir of checkouts) {
    const isRoot = dir === workspacePath;
    let porcelain: string;
    try {
      porcelain = await readStatus(dir, envOf(dir));
    } catch (err) {
      return { clean: false, reason: `cannot read git status in ${where(dir)}: ${errorLine(err)}` };
    }
    // A wrapper repo that does not ignore its member folders lists them as
    // untracked (`?? fe/`); each member is checked on its own instead.
    const paths = uncommittedWorkPaths(porcelain, isRoot ? written : undefined)
      .filter((path) => !checkouts.includes(join(dir, path.replace(/\/+$/, ''))));
    if (paths.length > 0) {
      return { clean: false, reason: `uncommitted changes in ${where(dir)}: ${describePaths(paths)}` };
    }

    const unheld = await findUnheldCommitWork(dir, checkoutRole(dir, workspacePath, roots), workspacePath, envOf, options.heldBy);
    if (unheld) return { clean: false, reason: unheld };

    try {
      const precious: string[] = [];
      const inTmp: string[] = [];
      for (const path of await findPreciousIgnoredFiles(dir, isRoot ? written : undefined, envOf(dir))) {
        if (copied.has(dir) && isInTmpFolder(path)) inTmp.push(path);
        else if (!options.oldIndexTempsAreCache || !await isOldIndexTemp(dir, path)) precious.push(path);
      }
      if (precious.length > 0) {
        return { clean: false, reason: `gitignored files the reap would delete in ${where(dir)}: ${describePaths(precious)}` };
      }
      const repositories = await findCheckoutsInTmp(dir, inTmp);
      if (repositories.length > 0) {
        return { clean: false, reason: `a git repository in the .tmp/ folder of ${where(dir)}: ${describePaths(repositories)}` };
      }
      const unsynced = isRoot ? await findUnwrittenSyncFolderFiles(dir, written, envOf(dir)) : [];
      if (unsynced.length > 0) {
        return { clean: false, reason: `files pan sync did not write in ${dir}: ${describePaths(unsynced)}` };
      }
    } catch (err) {
      return { clean: false, reason: `cannot list the gitignored files in ${where(dir)}: ${errorLine(err)}` };
    }

    // PAN-6006: a checkout inside a gitignored folder (`vendor/x/`) shows in
    // no `git status`. A checkout found there has its git dir settled before
    // any git runs in it, and this loop reaches it once it is appended.
    let nested: string[];
    try {
      nested = await findIgnoredNestedCheckouts(dir, envOf(dir));
    } catch (err) {
      return { clean: false, reason: `cannot look for git checkouts in the gitignored folders of ${dir}: ${errorLine(err)}` };
    }
    for (const found of nested) {
      if (checkouts.includes(found)) continue;
      try {
        envs.set(found, await resolveGitEnv(issueId, found));
      } catch (err) {
        return { clean: false, reason: `cannot check ${found} safely: ${errorLine(err)}` };
      }
      checkouts.push(found);
    }
  }
  return { clean: true, checked: checkouts };
}

/**
 * A polyrepo umbrella (wrapper layout), including one that resolved no sub-repo root (PAN-3254).
 * Reads `layout` as `rootLayout` does; a root built without one is a wrapper root when `isPolyrepo`.
 */
function isWrapperLayout(roots: WorkspaceRepoRoot[]): boolean {
  return roots.some((root) => (root.layout ?? (root.isPolyrepo ? 'wrapper' : 'single')) === 'wrapper' || root.degradedPolyrepo);
}

function errorLine(err: unknown): string {
  return err instanceof Error ? err.message.split('\n')[0] : String(err);
}

/**
 * Which branches hold a checkout's commits: those of the member repo it is,
 * or of the nearest configured root above it (`findUnheldCommitWork` checks
 * that the two share a repository). The root of a polyrepo workspace is the
 * wrapper repo. Null when no root covers it.
 */
function checkoutRole(dir: string, workspacePath: string, roots: WorkspaceRepoRoot[]): CheckoutRole | null {
  if (dir === workspacePath && isWrapperLayout(roots)) return { kind: 'wrapper' };
  const owner = roots
    .filter((root) => !root.degradedPolyrepo && (dir === root.dir || dir.startsWith(`${root.dir}${sep}`)))
    .sort((a, b) => b.dir.length - a.dir.length)[0];
  return owner
    ? { kind: 'member', rootDir: owner.dir, branches: { targetBranch: owner.targetBranch, sourceBranch: owner.sourceBranch } }
    : null;
}
