import { existsSync, realpathSync } from 'fs';
import { dirname, join, resolve, sep } from 'path';
import { findProjectByPath, getProjectSync, resolveProjectFromIssueSync, type ProjectConfig, type ResolvedProject } from './projects.js';
import type { ForgeType } from './forge.js';
import type { RepoConfig } from './workspace-config.js';
import { IncompleteMembershipError, isSafeMemberKey, memberSourceBranch, resolveIssueMembers } from './workspace-manager/issue-members.js';

/**
 * PAN-6944: how an issue workspace lays out its repositories. `single` is one
 * checkout at the workspace path; `wrapper` is a polyrepo umbrella project whose
 * sub-repos are nested under the workspace; `members` is a home checkout plus
 * worktrees of other registered projects under `<parent>/.members/<key>/`.
 */
export type WorkspaceLayout = 'single' | 'wrapper' | 'members';

export interface ResolvedProjectRepo {
  projectKey: string;
  projectPath: string;
  repoKey: string;
  repoPath: string;
  forge: ForgeType;
  sourceBranch: string;
  targetBranch: string;
  mergeOrder: number;
  required: boolean;
  /** PAN-5637: the repo declares `ci: none` (see `RepoConfig.ci`). Absent otherwise. */
  ciNone?: boolean;
  /** PAN-6944: set to `members` for a registered member project; absent means single or wrapper by count. */
  layout?: WorkspaceLayout;
  /** PAN-6944: the member's recorded forge repository identity (members layout only). */
  repository?: string;
}

/** PAN-6944: the layout a resolved repo list describes. */
export function reposLayout(repos: readonly ResolvedProjectRepo[] | null | undefined): WorkspaceLayout {
  if (repos?.[0]?.layout === 'members') return 'members';
  return (repos?.length ?? 0) > 1 ? 'wrapper' : 'single';
}

/**
 * The GitLab repos an issue's MR may live in, writable members first. PAN-5614:
 * a polyrepo issue opens an MR only in the repos it changed (MIN-1144: api and
 * infra, not frontend), so a reader tries each in turn instead of the first.
 * The merge gate (`pr-facts.ts`) and the derived state read in this order.
 * The gate reads only open MRs, and the derived read prefers an open MR over a
 * merged one in any repo, so while the issue has an open MR both pick the same
 * one and the gate's approval-at-head answer matches it. The derived read
 * falls back to a merged MR only when no repo has an open one.
 */
export function gitLabReposInOrder(repos: readonly ResolvedProjectRepo[]): ResolvedProjectRepo[] {
  const gitlab = repos.filter((repo) => repo.forge === 'gitlab');
  return [...gitlab.filter((repo) => repo.required), ...gitlab.filter((repo) => !repo.required)];
}

export function normalizeForge(value?: string | null): ForgeType | null {
  if (!value) return null;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'github' || normalized.includes('github.com')) return 'github';
  if (normalized === 'gitlab' || normalized.includes('gitlab.com')) return 'gitlab';
  return null;
}

/**
 * The forge behind a git remote URL, read from its host: `gitlab` for any
 * host naming GitLab (gitlab.com or a self-hosted `gitlab.example.com`),
 * `github` for one naming GitHub. Null when the host says neither.
 */
export function forgeFromRemoteUrl(url?: string | null): ForgeType | null {
  if (!url) return null;
  const trimmed = url.trim().toLowerCase();
  // https://host/…, ssh://user@host:port/…, or scp-style user@host:path
  const host = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]*@)?([^/:]+)/.exec(trimmed)?.[1]
    ?? /^(?:[^@/]+@)?([^/:]+):/.exec(trimmed)?.[1]
    ?? null;
  if (!host) return null;
  if (host.includes('gitlab')) return 'gitlab';
  if (host.includes('github')) return 'github';
  return null;
}

export function inferProjectForge(projectConfig: Pick<ProjectConfig, 'github_repo' | 'gitlab_repo'>): ForgeType | null {
  if (projectConfig.github_repo && !projectConfig.gitlab_repo) return 'github';
  if (projectConfig.gitlab_repo && !projectConfig.github_repo) return 'gitlab';
  return null;
}

function getRepoSourceBranch(repo: Pick<RepoConfig, 'branch_prefix'> | undefined, issueId: string): string {
  const prefix = repo?.branch_prefix || 'feature/';
  return `${prefix}${issueId.toLowerCase()}`;
}

