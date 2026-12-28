/**
 * PAN-7441: what the lists of the close-out are compared by. An answer that was
 * read at the same mark still holds, so the repository is not asked again.
 *
 * A string is what the local GitHub state knows. `null` is "not known yet": it
 * asks for the repository, and the caller waits. `undefined` is "nobody will
 * know": this process holds no GitHub state.
 */
import { gitHubLocalState } from '../github-state/local-state.js';

export type RepositoryMark = string | null | undefined;

/**
 * Since when something could have been known (PAN-7683): since the first look, or since the first one at which its
 * repository did not wait for its turn any more. The patrols count their 15 minutes from then.
 */
export class KnowableSince {
  /** Null while it waits for its turn. */
  readonly #since = new Map<string, number | null>();

  at(key: string, isDeferred: boolean, firstLookAt: number, now: number): number {
    if (isDeferred) this.#since.set(key, null);
    else if (this.#since.get(key) === null) this.#since.set(key, now);
    return isDeferred ? now : this.#since.get(key) ?? firstLookAt;
  }

  clear(): void { this.#since.clear(); }
}

/** Moves when any issue of the repository changes. One without issues has the fixed mark `NO_ISSUES`. */
export function issuesMark(repository: string): RepositoryMark {
  const local = gitHubLocalState();
  if (!local) return undefined;
  const issues = local.issuesChangedAt(repository);
  if (issues) return issues.value;
  void local.refresh({ repository });
  return null;
}

/** Also moves when a pull request merges: with the commit of the default branch, or `none` for a repository without one. */
export function searchMark(repository: string): RepositoryMark {
  const issues = issuesMark(repository);
  const local = gitHubLocalState();
  if (typeof issues !== 'string' || !local) return issues;
  const main = local.defaultBranch(repository);
  if (main) return `${issues} ${main.value.sha}`;
  // GitHub may also have failed to say it. Without any pull request there is nothing that a commit could have brought.
  const pullRequests = [local.openPullRequests(repository), local.finishedPullRequests(repository)];
  if (pullRequests.every((answer) => answer?.value.length === 0)) return `${issues} none`;
  void local.refresh({ repository });
  return null;
}
