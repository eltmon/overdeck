/**
 * The repository of an issue's branches, pull requests, checks and merges (PAN-8020).
 *
 * `LifecycleContext.github` is the ticket. In a project that keeps its tickets in `issues_repo`, that is another
 * repository, where the same number or branch name means something else.
 */
import { splitProjectOf, type GitHubRepository } from '../projects/issues-repo.js';
import { resolveGitHubPullRequestRepo } from '../tracker-utils.js';
import type { LifecycleContext } from './types.js';

/** Null when the ticket is not on GitHub, and when no repository has pull requests of it. */
export function codeRepositoryFor({ issueId, github }: Pick<LifecycleContext, 'issueId' | 'github'>): GitHubRepository | null {
  if (!github) return null;
  return splitProjectOf(issueId) ? resolveGitHubPullRequestRepo(issueId) : { owner: github.owner, repo: github.repo };
}
