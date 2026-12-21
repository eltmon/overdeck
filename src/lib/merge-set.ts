import {
  getMergeSetFromDb,
  upsertMergeSetRow,
} from './overdeck/merge-sync.js';
import type { ForgeType } from './forge.js';
import { getProjectSync, resolveProjectFromIssueSync, type ProjectConfig } from './projects.js';
import {
  computeWorkspaceRepoRoots,
  reposLayout,
  resolveProjectReposForIssue,
  resolveProjectReposFromResolvedIssue,
  rootLayout,
  type WorkspaceLayout,
  type WorkspaceRepoRoot,
} from './project-repos.js';
import { resolveIssueId } from './issue-id.js';
import {
  hasRegisteredMembers,
  IncompleteMembershipError,
  normalizeRepoPath,
  resolveIssueMembers,
} from './workspace-manager/issue-members.js';

export type MergeSetStatus = 'draft' | 'reviewing' | 'ready' | 'merging' | 'merged' | 'failed';
export type MergeSetGateStatus = 'pending' | 'running' | 'passed' | 'failed' | 'blocked' | 'skipped';
export type MergeSetRebaseStatus = 'pending' | 'requested' | 'running' | 'passed' | 'failed' | 'blocked' | 'skipped';
export type MergeSetRepoMergeStatus = 'pending' | 'ready' | 'merging' | 'merged' | 'failed' | 'blocked' | 'skipped';

export interface MergeSetRepoState {
  repoKey: string;
  repoPath: string;
  forge: ForgeType;
  sourceBranch: string;
  targetBranch: string;
  artifactUrl?: string;
  artifactId?: string;
  repoReview: MergeSetGateStatus;
  repoTests: MergeSetGateStatus;
  rebaseStatus: MergeSetRebaseStatus;
  repoVerification: MergeSetGateStatus;
  repoMerge: MergeSetRepoMergeStatus;
  mergeOrder: number;
  required: boolean;
}

export interface MergeSet {
  issueId: string;
  projectKey: string;
  projectPath: string;
  /** `polyrepo` only for an umbrella project (`wrapper` layout); a members set stores `monorepo`. */
  workspaceType: 'monorepo' | 'polyrepo';
  /** PAN-6944: explicit layout; absent on sets built before it, read it with {@link mergeSetLayout}. */
  layout?: WorkspaceLayout;
  status: MergeSetStatus;
  createdAt: string;
  updatedAt: string;
  repos: MergeSetRepoState[];
}

export function upsertMergeSet(mergeSet: MergeSet): void {
  upsertMergeSetRow({ ...mergeSet, issueId: resolveIssueId(mergeSet.issueId) });
}

/** PAN-6944: the layout of a set, inferring sets built before the field from their workspace type. */
export function mergeSetLayout(mergeSet: Pick<MergeSet, 'layout' | 'workspaceType'>): WorkspaceLayout {
  return mergeSet.layout ?? (mergeSet.workspaceType === 'polyrepo' ? 'wrapper' : 'single');
}

/**
 * Fetch a merge-set by issue id; throws on a merge-set DB failure. PAN-6944: a
 * row stored without a members layout is rehydrated from the host membership
 * record first, then its stored type; a set that says members while the host
 * has no record throws (fail closed).
 */
export function getMergeSet(issueId: string): MergeSet | null {
  const stored = getMergeSetFromDb(resolveIssueId(issueId));
  if (!stored) return null;
  const layout = mergeSetLayout(stored);
  if (hasRegisteredMembers(stored.issueId, { mergeSetLayout: layout })) return { ...stored, layout: 'members' };
  return { ...stored, layout };
}

/**
 * PAN-6944: true when the issue merges through the full merge-set path: a
 * spanning issue (members layout) or an umbrella project (wrapper layout).
 * `config` is the home project's config; omitted, it is looked up. A failed
 * membership read throws, so the caller stops instead of merging one PR.
 */
export function requiresMergeSet(issueId: string, config?: ProjectConfig | null): boolean {
  if (hasRegisteredMembers(issueId)) return true;
  const project = config === undefined ? projectConfigForIssue(issueId) : config;
  return project?.workspace?.type === 'polyrepo' && !!project.workspace.repos;
}

