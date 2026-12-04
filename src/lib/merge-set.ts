import {
  getMergeSetFromDb,
  upsertMergeSetRow,
} from './overdeck/merge-sync.js';
import type { ForgeType } from './forge.js';
import { resolveProjectFromIssueSync } from './projects.js';
import { resolveProjectReposFromResolvedIssue } from './project-repos.js';
import { resolveIssueId } from './issue-id.js';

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
  workspaceType: 'monorepo' | 'polyrepo';
  status: MergeSetStatus;
  createdAt: string;
  updatedAt: string;
  repos: MergeSetRepoState[];
}

export function upsertMergeSet(mergeSet: MergeSet): void {
  upsertMergeSetRow({ ...mergeSet, issueId: resolveIssueId(mergeSet.issueId) });
}

/** Fetch a merge-set by issue id; throws on a merge-set DB failure. */
export function getMergeSet(issueId: string): MergeSet | null {
  return getMergeSetFromDb(resolveIssueId(issueId));
}

export function buildMergeSetForIssue(issueId: string, labels: string[] = []): MergeSet | null {
  const resolved = resolveProjectFromIssueSync(issueId, labels);
  if (!resolved) return null;

  const repos = resolveProjectReposFromResolvedIssue(issueId, resolved);
  if (!repos) return null;

  const now = new Date().toISOString();
  return {
    issueId,
    projectKey: resolved.projectKey,
    projectPath: resolved.projectPath,
    workspaceType: repos.length > 1 ? 'polyrepo' : 'monorepo',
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
