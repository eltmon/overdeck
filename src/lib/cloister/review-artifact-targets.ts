/**
 * Where an issue's review artifacts live (PAN-5614).
 *
 * A specialist verdict is recorded on the issue's pull/merge request, so the
 * verdict command first needs the forge and a directory whose git remote names
 * the repository. The project configuration answers both: `forge`/`remote` on a
 * repo entry, else the project's `github_repo`/`gitlab_repo`.
 *
 * A polyrepo workspace root is a wrapper repository with no remote, so the old
 * `git remote get-url origin` probe there failed and silently answered GitHub.
 * A polyrepo issue instead has one target per writable member repo, each read
 * from the project's own checkout of that repo. The workspace's remote is read
 * only for a project that configures no forge, and a failed read is an error,
 * never GitHub.
 *
 * PAN-6782: a single-repo target's `cwd` is the issue workspace, so forge CLIs
 * and the remote read there run with its trusted git environment
 * (`trustedGitEnv`): the git dir the project's registered checkout records for
 * the workspace, never the workspace's own `.git` file, which could name a
 * repository whose `origin` the agent chose. An issue with no registered
 * project, or a workspace that is no worktree of the registered checkout, is
 * refused. A polyrepo member's `cwd` is the registered checkout itself.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { parseArtifactRef, type ForgeType } from '../forge.js';
import { trustedGitEnv } from '../git/trusted-git-env.js';
import { inferProjectForge, normalizeForge, resolveConfiguredRepos } from '../project-repos.js';
import { findProjectByPath, getProjectSync, resolveProjectFromIssueSync, type ProjectConfig } from '../projects.js';
import { readGitHubMemberPrFacts } from './github-member-pr-facts.js';
import { readGitLabMrFacts, type PrFacts } from './pr-facts.js';
import { reviewBranchFor } from '../workspace-manager/issue-members.js';

const execFileAsync = promisify(execFile);

/** One repository that may hold the issue's review artifact. */
export interface ReviewArtifactTarget {
  repoKey: string;
  forge: ForgeType;
  /** A checkout whose `origin` is this repository; forge CLIs run here. */
  cwd: string;
  sourceBranch: string;
  /**
   * PAN-6782: the environment forge CLIs run with in `cwd`, set when `cwd` is the issue workspace:
   * its trusted git environment. Absent for a polyrepo member, whose `cwd` is the registered checkout.
   */
  env?: NodeJS.ProcessEnv;
}

export interface ReviewArtifactTargets {
  targets: ReviewArtifactTarget[];
  /** True when the project has more than one configured repo. */
  polyrepo: boolean;
}

/** Neither the project configuration nor the workspace's remote names a forge. */
export class ForgeResolutionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ForgeResolutionError';
  }
}

export interface ReviewArtifactTargetDeps {
  /** The issue's project, by issue prefix and then by workspace path. */
  projectFor?: (issueId: string, workspacePath: string) => { key: string; config: ProjectConfig } | null;
  /** `git remote get-url origin` in `cwd` with `env`; throws when there is none. */
  remoteUrl?: (cwd: string, env: NodeJS.ProcessEnv) => Promise<string>;
  /** The trusted git environment of `workspacePath`, a worktree of `registeredCheckout`; throws when it is none. */
  gitEnv?: (workspacePath: string, registeredCheckout: string) => Promise<NodeJS.ProcessEnv>;
}

function defaultProjectFor(issueId: string, workspacePath: string): { key: string; config: ProjectConfig } | null {
  const resolved = resolveProjectFromIssueSync(issueId);
  const byIssue = resolved ? getProjectSync(resolved.projectKey) : null;
  if (resolved && byIssue) return { key: resolved.projectKey, config: byIssue };
  const byPath = findProjectByPath(workspacePath);
  return byPath ? { key: byPath.name, config: byPath } : null;
}