function projectConfigForIssue(issueId: string): ProjectConfig | null {
  const resolved = resolveProjectFromIssueSync(issueId);
  return resolved ? getProjectSync(resolved.projectKey) : null;
}

/**
 * PAN-6944: the workspace root of member `repoKey` of a members-layout issue,
 * found by exact key. Throws when the issue has no such member; there is no
 * fallback to the workspace path or another member's checkout.
 */
export function memberWorkspaceRoot(issueId: string, workspacePath: string, repoKey: string): WorkspaceRepoRoot {
  const roots = computeWorkspaceRepoRoots(resolveProjectReposForIssue(issueId), issueId, workspacePath);
  const root = roots.find((candidate) => candidate.repoKey === repoKey && rootLayout(candidate) === 'members');
  if (!root) throw new IncompleteMembershipError(issueId, `${repoKey} is not a member project of this issue`);
  return root;
}

/** The forge kind and normalized `owner/repo` path a PR or MR URL names, or null for another URL shape. */
export function artifactRepository(url: string): { forge: 'github' | 'gitlab'; path: string } | null {
  let pathname: string;
  try {
    pathname = new URL(url).pathname;
  } catch {
    return null;
  }
  const github = /^\/(.+)\/pull\/\d+\/?$/.exec(pathname);
  if (github) return { forge: 'github', path: normalizeRepoPath(github[1]!) };
  const gitlab = /^\/(.+)\/-\/merge_requests\/\d+\/?$/.exec(pathname);
  if (gitlab) return { forge: 'gitlab', path: normalizeRepoPath(gitlab[1]!) };
  return null;
}

/**
 * PAN-6944: store the PR or MR link of member `root.repoKey`. The URL must name
 * the repository the membership record holds for that member (case is ignored;
 * a `github:` or `gitlab:` identity also fixes the forge). Every check runs
 * before any write, so a mismatch throws and records nothing.
 */
export async function recordMemberArtifact(
  issueId: string,
  root: WorkspaceRepoRoot,
  artifact: { url?: string; id?: string },
): Promise<void> {
  if (rootLayout(root) !== 'members') throw new Error(`${root.repoKey} of ${issueId} is not a member project root`);
  const member = resolveIssueMembers(issueId)?.find((candidate) => candidate.key === root.repoKey);
  if (!member) throw new IncompleteMembershipError(issueId, `${root.repoKey} is not a member project of this issue`);
  if (!artifact.url) throw new Error(`The review artifact of member ${root.repoKey} has no URL, so its repository cannot be checked`);
  const named = artifactRepository(artifact.url);
  const separator = member.entry.repository.indexOf(':');
  const kind = member.entry.repository.slice(0, separator);
  const recorded = member.entry.repository.slice(separator + 1);
  if (!named || named.path !== recorded || ((kind === 'github' || kind === 'gitlab') && named.forge !== kind)) {
    throw new Error(`Refused to record ${artifact.url} for member ${root.repoKey} of ${issueId}: it is not a review artifact of ${member.entry.repository}`);
  }
  const mergeSet = ensureMergeSetForIssue(issueId);
  if (!mergeSet?.repos.some((repo) => repo.repoKey === root.repoKey)) {
    throw new Error(`The merge set of ${issueId} has no row for member ${root.repoKey}`);
  }
  upsertMergeSet(withRepoArtifactUrl(mergeSet, root.repoKey, artifact.url, artifact.id));
}

export function buildMergeSetForIssue(issueId: string, labels: string[] = []): MergeSet | null {
  const resolved = resolveProjectFromIssueSync(issueId, labels);
  if (!resolved) return null;

  const repos = resolveProjectReposFromResolvedIssue(issueId, resolved);
  if (!repos) return null;

  const now = new Date().toISOString();
  const layout = reposLayout(repos);
  return {
    issueId,
    projectKey: resolved.projectKey,
    projectPath: resolved.projectPath,
    workspaceType: layout === 'wrapper' ? 'polyrepo' : 'monorepo',
    layout,
    status: 'draft',
    createdAt: now,
    updatedAt: now,
    repos: repos.map(repo => ({
      repoKey: repo.repoKey,
      repoPath: repo.repoPath,
      forge: repo.forge,
      sourceBranch: repo.sourceBranch,
      targetBranch: repo.targetBranch,
      repoReview: 'pending',
      repoTests: 'pending',
      rebaseStatus: 'pending',
      repoVerification: 'pending',
      repoMerge: 'pending',
      mergeOrder: repo.mergeOrder,
      required: repo.required,
    })),
  };
}

