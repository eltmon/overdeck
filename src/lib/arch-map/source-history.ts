/**
 * Made changes from history (PAN-6658 FR-8, FR-9, NFR-3, D-13, D-14).
 *
 * A commit range or a `--since` time becomes one `made` change per
 * (commit, file); commit changes never collapse. Reads use each repo's
 * primary checkout and never fetch, so `made` lags behind unfetched merges.
 * A range is pattern-checked and its ends are passed after
 * `--end-of-options`, so it can never be read as a git option.
 */
import { join } from 'node:path';

import type { ImpactChange } from '@overdeck/contracts';

import type { ResolvedProjectRepo } from '../project-repos.js';
import { logCommits, refResolves, resolveBaseRef } from './git-reads.js';
import type { LoggedCommit } from './git-reads.js';
import type { SourceResult } from './match.js';
import { isIgnoredChangePath } from './source-plan.js';

export const RANGE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/~^-]*\.\.[A-Za-z0-9][A-Za-z0-9._/~^-]*$/;
export const MAX_HISTORY_COMMITS = 500;

/** `<from>..<to>`: the pattern, exactly one `..`, and no `...`. */
export function isValidRange(range: string): boolean {
  return RANGE_PATTERN.test(range) && !range.includes('...') && range.split('..').length === 2;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function commitChanges(repo: ResolvedProjectRepo, commits: readonly LoggedCommit[]): ImpactChange[] {
  const changes: ImpactChange[] = [];
  for (const commit of commits) {
    for (const path of commit.paths) {
      if (isIgnoredChangePath(path)) continue;
      changes.push({
        state: 'made',
        repo: repo.repoKey,
        path,
        absolutePath: join(repo.repoPath, path),
        source: { kind: 'commit', repo: repo.repoKey, sha: commit.sha, subject: commit.subject, authoredAt: commit.authoredAt },
      });
    }
  }
  return changes;
}

/**
 * Commits in `<from>..<to>`. With `repoKey` the range is read only there and
 * must resolve (else it rejects); without it, every repo where both ends
 * resolve is read.
 */
export async function rangeChanges(range: string, repoKey: string | null, repos: readonly ResolvedProjectRepo[]): Promise<SourceResult> {
  if (!isValidRange(range)) throw new Error(`invalid range ${JSON.stringify(range)}: use <from>..<to>`);
  const targets = repoKey === null ? repos : repos.filter((repo) => repo.repoKey === repoKey);
  if (repoKey !== null && targets.length === 0) throw new Error(`${repoKey} is not a repo of this project`);
  const [from, to] = range.split('..');
  const changes: ImpactChange[] = [];
  const warnings: string[] = [];
  let resolvedAnywhere = false;
  for (const repo of targets) {
    const resolves = (await refResolves(repo.repoPath, from)) && (await refResolves(repo.repoPath, to));
    if (!resolves) {
      if (repoKey !== null) throw new Error(`range ${range} does not resolve in ${repoKey}`);
      continue;
    }
    resolvedAnywhere = true;
    try {
      const { commits, truncated } = await logCommits(repo.repoPath, [range], MAX_HISTORY_COMMITS);
      if (truncated) warnings.push(`${repo.repoKey}: range ${range} has more than ${MAX_HISTORY_COMMITS} commits; reading the newest ${MAX_HISTORY_COMMITS}`);
      changes.push(...commitChanges(repo, commits));
    } catch (err) {
      warnings.push(`${repo.repoKey}: cannot read range ${range}: ${errorMessage(err)}`);
    }
  }
  if (!resolvedAnywhere && repoKey === null) {
    warnings.push(`range ${range} resolves in no repo of ${repos[0]?.projectKey ?? 'this project'}`);
  }
  return { changes, warnings };
}

/** First-parent commits on each repo's target branch (`origin/<target>` when it resolves) since `sinceIso`. */
export async function sinceChanges(sinceIso: string, repos: readonly ResolvedProjectRepo[]): Promise<SourceResult> {
  const changes: ImpactChange[] = [];
  const warnings: string[] = [];
  for (const repo of repos) {
    const targetRef = await resolveBaseRef(repo.repoPath, repo.targetBranch);
    if (!targetRef) {
      warnings.push(`${repo.repoKey}: target branch ${repo.targetBranch} is not available in ${repo.repoPath}`);
      continue;
    }
    try {
      const { commits, truncated } = await logCommits(repo.repoPath, [targetRef], MAX_HISTORY_COMMITS, ['--first-parent', `--since=${sinceIso}`]);
      if (truncated) warnings.push(`${repo.repoKey}: more than ${MAX_HISTORY_COMMITS} commits since ${sinceIso}; reading the newest ${MAX_HISTORY_COMMITS}`);
      changes.push(...commitChanges(repo, commits));
    } catch (err) {
      warnings.push(`${repo.repoKey}: cannot read commits since ${sinceIso}: ${errorMessage(err)}`);
    }
  }
  return { changes, warnings };
}