async function defaultRemoteUrl(cwd: string, env: NodeJS.ProcessEnv): Promise<string> {
  const { stdout } = await execFileAsync('git', ['remote', 'get-url', 'origin'], { cwd, env, encoding: 'utf-8' });
  return stdout.trim();
}

/** The configured forge of a single-repo project, or null when nothing names one. */
function configuredForge(config: ProjectConfig): ForgeType | null {
  const repo = config.workspace?.repos?.[0];
  return normalizeForge(repo?.forge) ?? normalizeForge(repo?.remote) ?? inferProjectForge(config);
}

/**
 * The repositories to look for the issue's review artifact in. A single-repo
 * issue has one target at the workspace; a polyrepo issue has one per writable
 * member, in configured order. Throws {@link ForgeResolutionError} when no
 * forge can be determined, and refuses (PAN-6782) a single-repo workspace with
 * no registered project or that is no worktree of the registered checkout.
 */
export async function resolveReviewArtifactTargets(
  issueId: string,
  workspacePath: string,
  deps: ReviewArtifactTargetDeps = {},
): Promise<ReviewArtifactTargets> {
  const project = (deps.projectFor ?? defaultProjectFor)(issueId, workspacePath);
  if (project && (project.config.workspace?.repos?.length ?? 0) > 1) {
    const targets = resolveConfiguredRepos(project.key, project.config.path, project.config, issueId)
      .filter((repo) => repo.required)
      .map((repo) => ({ repoKey: repo.repoKey, forge: repo.forge, cwd: repo.repoPath, sourceBranch: repo.sourceBranch }));
    return { targets, polyrepo: true };
  }

  if (!project) {
    throw new ForgeResolutionError(
      `no project is configured for ${issueId}, so there is no registered checkout to read ${workspacePath}'s git through`,
    );
  }
  const sourceBranch = reviewBranchFor(issueId);
  const repoKey = project.key;
  const registeredCheckout = resolveConfiguredRepos(project.key, project.config.path, project.config, issueId)[0]!.repoPath;
  let env: NodeJS.ProcessEnv;
  try {
    env = await (deps.gitEnv ?? trustedGitEnv)(workspacePath, registeredCheckout);
  } catch (error) {
    throw new Error(`Refused to run git in ${workspacePath}: ${(error as Error).message}. Overdeck runs host git in a workspace only through the git dir the project's registered checkout records for it.`);
  }
  const configured = configuredForge(project.config);
  if (configured) return { targets: [{ repoKey, forge: configured, cwd: workspacePath, sourceBranch, env }], polyrepo: false };

  let url: string;
  try {
    url = await (deps.remoteUrl ?? defaultRemoteUrl)(workspacePath, env);
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new ForgeResolutionError(
      `project ${project.key} configures no forge, and reading the git remote in ${workspacePath} failed: ${reason.trim()}`,
    );
  }
  const forge: ForgeType = /gitlab/i.test(url) ? 'gitlab' : 'github';
  return { targets: [{ repoKey, forge, cwd: workspacePath, sourceBranch, env }], polyrepo: false };
}

/**
 * The facts of one member repo's merge request or pull request, read from the
 * URL its discovery returned. `getPrFacts` answers for one artifact per issue
 * and cannot see a GitHub member of a GitLab project at all; a polyrepo verdict
 * reads each member on its own so it can post on every one (PAN-5614, PAN-5638).
 */
export async function readMemberMrFacts(
  issueId: string,
  sourceBranch: string,
  url: string,
  readFacts: typeof readGitLabMrFacts = readGitLabMrFacts,
  readGitHubFacts: typeof readGitHubMemberPrFacts = readGitHubMemberPrFacts,
): Promise<PrFacts> {
  const ref = parseArtifactRef(url);
  if (ref?.forge === 'github') return readGitHubFacts(issueId, url);
  return readFacts(issueId, { iid: ref?.number, web_url: url, source_branch: sourceBranch, state: 'opened' });
}
