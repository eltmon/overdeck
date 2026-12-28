/**
 * PAN-7396: the pipeline gather's questions to GitHub, answered from the local
 * GitHub state where it knows, and else asked once per change instead of once
 * per gather. A process without that state asks as before.
 *
 * In the dashboard the answers survive a restart (PAN-7419), each under the mark
 * it is compared by anyway, so a start asks only about what changed meanwhile.
 */
import { githubGraphqlPartial } from './github-quota/graphql-partial.js';
import { issuesSaidSince } from './github-state/issue-events.js';
import { gitHubLocalState, type GitHubLocalState } from './github-state/local-state.js';
import { changedSince, keepIssueChanges, noteIssueChanges, withChanges } from './issue-changes.js';
import type { KeptAnswers } from './kept-answers.js';
import { isNoAnswer } from './github-quota/no-answer.js';
import { noteIssueStates } from './known-closed-issues.js';
import { issuesDue, repositoryIssues, type RepositoryIssues } from './open-issue-list.js';
import { resetCutOffReadsForTests } from './pipeline-membership-question.js';
import { bothNeeds, createMembershipBatch, GitHubStateUnknownError, type MembershipAnswer, type MembershipNeed } from './pipeline-membership-batch.js';

/** A repository of a registered project. */
export interface MembershipRepository {
  /** `owner/name`. */
  repository: string;
  /** Whether its issues are the project's tickets; else a gather needs no issue lists of it. */
  issues: boolean;
}

let kept: Pick<KeptAnswers<unknown>, 'get' | 'set'> | null = null;
let registered: () => readonly MembershipRepository[] = () => [];
let asksAlong: (repository: string) => boolean = () => true;

/**
 * Only the dashboard calls this: one process writes the file. `repositories` are asked about together; those for which
 * `always` is false only while the request has room (PAN-7681).
 */
export function keepMembershipAnswers(next: typeof kept, repositories: typeof registered = () => [], always: typeof asksAlong = () => true): void {
  kept = next;
  keepIssueChanges(next);
  registered = repositories;
  asksAlong = always;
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

/** Moves when any issue of the repository changes; null while the state does not know the repository. */
function issuesMark(state: GitHubLocalState, repository: string): string | null {
  const changed = state.issuesChangedAt(repository);
  if (changed) return changed.value;
  // One that was not asked about yet has no pull requests either.
  if (!state.openPullRequests(repository)) return null;
  // GitHub may also have failed to answer this one part, again and again: then no change would ever be seen.
  return `none since ${Math.floor(Date.now() / UNKNOWN_CHANGE_MS)}`;
}

/** Undefined when this process holds no GitHub state. Throws, and asks for a pulse, when that does not know the repository. */
function issuesStamp(repository: string): string | undefined {
  const state = gitHubLocalState();
  if (!state) return undefined;
  const mark = issuesMark(state, repository);
  if (mark !== null) return mark;
  void state.refresh({ repository });
  throw new GitHubStateUnknownError(repository);
}

function newBatch(): ReturnType<typeof createMembershipBatch> {
  const markOf = (repository: string): string | undefined => {
    const state = gitHubLocalState();
    return (state && issuesMark(state, repository)) ?? undefined;
  };
  return createMembershipBatch({
    graphql: (query) => githubGraphqlPartial(query, {}, { caller: 'pipeline-membership' }),
    repositories: () => registered().map(({ repository }) => repository),
    asksAlong: (repository) => asksAlong(repository),
    needOf: (repository) => {
      const mark = markOf(repository);
      if (mark === undefined) return null;
      const issues = registered().some((one) => one.issues && one.repository === repository) ? issuesDue(repository, mark) : null;
      const heads = headsDue(repository);
      return issues && heads ? bothNeeds(issues, heads) : issues ?? heads;
    },
    markOf,
    onAnswer: (repository, answer) => {
      const [owner, repo] = repository.split('/') as [string, string];
      noteIssueStates(owner, repo, [...answer.labelled ?? [], ...answer.issues]);
      noteIssueChanges(repository, answer);
      takeMerges(repository, answer);
    },
    wait: (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }),
  });
}

let batch = newBatch();

/** The issue lists of one repository. When GitHub must be asked, other registered repositories that changed are asked along. */
export function membershipIssues(owner: string, repo: string): Promise<RepositoryIssues> {
  return repositoryIssues(owner, repo, { mark: issuesStamp, ask: batch.ask });
}

type IssueStates = Array<{ number: number; state: 'open' | 'closed' }>;
/** `at`: when the states were read, or brought up to date (ms). */
interface KnownStates { stamp: string; at: number; states: Map<number, 'open' | 'closed' | null> }
interface SavedStates { stamp: string; at: number; states: Array<[number, 'open' | 'closed']> }
const keptStates = new Map<string, KnownStates>();
/** What is kept says itself which mark it belongs to. */
const STATES = 'by-change';

/** The known states under the mark the repository has now, or none when nobody knows what changed (PAN-7496). */
function statesAt(repository: string, stamp: string, known: KnownStates | undefined): KnownStates {
  if (known?.stamp === stamp) return known;
  const said = known && issuesSaidSince(repository, stamp, known.at);
  // The stamp stays the old one: these are not confirmed, so the next question for the changes covers them too (PAN-7574).
  if (known && said) return { ...known, states: new Map([...known.states, ...said.map(({ number, state }) => [number, state === 'closed' ? 'closed' : 'open'] as const)]) };
  const none = { stamp, at: Date.now(), states: new Map() };
  const changes = known && changedSince(repository, known.at);
  // The answers must have reached the change that moved the mark.
  if (!known || !changes || changes.mark !== stamp) return none;
  const settled = new Map([...known.states].flatMap(([number, state]) => (state === null ? [] : [[number, state] as const])));
  return { stamp, at: changes.until, states: withChanges(settled, changes) };
}

