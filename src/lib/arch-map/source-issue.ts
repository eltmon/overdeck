/**
 * In-progress and made changes from an issue (PAN-6658 FR-7, NFR-2, D-12).
 *
 * For each required repo of the issue's project:
 *   1. an open PR ⇒ the branch's committed files are `in_progress`;
 *   2. else a merged PR ⇒ its merge commit's files are `made` (falling back to
 *      the branch's files, with a warning, when the merge commit is not fetched);
 *   3. else, with a workspace, the branch's committed files are `in_progress`;
 *   4. in every case, the workspace's uncommitted files are `in_progress`.
 * At most two forge lookups per repo. A lookup that throws becomes one
 * warning, and the repo continues with local evidence only (D-2). Nothing
 * fetches; git reads go through `git-reads.ts`.
 */
import { access } from 'node:fs/promises';
import { join } from 'node:path';

import type { ImpactChange, ImpactSource, ImpactState } from '@overdeck/contracts';

import { getForgeAdapter } from '../forge.js';
import { computeWorkspaceRepoRoots } from '../project-repos.js';
import type { ResolvedProjectRepo, WorkspaceRepoRoot } from '../project-repos.js';
import { branchChangedPaths, commitPaths, refResolves, resolveBaseRef, uncommittedPaths } from './git-reads.js';
import type { SourceResult } from './match.js';
import { isIgnoredChangePath } from './source-plan.js';

export interface ForgeLookup {
  openArtifact(repo: ResolvedProjectRepo, cwd: string): Promise<{ url: string } | null>;
  mergedArtifact(repo: ResolvedProjectRepo, cwd: string): Promise<{ url: string; mergeCommitOid?: string } | null>;
}

/** The forge adapters' `discoverArtifact` / `findMergedArtifact`; an answer without a url counts as none. */
export const defaultForgeLookup: ForgeLookup = {
  async openArtifact(repo, cwd) {
    const artifact = await getForgeAdapter(repo.forge).discoverArtifact({ sourceBranch: repo.sourceBranch, cwd });
    return artifact?.url ? { url: artifact.url } : null;
  },
  async mergedArtifact(repo, cwd) {
    const artifact = await getForgeAdapter(repo.forge).findMergedArtifact({
      sourceBranch: repo.sourceBranch,
      targetBranch: repo.targetBranch,
      cwd,
    });
    return artifact?.url ? { url: artifact.url, mergeCommitOid: artifact.mergeCommitOid } : null;
  },
};