export function getRepoTargetBranch(
  repo: Pick<RepoConfig, 'pr_target' | 'default_branch'> | undefined,
  projectConfig: Pick<ProjectConfig, 'workspace'>
): string {
  return (
    repo?.pr_target ||
    projectConfig.workspace?.pr_target ||
    repo?.default_branch ||
    projectConfig.workspace?.default_branch ||
    'main'
  );
}

/**
 * The configured default branch for the repository at `repoRoot` (PAN-4501).
 * Matching `workspace.repos[]` entry first, then `workspace.default_branch`,
 * then 'main'. `pr_target` is deliberately ignored: this names the branch the
 * repository is compared with, not the branch PRs target.
 */
export function defaultBranchForRepo(project: ProjectConfig | null, repoRoot: string): string {
  const normalizedRoot = repoRoot.replace(/\/+$/, '');
  const repo = project?.workspace?.repos?.find((r) => {
    const rel = r.path?.replace(/^\.\/+/, '').replace(/\/+$/, '');
    return !!rel && rel !== '.' && (normalizedRoot === rel || normalizedRoot.endsWith(`/${rel}`));
  });
  return repo?.default_branch || project?.workspace?.default_branch || 'main';
}

/** Looks the project up (explicit key first, then by path) and applies {@link defaultBranchForRepo}. */
export function resolveDefaultBranchForRepo(repoRoot: string, projectKey?: string | null): string {
  const project = (projectKey ? getProjectSync(projectKey) : null) ?? findProjectByPath(repoRoot);
  return defaultBranchForRepo(project, repoRoot);
}

export function getRepoForge(repo: Partial<RepoConfig> | undefined, projectConfig: ProjectConfig): ForgeType {
  return (
    normalizeForge(repo?.forge) ||
    normalizeForge(repo?.remote) ||
    inferProjectForge(projectConfig) ||
    'github'
  );
}

export function resolveConfiguredRepos(
  projectKey: string,
  projectPath: string,
  projectConfig: ProjectConfig,
  issueId: string
): ResolvedProjectRepo[] {
  const repos = projectConfig.workspace?.repos;
  if (!repos || repos.length === 0) {
    return [{
      projectKey,
      projectPath,
      repoKey: projectKey,
      repoPath: projectPath,
      forge: inferProjectForge(projectConfig) || 'github',
      sourceBranch: `feature/${issueId.toLowerCase()}`,
      targetBranch: projectConfig.workspace?.pr_target || projectConfig.workspace?.default_branch || 'main',
      mergeOrder: 0,
      required: true,
    }];
  }

  return repos.map((repo, index) => ({
    projectKey,
    projectPath,
    repoKey: repo.name,
    repoPath: join(projectPath, repo.path),
    forge: getRepoForge(repo, projectConfig),
    sourceBranch: getRepoSourceBranch(repo, issueId),
    targetBranch: getRepoTargetBranch(repo, projectConfig),
    mergeOrder: index,
    required: repo.readonly !== true && repo.link_type !== 'symlink',
    ...(repo.ci === 'none' ? { ciNone: true } : {}),
  }));
}

export function resolveProjectReposForIssue(
  issueId: string,
  labels: string[] = []
): ResolvedProjectRepo[] | null {
  const resolvedProject = resolveProjectFromIssueSync(issueId, labels);
  if (!resolvedProject) return null;

  return resolveProjectReposFromResolvedIssue(issueId, resolvedProject);
}

export function resolveProjectReposFromResolvedIssue(
  issueId: string,
  resolvedProject: ResolvedProject
): ResolvedProjectRepo[] | null {
  const projectConfig = getProjectSync(resolvedProject.projectKey);
  if (!projectConfig) return null;

  const members = resolveIssueMembers(issueId);
  if (members && members.length > 1) {
    return members.map(({ key, config, entry }, mergeOrder) => {
      const configured = resolveConfiguredRepos(key, mergeOrder === 0 ? resolvedProject.projectPath : config.path, config, issueId);
      if (configured.length !== 1) {
        throw new IncompleteMembershipError(issueId, `member ${key} is a polyrepo project; nested polyrepo members are not supported`);
      }
      return {
        ...configured[0]!,
        repoKey: key,
        // PAN-6983: an adopted member keeps its own branch; attach creates `feature/<issue>`.
        sourceBranch: memberSourceBranch(issueId, entry),
        targetBranch: entry.targetBranch,
        mergeOrder,
        required: true,
        layout: 'members' as const,
        repository: entry.repository,
      };
    });
  }

  const configured = resolveConfiguredRepos(
    resolvedProject.projectKey,
    resolvedProject.projectPath,
    projectConfig,
    issueId
  );
  // PAN-7003: an issue reviewed from an external worktree is on that worktree's branch.
  const home = members?.[0]?.entry;
  return home?.reviewWorktree && configured.length === 1
    ? [{ ...configured[0]!, sourceBranch: memberSourceBranch(issueId, home) }]
    : configured;
}

