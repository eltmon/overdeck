/**
 * PAN-7396: the pipeline gather's questions to GitHub, answered from the local
 * GitHub state where it knows, and else asked once per change instead of once
 * per gather. A process without that state asks as before.
 *
 * In the dashboard the answers survive a restart (PAN-7419), each under the mark
 * it is compared by anyway, so a start asks only about what changed meanwhile.
 */
import { gitHubLocalState, type GitHubLocalState } from './github-state/local-state.js';
import type { KeptAnswers } from './kept-answers.js';
import type { PhaseLabeledList } from './phase-labeled-list.js';

let kept: Pick<KeptAnswers<unknown>, 'get' | 'set'> | null = null;

/** Only the dashboard calls this: one process writes the file. */
export function keepMembershipAnswers(next: typeof kept): void {
  kept = next;
}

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

/** The stamp for a reader that must not fail while nothing is known: undefined then. */
export function knownIssuesStamp(owner: string, repo: string): string | undefined {
  try {
    return issuesStamp(owner, repo);
  } catch {
    return undefined;
  }
}

interface Kept { stamp: string; value: unknown }
/** For an answer that says more than its data, such as a list that was proven complete. */
interface Shape<T> { pack: (value: T) => unknown; unpack: (data: unknown) => T }
const keptLists = new Map<string, Kept>();

/** `read`, once per change of the repository's issues. */
export function perIssueChange<T>(kind: string, read: (owner: string, repo: string) => Promise<T>, shape?: Shape<T>): (owner: string, repo: string) => Promise<T> {
  return async (owner, repo) => {
    const stamp = issuesStamp(owner, repo);
    if (stamp === undefined) return read(owner, repo);
    const key = `${kind}:${owner}/${repo}`.toLowerCase();
    const known = keptLists.get(key);
    if (known?.stamp === stamp) return known.value as T;
    const saved = kept?.get(key, stamp);
    if (saved) {
      const value = shape ? shape.unpack(saved.value) : saved.value as T;
      keptLists.set(key, { stamp, value });
      return value;
    }
    const value = await read(owner, repo);
    keptLists.set(key, { stamp, value });
    kept?.set(key, stamp, shape ? shape.pack(value) : value);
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
    let known = keptStates.get(key);
    if (known?.stamp !== stamp) {
      const saved = kept?.get(`states:${key}`, stamp)?.value as Array<[number, 'open' | 'closed' | null]> | undefined;
      keptStates.set(key, known = { stamp, states: new Map(saved) });
    }
    const { states } = known;
    const missing = numbers.filter((number) => !states.has(number));
    if (missing.length > 0) {
      const answered = new Map((await read(owner, repo, missing)).map((entry) => [entry.number, entry.state]));
      for (const number of missing) states.set(number, answered.get(number) ?? null);
      // An issue GitHub did not name is asked about again after a restart.
      kept?.set(`states:${key}`, stamp, [...states].filter(([, state]) => state !== null));
    }
    return numbers.flatMap((number) => {
      const state = states.get(number);
      return state ? [{ number, state }] : [];
    });
  };
}

const keptHeads = new Map<string, Map<string, boolean>>();

/** What is kept of the heads. `not` holds only while the default branch is where it was: nothing merged meanwhile. */
interface SavedHeads { sha: string | null; merged: string[]; not: string[] }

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
    const sha = state.defaultBranch(repository)?.value.sha ?? null;
    let known = keptHeads.get(key);
    if (!known) {
      const saved = kept?.get(`heads:${key}`, 'heads')?.value as SavedHeads | undefined;
      const not = saved && sha !== null && saved.sha === sha ? saved.not : [];
      keptHeads.set(key, known = new Map([...not.map((head) => [head, false] as const), ...(saved?.merged ?? []).map((head) => [head, true] as const)]));
    }
    for (const pr of finished.value) {
      if (pr.state === 'merged' && !pr.fromFork && pr.headBranch !== null) known.set(pr.headBranch, true);
    }
    const asked = known;
    const missing = heads.filter((head) => !asked.has(head));
    if (missing.length > 0) {
      const merged = new Set(await read(owner, repo, missing));
      for (const head of missing) if (asked.get(head) !== true) asked.set(head, merged.has(head));
      const all = [...asked];
      kept?.set(`heads:${key}`, 'heads', { sha, merged: all.filter(([, is]) => is).map(([head]) => head), not: all.filter(([, is]) => !is).map(([head]) => head) } satisfies SavedHeads);
    }
    return heads.filter((head) => asked.get(head) === true);
  };
}

const labelledLists = new Map<string, PhaseLabeledList>();

/** Where `listPhaseLabeledKept` keeps its lists: always in memory, in the dashboard also over a restart. */
export const phaseLabeledStore = {
  load: (repository: string): PhaseLabeledList | null =>
    labelledLists.get(repository) ?? (kept?.get(`phase:${repository}`, 'phase')?.value as PhaseLabeledList | undefined) ?? null,
  save: (repository: string, list: PhaseLabeledList): void => {
    labelledLists.set(repository, list);
    kept?.set(`phase:${repository}`, 'phase', list);
  },
};

export function resetMembershipLocalForTests(): void {
  labelledLists.clear();
  keptLists.clear();
  keptStates.clear();
  keptHeads.clear();
}
