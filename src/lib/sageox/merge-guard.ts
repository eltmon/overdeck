/**
 * The SageOx merge guard (PAN-4852 WI-15): a PR may not carry `.sageox/`
 * link files unless the project opted in to committing them.
 *
 * Overdeck places a project's SageOx binding into a worktree and hides it
 * from git, so the link files should never reach a PR by accident. By default
 * the rule runs for every issue in every project (AD-19), also where SageOx is
 * off; a warning instead is not built yet. A PR whose diff touches any
 * path under `.sageox/` is refused unless the project has a committed binding
 * (`sageox_binding: committed` in `projects.yaml`, or the default branch
 * already tracks `.sageox/config.json`).
 *
 * `evaluateSageoxMergeGuard` is the pure rule. `sageoxMergeGuardForIssue`
 * composes the local git reads (AD-20) and fails closed: when the PR head or
 * the diff cannot be read, the PR is not mergeable. A polyrepo workspace is
 * out of scope for SageOx placement and passes.
 *
 * PAN-6944: an issue with registered member projects is checked in the member
 * worktree that holds the PR head, against that member's project and target
 * branch, with the member's trusted git environment. A head no member holds
 * refuses, like any head the guard cannot read.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { hostGitEnv } from '../git/folder-git.js';
import { findGitToplevel } from '../git/git-dir-fs.js';
import { createRefStoreMemo } from '../git/ref-store-memo.js';
import { registeredCheckout, resolveTrustedWorkspaceRepoRoots } from '../git/trusted-git-env.js';
import { getIssueWorkspacePath } from '../overdeck/issue-projects.js';
import { defaultBranchForRepo, resolveProjectReposForIssue } from '../project-repos.js';
import { hasRegisteredMembers } from '../workspace-manager/issue-members.js';
import { getProjectSync, resolveProjectFromIssueSync, type ProjectConfig } from '../projects.js';
import { execFileRead } from '../spawn-helper/client.js';
import { defaultBranchTracksSageox } from './binding.js';
import { readSageoxBindingCommitted } from './config.js';

const execFileAsync = promisify(execFile);
const DIFF_TIMEOUT_MS = 15_000;
const FETCH_TIMEOUT_MS = 30_000;
const MAX_BUFFER = 64 * 1024 * 1024;
const SAGEOX_DIR = '.sageox';

export type SageoxGuardVerdict = { ok: true } | { ok: false; reason: string; paths: string[] };

const isSageoxPath = (path: string): boolean => path === SAGEOX_DIR || path.startsWith(`${SAGEOX_DIR}/`);

export function evaluateSageoxMergeGuard(input: {
  changedPaths: readonly string[];
  committed: boolean;
  projectKey: string;
}): SageoxGuardVerdict {
  if (input.committed) return { ok: true };
  const paths = input.changedPaths.filter(isSageoxPath);
  if (paths.length === 0) return { ok: true };
  return {
    ok: false,
    reason: `PR changes SageOx link files (.sageox/) but ${input.projectKey} has not opted in to committing them; remove them from the PR or run pan skills pack sageox commit --project ${input.projectKey}`,
    paths,
  };
}

// ── reads ────────────────────────────────────────────────────────────────

async function hasCommit(cwd: string, sha: string, env?: NodeJS.ProcessEnv): Promise<boolean> {
  try {
    await execFileRead('git', ['cat-file', '-e', `${sha}^{commit}`], { cwd, env: env ?? await hostGitEnv(cwd), timeout: DIFF_TIMEOUT_MS });
    return true;
  } catch {
    return false;
  }
}

/**
 * The PR's changed paths under `.sageox` (AD-20):
 * `git diff --name-only -z <baseRef>...<headSha> -- .sageox`. When the head
 * commit is not local, fetches `origin <headBranch>` once first. Throws when
 * the head cannot be found or the diff fails. `env` (PAN-6944) is a member
 * root's trusted git environment; without it git runs with `hostGitEnv(cwd)`.
 */