/** `read` for the numbers whose state is not known since the repository's issues last changed. */
export function issueStatesPerChange(
  read: (owner: string, repo: string, numbers: number[]) => Promise<IssueStates>,
): (owner: string, repo: string, numbers: number[]) => Promise<IssueStates> {
  return async (owner, repo, numbers) => {
    const stamp = issuesStamp(`${owner}/${repo}`);
    if (stamp === undefined) return read(owner, repo, numbers);
    const key = `${owner}/${repo}`.toLowerCase();
    let last = keptStates.get(key);
    if (!last) {
      const saved = kept?.get(`states:${key}`, STATES)?.value as SavedStates | undefined;
      last = saved && { ...saved, states: new Map(saved.states) };
    }
    const known = statesAt(key, stamp, last);
    const { states } = known;
    const save = () => kept?.set(`states:${key}`, STATES, { stamp: known.stamp, at: known.at, states: [...states].flatMap(([number, state]) => (state === null ? [] : [[number, state]])) } satisfies SavedStates);
    keptStates.set(key, known);
    if (known !== last && states.size > 0) save();
    const missing = numbers.filter((number) => !states.has(number));
    if (missing.length > 0) {
      const answered = new Map((await read(owner, repo, missing)).map((entry) => [entry.number, entry.state]));
      for (const number of missing) states.set(number, answered.get(number) ?? null);
      // An issue GitHub did not name is asked about again after a restart.
      save();
    }
    return numbers.flatMap((number) => {
      const state = states.get(number);
      return state ? [{ number, state }] : [];
    });
  };
}

const keptHeads = new Map<string, Map<string, boolean>>();

/** What is kept of the heads. `not` holds while the default branch is where it was, or every merge since `at` is known. */
interface SavedHeads {
  sha: string | null;
  /** When the read of these began; missing in a record from before PAN-7442. */
  at?: number;
  merged: string[];
  not: string[];
}
/** The clock of this machine may be ahead of GitHub's. */
const MERGES_OVERLAP_MS = 5 * 60_000;

const savedHeads = (repository: string): SavedHeads | undefined => kept?.get(`heads:${repository.toLowerCase()}`, 'heads')?.value as SavedHeads | undefined;
const saveHeads = (repository: string, heads: SavedHeads): void => kept?.set(`heads:${repository.toLowerCase()}`, 'heads', heads);

function mergedLately(state: GitHubLocalState, repository: string): string[] {
  return (state.finishedPullRequests(repository)?.value ?? [])
    .flatMap((pr) => (pr.state === 'merged' && !pr.fromFork && pr.headBranch !== null ? [pr.headBranch] : []));
}

/** The newest merges are needed: the default branch moved while Overdeck was down, and unmerged heads were kept. */
function headsDue(repository: string): MembershipNeed | null {
  // Once they are loaded, the local state's finished pull requests tell of every merge.
  if (keptHeads.has(repository.toLowerCase())) return null;
  const sha = gitHubLocalState()?.defaultBranch(repository)?.value.sha;
  const saved = savedHeads(repository);
  if (!sha || !saved || saved.sha === sha || saved.at === undefined || saved.not.length === 0) return null;
  return { since: saved.at, labelled: false };
}

/** The kept "not merged" stays for the heads that are not among the merges since, when those reach back far enough. */
function takeMerges(repository: string, { merged, readAt }: MembershipAnswer): void {
  const state = gitHubLocalState();
  const saved = savedHeads(repository);
  if (!state || !saved || saved.at === undefined || !headsDue(repository)) return;
  const all = merged.since === null || merged.since <= saved.at - MERGES_OVERLAP_MS;
  const now = new Set([...merged.heads, ...mergedLately(state, repository)]);
  saveHeads(repository, {
    sha: state.defaultBranch(repository)?.value.sha ?? null,
    at: readAt,
    merged: [...saved.merged, ...saved.not.filter((head) => now.has(head))],
    not: all ? saved.not.filter((head) => !now.has(head)) : [],
  });
}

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
    if (!state.finishedPullRequests(repository)) {
      void state.refresh({ repository });
      throw new GitHubStateUnknownError(repository);
    }
    const key = repository.toLowerCase();
    const due = headsDue(repository);
    // `takeMerges` brings the kept heads up to date. Without an answer that is of use they are asked by name.
    if (due) await batch.ask(repository, due, { fresh: true }).catch((error: unknown) => { if (isNoAnswer(error)) throw error; });
    const sha = state.defaultBranch(repository)?.value.sha ?? null;
    let known = keptHeads.get(key);
    if (!known) {
      const saved = savedHeads(repository);
      const not = saved && sha !== null && saved.sha === sha ? saved.not : [];
      keptHeads.set(key, known = new Map([...not.map((head) => [head, false] as const), ...(saved?.merged ?? []).map((head) => [head, true] as const)]));
    }
    for (const head of mergedLately(state, repository)) known.set(head, true);
    const asked = known;
    const missing = heads.filter((head) => !asked.has(head));
    if (missing.length > 0) {
      const at = Date.now();
      const merged = new Set(await read(owner, repo, missing));
      for (const head of missing) if (asked.get(head) !== true) asked.set(head, merged.has(head));
      const all = [...asked];
      saveHeads(repository, { sha, at, merged: all.filter(([, is]) => is).map(([head]) => head), not: all.filter(([, is]) => !is).map(([head]) => head) });
    }
    return heads.filter((head) => asked.get(head) === true);
  };
}

export function resetMembershipLocalForTests(): void {
  batch = newBatch();
  resetCutOffReadsForTests();
  keptStates.clear();
  keepIssueChanges(kept);
  keptHeads.clear();
}
