import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import { getForgeAdapter, type ForgeType } from '../forge.js';
import {
  ensureMergeSetForIssue,
  type MergeSet,
} from '../merge-set.js';
import { resolveProjectReposForIssue } from '../project-repos.js';

const execAsync = promisify(exec);

export type MergeCompletenessRepoState = 'merged' | 'no-changes' | 'unmerged' | 'unverifiable';

export interface MergeCompletenessRepoResult {
  repoKey: string;
  state: MergeCompletenessRepoState;
  aheadCount: number;
  artifactUrl?: string;
  artifactId?: string;
  reason: string;
}

export interface MergeCompletenessResult {
  complete: boolean;
  repos: MergeCompletenessRepoResult[];
  summary: string;
}

export interface ForgeMergeObservationResult extends MergeCompletenessResult {
  hasPositiveMergedEvidence: boolean;
  mergeSet: MergeSet | null;
}

export interface StrandedRepoReconciliationResult {
  mergeSet: MergeSet;
  blockers: MergeCompletenessRepoResult[];
}

export interface RepoToAssess {
  repoKey: string;
  repoPath: string;
  forge: ForgeType;
  sourceBranch: string;
  targetBranch: string;
  artifactUrl?: string;
  artifactId?: string;
  required: boolean;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

function errorMessage(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const stderr = 'stderr' in error ? String(error.stderr || '') : '';
  return `${error.message} ${stderr}`.trim();
}

function isMissingSourceBranch(error: unknown, sourceBranch: string): boolean {
  const message = errorMessage(error);
  return message.includes("couldn't find remote ref") && message.includes(sourceBranch);
}

async function fetchBranches(repo: RepoToAssess): Promise<boolean> {
  try {
    await execAsync(
      `git fetch origin ${shellQuote(repo.sourceBranch)} ${shellQuote(repo.targetBranch)}`,
      { cwd: repo.repoPath, encoding: 'utf-8', timeout: 30000 },
    );
    return true;
  } catch (error) {
    if (!isMissingSourceBranch(error, repo.sourceBranch)) throw error;
    await execAsync(
      `git fetch origin ${shellQuote(repo.targetBranch)}`,
      { cwd: repo.repoPath, encoding: 'utf-8', timeout: 30000 },
    );
    return false;
  }
}

function resolveRepos(
  issueId: string,
  labels: string[],
): { mergeSet: MergeSet | null; repos: RepoToAssess[] | null } {
  const mergeSet = ensureMergeSetForIssue(issueId, labels);
  return {
    mergeSet,
    repos: mergeSet?.repos ?? resolveProjectReposForIssue(issueId, labels),
  };
}

function buildSummary(repos: MergeCompletenessRepoResult[], complete: boolean): string {
  if (repos.length === 0) return 'Merge completeness is unverifiable because no repositories resolved';
  if (complete) return `Merge complete across ${repos.length} ${repos.length === 1 ? 'repository' : 'repositories'}`;

  const blockers = repos.filter((repo) => repo.state === 'unmerged' || repo.state === 'unverifiable');
  return blockers.map((repo) => repo.reason).join('; ');
}

export async function assessRepoMergeCompleteness(repo: RepoToAssess): Promise<MergeCompletenessRepoResult> {
  if (!repo.required) {
    return {
      repoKey: repo.repoKey,
      state: 'no-changes',
      aheadCount: 0,
      reason: `${repo.repoKey} is readonly and not required for merge completeness`,
    };
  }

  try {
    const sourceExists = await fetchBranches(repo);
    if (!sourceExists) {
      // PAN-5964: forges that delete the source branch on merge (every MYN
      // GitLab project) leave no branch to compare, so ask the forge. A hit is
      // a merge; a lookup failure throws to the unverifiable catch below.
      const merged = await getForgeAdapter(repo.forge).findMergedArtifact({
        sourceBranch: repo.sourceBranch,
        targetBranch: repo.targetBranch,
        artifactUrl: repo.artifactUrl,
        artifactId: repo.artifactId,
        cwd: repo.repoPath,
      });
      if (merged) {
        return {
          repoKey: repo.repoKey,
          state: 'merged',
          aheadCount: 0,
          artifactUrl: merged.url,
          artifactId: merged.id,
          reason: `${repo.repoKey} has a merged review artifact for ${repo.sourceBranch}, whose branch is gone from origin`,
        };
      }
      return {
        repoKey: repo.repoKey,
        state: 'no-changes',
        aheadCount: 0,
        reason: `${repo.repoKey} source branch ${repo.sourceBranch} does not exist on origin and has no merged review artifact`,
      };
    }

    const { stdout } = await execAsync(
      `git rev-list --count origin/${shellQuote(repo.targetBranch)}..origin/${shellQuote(repo.sourceBranch)}`,
      { cwd: repo.repoPath, encoding: 'utf-8', timeout: 30000 },
    );
    const aheadCount = Number.parseInt(stdout.trim(), 10);
    if (!Number.isFinite(aheadCount) || aheadCount < 0) {
      throw new Error(`Invalid ahead count: ${stdout.trim()}`);
    }

    if (aheadCount === 0) {
      return {
        repoKey: repo.repoKey,
        state: 'no-changes',
        aheadCount,
        reason: `${repo.repoKey} has no commits ahead of ${repo.targetBranch}`,
      };
    }

    const artifactInput = {
      sourceBranch: repo.sourceBranch,
      cwd: repo.repoPath,
    };
    if (repo.forge === 'gitlab') {
      const { stdout: headStdout } = await execAsync(
        `git rev-parse ${shellQuote(`origin/${repo.sourceBranch}`)}`,
        { cwd: repo.repoPath, encoding: 'utf-8', timeout: 10000 },
      );
      const headSha = headStdout.trim();
      if (!headSha) throw new Error(`Unable to resolve origin/${repo.sourceBranch}`);
      Object.assign(artifactInput, {
        targetBranch: repo.targetBranch,
        headSha,
        artifactUrl: repo.artifactUrl,
        artifactId: repo.artifactId,
      });
    }

    const artifact = await getForgeAdapter(repo.forge).findMergedArtifact(artifactInput);
    if (artifact) {
      return {
        repoKey: repo.repoKey,
        state: 'merged',
        aheadCount,
        artifactUrl: artifact.url,
        artifactId: artifact.id,
        reason: repo.forge === 'gitlab'
          ? `${repo.repoKey} has a merged review artifact for the current ${repo.sourceBranch} head`
          : `${repo.repoKey} has a merged review artifact for ${repo.sourceBranch}`,
      };
    }

    return {
      repoKey: repo.repoKey,
      state: 'unmerged',
      aheadCount,
      reason: `${repo.repoKey} has ${aheadCount} commits on ${repo.sourceBranch} ahead of ${repo.targetBranch} with no merged review artifact`,
    };
  } catch (error) {
    return {
      repoKey: repo.repoKey,
      state: 'unverifiable',
      aheadCount: 0,
      reason: `${repo.repoKey} merge state is unverifiable: ${errorMessage(error)}`,
    };
  }
}

export function hasPositiveMergedEvidence(repos: MergeCompletenessRepoResult[]): boolean {
  return repos.some((repo) => repo.state === 'merged');
}

export async function assessMergeCompleteness(
  issueId: string,
  labels: string[] = [],
): Promise<MergeCompletenessResult> {
  const resolved = resolveRepos(issueId, labels);
  if (!resolved.repos || resolved.repos.length === 0) {
    const repos: MergeCompletenessRepoResult[] = [];
    return { complete: false, repos, summary: buildSummary(repos, false) };
  }

  const repos = await Promise.all(resolved.repos.map(assessRepoMergeCompleteness));
  const complete = repos.every((repo) => repo.state === 'merged' || repo.state === 'no-changes');
  return { complete, repos, summary: buildSummary(repos, complete) };
}