// ─── Workspace repo roots (PAN-2948) ─────────────────────────────────────────
// A polyrepo workspace is a wrapper directory whose code lives in nested
// sub-repo worktrees named by repo key (<workspace>/fe, <workspace>/api, …).
// The wrapper itself is a one-commit artifacts repo (planning scaffold +
// .gitignore excluding the sub-repos), so any git operation that matters —
// diffing, pushing, head resolution — must run inside the sub-repos, never
// the workspace root. Monorepo workspaces resolve to a single root at the
// workspace path, so callers can loop unconditionally.

export interface WorkspaceRepoRoot {
  repoKey: string;
  /** Absolute path of the repo checkout inside the workspace. */
  dir: string;
  sourceBranch: string;
  targetBranch: string;
  /** True only for a nested sub-repo of a polyrepo umbrella (`wrapper` layout), never for a member. */
  isPolyrepo: boolean;
  /** PAN-6944: the workspace layout this root belongs to. Absent on hand-built roots: read it with {@link rootLayout}. */
  layout?: WorkspaceLayout;
  /**
   * PAN-3254: set when a >1-repo project resolved zero sub-repo roots and the
   * fallback points at the polyrepo wrapper. Head snapshots treat this root as
   * unreadable rather than fabricating an anchor from the wrapper HEAD.
   */
  degradedPolyrepo?: boolean;
}

/** PAN-6944: the layout of a root, inferring hand-built roots from `isPolyrepo`. */
export function rootLayout(root: Pick<WorkspaceRepoRoot, 'isPolyrepo' | 'layout'>): WorkspaceLayout {
  return root.layout ?? (root.isPolyrepo ? 'wrapper' : 'single');
}

/** PAN-6944: the directory that holds an issue's member worktrees, beside the home workspace. */
export function memberWorktreesDir(homeWorkspacePath: string): string {
  return join(dirname(resolve(homeWorkspacePath)), '.members');
}

/**
 * PAN-6944: the worktree path of member `key` for an issue whose home workspace
 * is `homeWorkspacePath`: `<home-parent>/.members/<key>/feature-<issue-lower>`.
 * Throws on an unsafe key or a path that a symlink moves outside `.members`.
 */
export function memberWorktreePath(homeWorkspacePath: string, key: string, issueId: string): string {
  if (!isSafeMemberKey(key)) throw new IncompleteMembershipError(issueId, `member key ${JSON.stringify(key)} is not a safe project key`);
  const base = memberWorktreesDir(homeWorkspacePath);
  const dir = join(base, key, `feature-${issueId.toLowerCase()}`);
  if (existsSync(dir)) {
    const realBase = realpathSync(base);
    const realDir = realpathSync(dir);
    if (realDir !== join(realBase, key, `feature-${issueId.toLowerCase()}`) || !realDir.startsWith(realBase + sep)) {
      throw new IncompleteMembershipError(issueId, `member worktree ${dir} resolves outside ${base}`);
    }
  }
  return dir;
}