const MAX_REPOS_IN_FLIGHT = 4;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/** Runs `task` over `items` with at most `limit` in flight; results keep input order. */
async function mapLimited<T, R>(items: readonly T[], limit: number, task: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++;
      results[index] = await task(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

interface RepoContext {
  issueId: string;
  repo: ResolvedProjectRepo;
  root: WorkspaceRepoRoot | null;
  workspacePath: string | null;
  forge: ForgeLookup;
}

async function repoChanges(ctx: RepoContext): Promise<SourceResult> {
  const { issueId, repo, root, forge } = ctx;
  const changes: ImpactChange[] = [];
  const warnings: string[] = [];
  const add = (paths: readonly string[], state: ImpactState, source: ImpactSource, baseDir: string): void => {
    for (const path of paths) {
      if (isIgnoredChangePath(path)) continue;
      changes.push({ state, repo: repo.repoKey, path, absolutePath: join(baseDir, path), source });
    }
  };

  /** The branch's committed files: the workspace HEAD, else the fetched source branch; null when neither exists. */
  const branchFiles = async (): Promise<string[] | null> => {
    const sourceRef = `origin/${repo.sourceBranch}`;
    let dir: string;
    let head: string;
    if (root) {
      dir = root.dir;
      head = 'HEAD';
    } else if (await refResolves(repo.repoPath, sourceRef)) {
      dir = repo.repoPath;
      head = sourceRef;
    } else {
      return null;
    }
    const base = await resolveBaseRef(dir, repo.targetBranch);
    if (!base) {
      warnings.push(`${repo.repoKey}: target branch ${repo.targetBranch} is not available in ${dir}`);
      return [];
    }
    try {
      return await branchChangedPaths(dir, head, base);
    } catch (err) {
      warnings.push(`${repo.repoKey}: cannot read the branch's changes: ${errorMessage(err)}`);
      return [];
    }
  };

  const cwd = root?.dir ?? repo.repoPath;
  let forgeReachable = true;
  const lookup = async <T>(call: () => Promise<T | null>): Promise<T | null> => {
    if (!forgeReachable) return null;
    try {
      return await call();
    } catch (err) {
      forgeReachable = false;
      warnings.push(`${repo.repoKey}: PR lookup failed: ${errorMessage(err)}`);
      return null;
    }
  };

  const open = await lookup(() => forge.openArtifact(repo, cwd));
  if (open) {
    const files = await branchFiles();
    if (files === null) {
      warnings.push(`open PR ${open.url} found but branch origin/${repo.sourceBranch} is not fetched in ${repo.repoKey}`);
    } else {
      add(files, 'in_progress', { kind: 'pull-request', issueId, repo: repo.repoKey, url: open.url, state: 'open' }, repo.repoPath);
    }
  } else {
    const merged = await lookup(() => forge.mergedArtifact(repo, cwd));
    if (merged) {
      const source: ImpactSource = { kind: 'pull-request', issueId, repo: repo.repoKey, url: merged.url, state: 'merged' };
      const mergePaths = merged.mergeCommitOid ? await commitPaths(repo.repoPath, merged.mergeCommitOid) : null;
      if (mergePaths) {
        add(mergePaths, 'made', source, repo.repoPath);
      } else {
        const files = await branchFiles();
        if (files === null) {
          warnings.push(`merged PR ${merged.url} found but neither its merge commit nor its branch is available in ${repo.repoKey}; run git fetch`);
        } else {
          warnings.push(
            `merge commit ${merged.mergeCommitOid ?? '(not reported)'} of ${merged.url} is not fetched in ${repo.repoKey}; listing the branch's files instead`,
          );
          add(files, 'made', source, repo.repoPath);
        }
      }
    } else if (root) {
      const files = await branchFiles();
      if (files) {
        add(files, 'in_progress', { kind: 'workspace', issueId, repo: repo.repoKey, workspace: ctx.workspacePath ?? root.dir, uncommitted: false }, root.dir);
      }
    }
  }

  if (root) {
    try {
      const dirty = await uncommittedPaths(root.dir);
      add(dirty, 'in_progress', { kind: 'workspace', issueId, repo: repo.repoKey, workspace: ctx.workspacePath ?? root.dir, uncommitted: true }, root.dir);
    } catch (err) {
      warnings.push(`${repo.repoKey}: cannot read uncommitted changes: ${errorMessage(err)}`);
    }
  }
  return { changes, warnings };
}

export async function issueChanges(input: {
  issueId: string;
  repos: readonly ResolvedProjectRepo[];
  workspacePath: string | null;
  forge?: ForgeLookup;
}): Promise<SourceResult> {
  const { issueId, workspacePath } = input;
  const forge = input.forge ?? defaultForgeLookup;
  const warnings: string[] = [];

  const roots = new Map<string, WorkspaceRepoRoot>();
  if (workspacePath && (await exists(workspacePath))) {
    const computed = computeWorkspaceRepoRoots([...input.repos], issueId, workspacePath);
    if (computed.some((root) => root.degradedPolyrepo)) {
      warnings.push(`workspace for ${issueId} has no readable sub-repos`);
    } else {
      for (const root of computed) roots.set(root.repoKey, root);
    }
  }

  const required = input.repos.filter((repo) => repo.required);
  const results = await mapLimited(required, MAX_REPOS_IN_FLIGHT, (repo) =>
    repoChanges({ issueId, repo, root: roots.get(repo.repoKey) ?? null, workspacePath, forge }),
  );
  const changes: ImpactChange[] = [];
  for (const result of results) {
    changes.push(...result.changes);
    warnings.push(...result.warnings);
  }
  return { changes, warnings };
}