/**
 * PAN-5963: the stored set plus every configured repo it lacks (state
 * `pending`), persisted. A repo added to the project after the set was created
 * was otherwise never merged, while review, which reads the config, approved it.
 */
function withConfiguredRepos(issueId: string, existing: MergeSet, labels: string[]): MergeSet {
  const configured = buildMergeSetForIssue(issueId, labels);
  // Callers often pass no labels, which can resolve another project or path;
  // then add nothing, and the merge door's reviewed-heads backstop refuses.
  if (!configured || configured.projectKey !== existing.projectKey || configured.projectPath !== existing.projectPath) return existing;
  if (configured.layout === 'members') return withMemberRows(existing, configured);
  const known = new Set(existing.repos.map(repo => repo.repoKey));
  const missing = configured.repos.filter(repo => !known.has(repo.repoKey));
  if (missing.length === 0) return existing;
  const repos = [...existing.repos, ...missing];
  const updated: MergeSet = {
    ...existing,
    workspaceType: repos.length > 1 ? 'polyrepo' : existing.workspaceType,
    updatedAt: new Date().toISOString(),
    repos,
  };
  upsertMergeSet(updated);
  return updated;
}

/**
 * PAN-6944: the rows of a spanning issue come from its membership record, in
 * record order. A stored row for a member keeps its artifact and gate state; a
 * stored row whose checkout or target differs from the member throws, and so
 * does a stored row with a PR link for a project that is no longer a member.
 */
function withMemberRows(existing: MergeSet, configured: MergeSet): MergeSet {
  const stored = new Map(existing.repos.map((repo) => [repo.repoKey, repo]));
  const repos = configured.repos.map((row) => {
    const prior = stored.get(row.repoKey);
    if (!prior) return row;
    if (prior.repoPath !== row.repoPath || prior.targetBranch !== row.targetBranch) {
      throw new IncompleteMembershipError(existing.issueId, `its merge set row ${row.repoKey} records ${prior.repoPath} into ${prior.targetBranch}, but the member is ${row.repoPath} into ${row.targetBranch}`);
    }
    return { ...prior, mergeOrder: row.mergeOrder, required: row.required };
  });
  const memberKeys = new Set(configured.repos.map((repo) => repo.repoKey));
  const orphan = existing.repos.find((repo) => !memberKeys.has(repo.repoKey) && (repo.artifactUrl || repo.artifactId));
  if (orphan) {
    throw new IncompleteMembershipError(existing.issueId, `its merge set links ${orphan.artifactUrl ?? orphan.artifactId} for ${orphan.repoKey}, which is not a member project`);
  }
  if (existing.layout === 'members' && existing.workspaceType === 'monorepo'
    && JSON.stringify(repos) === JSON.stringify(existing.repos)) return existing;
  const updated: MergeSet = { ...existing, workspaceType: 'monorepo', layout: 'members', updatedAt: new Date().toISOString(), repos };
  upsertMergeSet(updated);
  return updated;
}

export function ensureMergeSetForIssue(issueId: string, labels: string[] = []): MergeSet | null {
  const existing = getMergeSet(issueId);
  if (existing) return withConfiguredRepos(issueId, existing, labels);

  const built = buildMergeSetForIssue(issueId, labels);
  if (built) {
    upsertMergeSet(built);
  }
  return built;
}

export function withRepoArtifactUrl(
  mergeSet: MergeSet,
  repoKey: string,
  artifactUrl: string,
  artifactId?: string
): MergeSet {
  return {
    ...mergeSet,
    updatedAt: new Date().toISOString(),
    repos: mergeSet.repos.map(repo => (
      repo.repoKey === repoKey
        ? { ...repo, artifactUrl, artifactId }
        : repo
    )),
  };
}

export function withRepoState(
  mergeSet: MergeSet,
  repoKey: string,
  patch: Partial<MergeSetRepoState>
): MergeSet {
  return {
    ...mergeSet,
    updatedAt: new Date().toISOString(),
    repos: mergeSet.repos.map(repo => (
      repo.repoKey === repoKey
        ? { ...repo, ...patch }
        : repo
    )),
  };
}
