/**
 * PAN-7902: the own part of a repository with more than 1000 open pull requests. Overdeck never reads the whole list of
 * such a repository. It keeps only the few that belong to this computer or its account: asked for by number, found on a
 * branch that is checked out here, or opened by the signed-in account.
 *
 * It is an answer of its own, beside the complete list, which stays null: a reader that takes a list for complete would
 * conclude from it that all other pull requests are closed.
 *
 * Only types are imported here, because the readers outside this folder use the two helpers at the end.
 */
import type { GitHubLocalState, LocalAnswer, LocalPullRequest } from './local-state.js';
import type { PulseAnswer } from './pulse.js';
import type { RepoState } from './reader-state.js';

/** As many as the reader lists (10 pages of 100). With more open ones only the own part is tracked. The complete list comes back at `LEAVE_OWN_PART_AT`, so that a repository near the limit is not read in full again and again. */
export const MOST_OPEN = 1_000;
export const LEAVE_OWN_PART_AT = 900;
export const NO_OWN_PART = 'GitHub did not list your pull requests';

/** `branches`: those that were asked for, so that no pull request on one of them means that none is open. */
export type OwnPullRequests = LocalAnswer<LocalPullRequest[]> & { branches: readonly string[] };

/** What the reader keeps of it between two pulses. */
export interface OwnPart {
  numbers: ReadonlySet<number>;
  /** Of the last answer, without those where pull requests from forks may hide one of the repository itself. */
  branches: readonly string[];
  /** All of the last question. */
  asked: readonly string[];
  /** When GitHub last answered for all of it (ms). */
  confirmedAt: number | null;
}

/** Nothing of it is confirmed yet. What was saved before the start says what to ask for. */
export function newOwnPart(saved?: OwnPullRequests | null): OwnPart {
  const branches = saved?.branches ?? [];
  return { numbers: new Set(saved?.value.map((pr) => pr.key.number)), branches, asked: branches, confirmedAt: null };
}

/** When GitHub last answered for what is tracked of the open pull requests: all of them, or the own part. */
export const openConfirmedAt = ({ own, confirmedAt }: Pick<RepoState, 'own' | 'confirmedAt'>): number | null => (own ? own.confirmedAt : confirmedAt);

/** Takes the own part from an answer. Null, and nothing changed, when a part of the answer is missing: half of it must not look whole. */
export function settleOwnPart(state: RepoState, answer: PulseAnswer, asked: readonly string[], startedAt: number): 'changed' | 'same' | null {
  if (!answer.own) return null;
  const { branches, prs } = answer.own;
  const numbers = new Set([...answer.asked, ...prs].filter(({ facts }) => facts.state === 'open').map(({ facts }) => facts.number));
  const before = state.own;
  state.own = { numbers, branches, asked, confirmedAt: startedAt };
  state.failure = null;
  const isSame = before?.numbers.size === numbers.size && [...numbers].every((number) => before.numbers.has(number)) && before.branches.join('\n') === branches.join('\n');
  return isSame ? 'same' : 'changed';
}

type OpenState = Pick<GitHubLocalState, 'openPullRequests' | 'ownPullRequests'>;

/**
 * The open pull requests that are known: all, or in a repository with more than 1000 the own part. Whoever concludes
 * something from a missing one asks `knowsBranch` first.
 */
export function openOrOwn(state: OpenState, repository: string): LocalAnswer<LocalPullRequest[]> | null {
  return state.openPullRequests(repository) ?? state.ownPullRequests?.(repository) ?? null;
}

/** Whether "no open pull request on this branch" can be concluded. Ignores case. */
export function knowsBranch(state: OpenState, repository: string, branch: string): boolean {
  if (state.openPullRequests(repository)) return true;
  return state.ownPullRequests?.(repository)?.branches.some((asked) => asked.toLowerCase() === branch.toLowerCase()) ?? false;
}