export async function readSageoxChangedPaths(
  cwd: string,
  baseRef: string,
  headSha: string,
  headBranch: string | null,
  env?: NodeJS.ProcessEnv,
): Promise<string[]> {
  for (const [name, value] of [['base ref', baseRef], ['head', headSha]] as const) {
    if (!value || value.startsWith('-')) throw new Error(`invalid ${name}: ${JSON.stringify(value)}`);
  }
  if (!(await hasCommit(cwd, headSha, env))) {
    if (!headBranch || headBranch.startsWith('-')) {
      throw new Error(`PR head ${headSha} is not in ${cwd} and the PR has no head branch to fetch`);
    }
    await execFileAsync('git', ['fetch', '--quiet', 'origin', headBranch], {
      cwd,
      timeout: FETCH_TIMEOUT_MS,
      env: { ...(env ?? await hostGitEnv(cwd) ?? process.env), GIT_TERMINAL_PROMPT: '0' },
    });
  }
  const { stdout } = await execFileRead(
    'git',
    ['diff', '--name-only', '--no-renames', '-z', `${baseRef}...${headSha}`, '--', SAGEOX_DIR],
    { cwd, env: env ?? await hostGitEnv(cwd), timeout: DIFF_TIMEOUT_MS, maxBuffer: MAX_BUFFER },
  );
  return stdout.split('\0').filter(Boolean);
}

/**
 * PAN-5972: the gate asks for every open PR about once a minute. The diff of one head against `origin/<branch>`
 * changes only when that ref moves. A failed read rejects and is never kept, so the guard still refuses on it.
 */
const changedPathsByHead = createRefStoreMemo<string[]>();

async function readChangedPathsKept(cwd: string, baseRef: string, headSha: string, headBranch: string | null, env?: NodeJS.ProcessEnv): Promise<string[]> {
  // Throws where host git is refused: a kept answer is not given there either.
  const gitEnv = env ?? await hostGitEnv(cwd);
  const read = () => readSageoxChangedPaths(cwd, baseRef, headSha, headBranch, gitEnv);
  // A default branch inside a folder is not watched.
  return /^origin\/[^/]+$/.test(baseRef) ? changedPathsByHead(cwd, `${baseRef}\0${headSha}`, read) : read();
}

async function isGitWorkTree(dir: string): Promise<boolean> {
  return (await findGitToplevel(dir).catch(() => null)) !== null;
}

/** PAN-6944: one member root of a spanning issue's workspace, with its registered project. */
export interface SageoxMemberRoot {
  projectKey: string;
  projectPath: string;
  config: ProjectConfig | null;
  dir: string;
  targetBranch: string;
  gitEnv: NodeJS.ProcessEnv;
}

async function defaultMemberRoots(issueId: string, workspacePath: string | null): Promise<SageoxMemberRoot[] | null> {
  if (!hasRegisteredMembers(issueId)) return null;
  if (!workspacePath) throw new Error(`no workspace for ${issueId.toUpperCase()} on this machine`);
  const repos = resolveProjectReposForIssue(issueId) ?? [];
  const roots = await resolveTrustedWorkspaceRepoRoots(issueId, workspacePath);
  return roots.map((root) => ({
    projectKey: root.repoKey,
    projectPath: registeredCheckout(repos, root.repoKey).repoPath,
    config: getProjectSync(root.repoKey),
    dir: root.dir,
    targetBranch: root.targetBranch,
    gitEnv: root.gitEnv,
  }));
}

/** The member whose worktree holds `headSha`, fetching `headBranch` into each member once when none does yet. */
async function memberHoldingHead(members: readonly SageoxMemberRoot[], headSha: string, headBranch: string | null): Promise<SageoxMemberRoot | null> {
  if (headSha.startsWith('-')) return null;
  for (const member of members) if (await hasCommit(member.dir, headSha, member.gitEnv)) return member;
  if (!headBranch || headBranch.startsWith('-')) return null;
  for (const member of members) {
    try {
      await execFileAsync('git', ['fetch', '--quiet', 'origin', headBranch], {
        cwd: member.dir, timeout: FETCH_TIMEOUT_MS, env: { ...member.gitEnv, GIT_TERMINAL_PROMPT: '0' },
      });
    } catch {
      continue;
    }
    if (await hasCommit(member.dir, headSha, member.gitEnv)) return member;
  }
  return null;
}

export interface SageoxGuardDeps {
  resolveProject: (issueId: string) => { projectKey: string; projectPath: string; config: ProjectConfig | null } | null;
  workspacePath: (issueId: string) => string | null;
  isGitWorkTree: (dir: string) => Promise<boolean>;
  readCommitted: (projectKey: string) => Promise<boolean>;
  defaultBranchTracks: (root: string, defaultBranch: string) => Promise<boolean>;
  readChangedPaths: typeof readSageoxChangedPaths;
  /** PAN-6944: the member roots of a spanning issue, or null for any other issue. Throws when they cannot be resolved. */
  memberRoots: (issueId: string, workspacePath: string | null) => Promise<SageoxMemberRoot[] | null>;
}