/** Pure mapping from resolved repos + workspace path to on-disk repo roots. */
export function computeWorkspaceRepoRoots(
  repos: ResolvedProjectRepo[] | null,
  issueId: string,
  workspacePath: string
): WorkspaceRepoRoot[] {
  // PAN-6944: members before the count check. The home stays at the workspace
  // path; every member is listed even when its worktree is missing, so a git
  // call on it fails instead of the member silently dropping out.
  if (reposLayout(repos) === 'members') {
    return repos!.map((repo, index) => ({
      repoKey: repo.repoKey,
      dir: index === 0 ? workspacePath : memberWorktreePath(workspacePath, repo.repoKey, issueId),
      sourceBranch: repo.sourceBranch,
      targetBranch: repo.targetBranch,
      isPolyrepo: false,
      layout: 'members' as const,
    }));
  }
  if (repos && repos.length > 1) {
    const roots = repos
      .filter(repo => repo.required)
      .flatMap(repo => {
        // PAN-3254: workspaces may be laid out by repo key OR by the repo's
        // path name (MYN declares `name: fe` / `path: frontend`); resolving by
        // key alone left zero polyrepo roots, degrading every head snapshot to
        // the never-moving wrapper HEAD.
        const candidates = [...new Set([repo.repoKey, repo.repoPath].filter(Boolean))];
        const dir = candidates
          .map(candidate => join(workspacePath, candidate))
          .find(candidateDir => existsSync(join(candidateDir, '.git')));
        if (!dir) return [];
        return [{
          repoKey: repo.repoKey,
          dir,
          sourceBranch: repo.sourceBranch,
          targetBranch: repo.targetBranch,
          isPolyrepo: true,
          layout: 'wrapper' as const,
        }];
      });
    if (roots.length > 0) return roots;
  }

  const single = repos?.[0];
  return [{
    repoKey: single?.repoKey ?? issueId.toLowerCase(),
    dir: workspacePath,
    sourceBranch: single?.sourceBranch ?? `feature/${issueId.toLowerCase()}`,
    targetBranch: single?.targetBranch ?? 'main',
    isPolyrepo: false,
    layout: repos && repos.length > 1 ? 'wrapper' as const : 'single' as const,
    // PAN-3254: a >1-repo config that resolved zero sub-repo roots means this
    // fallback points at the polyrepo WRAPPER, whose HEAD never moves — head
    // snapshots must refuse to fabricate an anchor from it.
    ...(repos && repos.length > 1 ? { degradedPolyrepo: true } : {}),
  }];
}

/** Resolve the git roots inside a workspace for an issue (polyrepo-aware). */
export function resolveWorkspaceRepoRoots(
  issueId: string,
  workspacePath: string
): WorkspaceRepoRoot[] {
  return computeWorkspaceRepoRoots(
    resolveProjectReposForIssue(issueId),
    issueId,
    workspacePath
  );
}

/** Resolve the primary git checkout used by single-repo workspace probes. */
export function resolvePrimaryWorkspaceRepoDir(
  issueId: string,
  workspacePath: string
): string {
  return resolveWorkspaceRepoRoots(issueId, workspacePath)[0].dir;
}

// ─── Slot workspace worktrees (PAN-3686) ─────────────────────────────────────
// A polyrepo swarm slot workspace (<workspace>-slot-N) is an aggregate
// directory whose registered git worktrees are the nested sub-repo checkouts
// (<slot>/fe, <slot>/api, …), each owned by a DIFFERENT parent repository.
// Git cannot remove the aggregate root while nested worktrees live inside it
// ("Directory not empty"), so GC must enumerate and detach the nested
// worktrees first — and each removal must run in the owning parent repo, not
// the base workspace.

export interface NestedSlotWorktree {
  repoKey: string;
  /** Absolute path of the nested sub-repo worktree inside the slot workspace. */
  dir: string;
  /** Absolute path of the owning repository's main checkout (worktree-remove cwd). */
  parentRepo: string;
  /** Per-repo feature branch the slot branch merges into (e.g. feature/min-888). */
  featureBranch: string;
}

export interface SlotWorkspaceWorktrees {
  /** True when the project is configured with more than one repo. */
  isPolyrepo: boolean;
  /** Nested sub-repo worktrees present on disk inside the slot workspace. */
  nested: NestedSlotWorktree[];
}

/**
 * Resolve the registered nested worktrees of a swarm slot workspace through
 * the polyrepo workspace abstraction. Monorepo slots resolve to zero nested
 * worktrees; callers then remove the slot workspace root directly.
 */
export function resolveSlotWorkspaceWorktrees(
  issueId: string,
  slotWorkspace: string
): SlotWorkspaceWorktrees {
  const repos = resolveProjectReposForIssue(issueId);
  const isPolyrepo = (repos?.length ?? 0) > 1;
  if (!repos || !isPolyrepo) return { isPolyrepo, nested: [] };
  const repoByKey = new Map(repos.map(repo => [repo.repoKey, repo]));
  const nested = computeWorkspaceRepoRoots(repos, issueId, slotWorkspace)
    .filter(root => root.isPolyrepo)
    .flatMap(root => {
      const repo = repoByKey.get(root.repoKey);
      return repo
        ? [{ repoKey: root.repoKey, dir: root.dir, parentRepo: repo.repoPath, featureBranch: root.sourceBranch }]
        : [];
    });
  return { isPolyrepo, nested };
}
