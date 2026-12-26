/**
 * PAN-7396: the pipeline gather's questions to GitHub, answered from the local
 * GitHub state where it knows, and else asked once per change instead of once
 * per gather. A process without that state asks as before.
 */
import { gitHubLocalState, type GitHubLocalState } from './github-state/local-state.js';

export interface PullRequestRow {
  headRefName: string;
  number?: number;
  title?: string;
  url?: string;
  state?: string;
  isDraft?: boolean;
  baseRefName?: string;
}

/** GitHub was not asked, because the local state will say it soon. Never "none". */
export class GitHubStateUnknownError extends Error {
  constructor(repository: string) {
    super(`The GitHub state of ${repository} is not known yet`);
    this.name = 'GitHubStateUnknownError';
  }
}

function openPullRequests(state: GitHubLocalState, repository: string) {
  const open = state.openPullRequests(repository);
  if (open) return open.value.filter((pr) => !pr.fromFork);
  void state.refresh({ repository });
  throw new GitHubStateUnknownError(repository);
}

/** Undefined when this process holds no GitHub state. Throws when the state does not know the repository. */
export function localOpenPullRequests(owner: string, repo: string): PullRequestRow[] | undefined {
  const state = gitHubLocalState();
  if (!state) return undefined;
  const repository = `${owner}/${repo}`;
  // Newest first, as GitHub lists them.
  return openPullRequests(state, repository).sort((a, b) => b.key.number - a.key.number).flatMap((pr) => (pr.headBranch === null ? [] : [{
    number: pr.key.number,
    title: pr.title,
    url: `https://github.com/${repository}/pull/${pr.key.number}`,
    state: 'open',
    isDraft: pr.isDraft,
    headRefName: pr.headBranch,
    ...(pr.baseBranch === null ? {} : { baseRefName: pr.baseBranch }),
  }]));
}

/** How long an answer is kept for a repository whose newest issue is not known. */
export const UNKNOWN_CHANGE_MS = 6 * 60 * 60_000;

/** Moves when any issue of the repository changes. Undefined when this process holds no GitHub state. */
function issuesStamp(owner: string, repo: string): string | undefined {
  const state = gitHubLocalState();
  if (!state) return undefined;
  const repository = `${owner}/${repo}`;
  const changed = state.issuesChangedAt(repository);
  if (changed) return changed.value;
  // A repository without issues has no newest one; one that was not asked about yet has no pull requests either.
  openPullRequests(state, repository);
  // GitHub may also have failed to answer this one part, again and again: then no change would ever be seen.
  return `none since ${Math.floor(Date.now() / UNKNOWN_CHANGE_MS)}`;
}

interface Kept { stamp: string; value: unknown }
const keptLists = new Map<string, Kept>();

/** `read`, once per change of the repository's issues. */
export function perIssueChange<T>(kind: string, read: (owner: string, repo: string) => Promise<T>): (owner: string, repo: string) => Promise<T> {
  return async (owner, repo) => {
    const stamp = issuesStamp(owner, repo);
    if (stamp === undefined) return read(owner, repo);
    const key = `${kind}:${owner}/${repo}`.toLowerCase();
    const kept = keptLists.get(key);
    if (kept?.stamp === stamp) return kept.value as T;
    const value = await read(owner, repo);
    keptLists.set(key, { stamp, value });
    return value;
  };
}

type IssueStates = Array<{ number: number; state: 'open' | 'closed' }>;
const keptStates = new Map<string, { stamp: string; states: Map<number, 'open' | 'closed' | null> }>();

/** `read` for the numbers not answered since the repository's issues last changed. */
export function issueStatesPerChange(
  read: (owner: string, repo: string, numbers: number[]) => Promise<IssueStates>,
): (owner: string, repo: string, numbers: number[]) => Promise<IssueStates> {
  return async (owner, repo, numbers) => {
    const stamp = issuesStamp(owner, repo);
    if (stamp === undefined) return read(owner, repo, numbers);
    const key = `${owner}/${repo}`.toLowerCase();
    let kept = keptStates.get(key);
    if (kept?.stamp !== stamp) keptStates.set(key, kept = { stamp, states: new Map() });
    const { states } = kept;
    const missing = numbers.filter((number) => !states.has(number));
    if (missing.length > 0) {
      const answered = new Map((await read(owner, repo, missing)).map((entry) => [entry.number, entry.state]));
      for (const number of missing) states.set(number, answered.get(number) ?? null);
    }
    return numbers.flatMap((number) => {
      const state = states.get(number);
      return state ? [{ number, state }] : [];
    });
  };
}

const keptHeads = new Map<string, Map<string, boolean>>();

/**
 * `read` once per head branch. A merge after that read is among the local
 * state's finished pull requests, so no head is asked about twice.
 */
export function mergedHeadsPerChange(
  read: (owner: string, repo: string, heads: string[]) => Promise<string[]>,
): (owner: string, repo: string, heads: string[]) => Promise<string[]> {
  return async (owner, repo, heads) => {
    const state = gitHubLocalState();
    if (!state) return read(owner, repo, heads);
    const repository = `${owner}/${repo}`;
    const finished = state.finishedPullRequests(repository);
    if (!finished) {
      void state.refresh({ repository });
      throw new GitHubStateUnknownError(repository);
    }
    const key = repository.toLowerCase();
    let known = keptHeads.get(key);
    if (!known) keptHeads.set(key, known = new Map());
    for (const pr of finished.value) {
      if (pr.state === 'merged' && !pr.fromFork && pr.headBranch !== null) known.set(pr.headBranch, true);
    }
    const asked = known;
    const missing = heads.filter((head) => !asked.has(head));
    if (missing.length > 0) {
      const merged = new Set(await read(owner, repo, missing));
      for (const head of missing) if (asked.get(head) !== true) asked.set(head, merged.has(head));
    }
    return heads.filter((head) => asked.get(head) === true);
  };
}

export function resetMembershipLocalForTests(): void {
  keptLists.clear();
  keptStates.clear();
  keptHeads.clear();
}