const defaultDeps: SageoxGuardDeps = {
  resolveProject: issueId => {
    const resolved = resolveProjectFromIssueSync(issueId);
    if (!resolved) return null;
    return { projectKey: resolved.projectKey, projectPath: resolved.projectPath, config: getProjectSync(resolved.projectKey) };
  },
  workspacePath: getIssueWorkspacePath,
  isGitWorkTree,
  readCommitted: readSageoxBindingCommitted,
  defaultBranchTracks: defaultBranchTracksSageox,
  readChangedPaths: readChangedPathsKept,
  memberRoots: defaultMemberRoots,
};

const couldNotRead = (message: string, cwd: string): SageoxGuardVerdict => ({
  ok: false,
  reason: `SageOx merge guard could not read the PR's changed files: ${message}; fetch the PR head in ${cwd}`,
  paths: [],
});

/**
 * The guard for one issue's PR. A committed project passes without a diff
 * read, because the rule cannot refuse it. Otherwise any failure to read the
 * head or the diff refuses.
 */
export async function sageoxMergeGuardForIssue(
  issueId: string,
  headSha: string | null,
  headBranch: string | null,
  deps: Partial<SageoxGuardDeps> = {},
): Promise<SageoxGuardVerdict> {
  const d = { ...defaultDeps, ...deps };
  const project = d.resolveProject(issueId);
  if (!project) {
    return {
      ok: false,
      reason: `SageOx merge guard could not resolve the project for ${issueId.toUpperCase()}`,
      paths: [],
    };
  }
  if (project.config?.workspace?.type === 'polyrepo') return { ok: true };

  const workspace = d.workspacePath(issueId);
  let members: SageoxMemberRoot[] | null;
  try {
    members = await d.memberRoots(issueId, workspace);
  } catch (error) {
    return couldNotRead(`the member projects of ${issueId.toUpperCase()} did not resolve (${(error as Error).message})`, workspace ?? project.projectPath);
  }
  if (members) return memberSageoxGuard(members, headSha, headBranch, d, workspace ?? project.projectPath);
  const cwd = workspace && (await d.isGitWorkTree(workspace)) ? workspace : project.projectPath;
  const defaultBranch = defaultBranchForRepo(project.config, cwd);
  try {
    const committed =
      (await d.readCommitted(project.projectKey)) || (await d.defaultBranchTracks(project.projectPath, defaultBranch));
    if (committed) return { ok: true };
    if (!headSha) return couldNotRead('no PR head', cwd);
    const changedPaths = await d.readChangedPaths(cwd, `origin/${defaultBranch}`, headSha, headBranch);
    return evaluateSageoxMergeGuard({ changedPaths, committed, projectKey: project.projectKey });
  } catch (error) {
    const e = error as { stderr?: string; message?: string };
    return couldNotRead((e.stderr || e.message || String(error)).trim(), cwd);
  }
}

/** PAN-6944: the guard for a spanning issue's PR, read in the member worktree that holds its head. */
async function memberSageoxGuard(
  members: readonly SageoxMemberRoot[],
  headSha: string | null,
  headBranch: string | null,
  d: SageoxGuardDeps,
  workspace: string,
): Promise<SageoxGuardVerdict> {
  if (!headSha) return couldNotRead('no PR head', workspace);
  let cwd = workspace;
  try {
    const member = await memberHoldingHead(members, headSha, headBranch);
    if (!member) return couldNotRead(`PR head ${headSha} is in no member worktree`, workspace);
    cwd = member.dir;
    const committed = (await d.readCommitted(member.projectKey))
      || (await d.defaultBranchTracks(member.projectPath, defaultBranchForRepo(member.config, member.projectPath)));
    if (committed) return { ok: true };
    const changedPaths = await d.readChangedPaths(member.dir, `origin/${member.targetBranch}`, headSha, headBranch, member.gitEnv);
    return evaluateSageoxMergeGuard({ changedPaths, committed, projectKey: member.projectKey });
  } catch (error) {
    const e = error as { stderr?: string; message?: string };
    return couldNotRead((e.stderr || e.message || String(error)).trim(), cwd);
  }
}
