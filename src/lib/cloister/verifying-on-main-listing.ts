/**
 * PAN-7396: the open issues labelled `verifying-on-main`, for the automatic close-out.
 * PAN-7611: and the closed ones that a merge closed in the last days, in the same question. One that a
 * person or a command closed is left out: GitHub names no pull request for that close.
 *
 * All repositories that have to be listed go into one request. A repository is
 * listed again when the local GitHub state says that its issues changed, also
 * over a restart: its list is kept (PAN-7441). While it does not know the
 * repository, every 15 minutes, for the first time 15 minutes after the start,
 * or after its first turn there should have come (PAN-7683).
 * One that rests is not listed, and its last list stands (PAN-7684).
 * The answer selects candidates only: the close-out reads each issue again
 * before it acts.
 */
import type { GitHubQuotaCaller } from '@overdeck/contracts';

import { isRepositoryDeferred } from '../github-state/deferred.js';
import { KeptAnswers } from '../kept-answers.js';
import { splitProjectOf } from '../projects/issues-repo.js';
import { isRepositoryResting } from '../projects/resting.js';
import { runPartialGraphql } from '../tracker/github-issue-batch.js';
import { noAnswerBackoffMs } from '../tracker/missing-answer.js';
import { parseGitHubRepos, resolveGitHubPullRequestRepo } from '../tracker-utils.js';
import { UNKNOWN_CHANGES_WAIT_MS, type AutoCloseOutCandidate, type ClosedByMerge } from './closed-by-reference.js';
import { issuesMark, KnowableSince, type RepositoryMark } from './repository-mark.js';

export const UNANNOUNCED_LISTING_MS = 15 * 60_000;
/** How long after its close a ticket that a merge closed is looked at. */
export const CLOSED_BY_MERGE_MAX_MS = 7 * 24 * 60 * 60_000;
/** Those that changed last come first, so one that was just closed is always among them. */
const CLOSED_PAGE = 20;
const REPOSITORIES_PER_REQUEST = 50;
const FAILURE = { firstMs: 5 * 60_000, maxMs: 30 * 60_000 };
const CALLER: GitHubQuotaCaller = 'close-out';

export interface VerifyingListingDeps {
  repos: () => ReadonlyArray<{ owner: string; repo: string; prefix: string }>;
  run: (query: string) => Promise<string>;
  changedAt: (repository: string) => RepositoryMark;
  /** `owner/repo` in small letters of the code, for a ticket of a split project; else null. */
  codeRepository: (issueId: string) => string | null;
  /** The last lists, also over a restart. */
  kept: Pick<KeptAnswers<ListedIssue[]>, 'get' | 'set'>;
}

export interface ListedIssue { number: number; labels: string[]; updatedAt?: string | undefined; closed?: ClosedByMerge }

const defaultDeps: VerifyingListingDeps = {
  repos: parseGitHubRepos,
  run: (query) => runPartialGraphql(query, CALLER),
  changedAt: issuesMark,
  codeRepository: (issueId) => {
    const code = splitProjectOf(issueId) && resolveGitHubPullRequestRepo(issueId);
    return code && `${code.owner}/${code.repo}`.toLowerCase();
  },
  kept: new KeptAnswers<ListedIssue[]>('close-out-listings'),
};

interface Listing {
  listedAt: number;
  /** Null when GitHub did not answer for the repository, or nobody knew its mark. */
  changedAt: string | null;
  /** GitHub answered for the repository, so what is not among the issues is not waiting. */
  answered: boolean;
  issues: ListedIssue[];
}

interface IssueNode { number: number; updatedAt?: string; labels: { nodes: Array<{ name: string }> } | null }
interface ClosedNode extends IssueNode {
  closedAt: string;
  /** The last close. `closer` is empty for one by hand, and can be a commit. */
  timelineItems: { nodes: Array<{ closer?: { number?: number; merged?: boolean; repository?: { nameWithOwner: string } } | null }> };
}
interface Response {
  data?: Record<string, { issues: { nodes: IssueNode[] }; closed?: { nodes: ClosedNode[] } } | null> | null;
}

/** The lists of an older build hold no closed issues, so they do not count (PAN-7611). */
const keptMark = (changedAt: string): string => `with-closed ${changedAt}`;

const listed = (node: IssueNode): ListedIssue => ({ number: node.number, updatedAt: node.updatedAt, labels: node.labels?.nodes.map(({ name }) => name) ?? [] });

/** PAN-8020: with the tickets in a repository of their own, only a pull request of the code repository counts. */
function closedByMerge(node: ClosedNode, codeRepository: string | null): ListedIssue[] {
  const closer = node.timelineItems.nodes.at(-1)?.closer;
  if (codeRepository !== null && closer?.repository?.nameWithOwner.toLowerCase() !== codeRepository) return [];
  return closer?.merged === true && closer.number !== undefined ? [{ ...listed(node), closed: { at: node.closedAt, by: closer.number } }] : [];
}

const listings = new Map<string, Listing>();
let failures = 0;
let askAgainAt = 0;
let firstLookAt: number | null = null;
const knowableSince = new KnowableSince();

export function resetVerifyingListingForTests(): void {
  listings.clear();
  failures = 0;
  askAgainAt = 0;
  firstLookAt = null;
  knowableSince.clear();
}

/**
 * Whether GitHub has said which issues of this one's repository wait. Only then does it mean something that an issue is
 * not among the candidates. True for an issue of a repository that is not registered any more.
 */
export function knowsWaitingIssues(issueId: string, repos: VerifyingListingDeps['repos'] = parseGitHubRepos): boolean {
  const home = repos().find(({ prefix }) => issueId.toUpperCase().startsWith(`${prefix.toUpperCase()}-`));
  return !home || listings.get(`${home.owner}/${home.repo}`.toLowerCase())?.answered === true;
}

function isDue(listing: Listing | undefined, changedAt: RepositoryMark, knowable: number, now: number): boolean {
  if (!listing) return changedAt !== null || now - knowable >= UNKNOWN_CHANGES_WAIT_MS;
  // A state that knows the repository since the last listing has nothing to compare with yet.
  if (typeof changedAt === 'string' && listing.changedAt !== null) return changedAt !== listing.changedAt;
  return now - Math.max(listing.listedAt, knowable) >= UNANNOUNCED_LISTING_MS;
}

export async function listVerifyingOnMainIssues(now: number, overrides: Partial<VerifyingListingDeps> = {}): Promise<AutoCloseOutCandidate[]> {
  const deps = { ...defaultDeps, ...overrides };
  const repos = [...new Map(deps.repos().map((repo) => [`${repo.owner}/${repo.repo}`.toLowerCase(), repo])).entries()]
    .map(([key, repo]) => ({ key, ...repo, changedAt: deps.changedAt(`${repo.owner}/${repo.repo}`) }));

  const firstLook = firstLookAt ??= now;
  for (const { key, changedAt } of repos) {
    const kept = typeof changedAt === 'string' && !listings.has(key) ? deps.kept.get(key, keptMark(changedAt)) : null;
    if (kept) listings.set(key, { listedAt: kept.at, changedAt: changedAt!, answered: true, issues: kept.value });
  }

  const since = new Date(now - CLOSED_BY_MERGE_MAX_MS).toISOString();
  const mayBeAsked = repos.filter(({ key, changedAt }) => {
    const isDeferred = isRepositoryDeferred(key);
    const knowable = knowableSince.at(key, isDeferred, firstLook, now);
    return !isDeferred && !isRepositoryResting(key) && isDue(listings.get(key), changedAt, knowable, now);
  });
  const due = now < askAgainAt ? [] : mayBeAsked;
  try {
    for (let offset = 0; offset < due.length; offset += REPOSITORIES_PER_REQUEST) {
      const asked = due.slice(offset, offset + REPOSITORIES_PER_REQUEST);
      const selections = asked.map(({ owner, repo }, index) => `r${index}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(repo)}) { issues(states: OPEN, labels: ["verifying-on-main"], first: 100) { nodes { number updatedAt labels(first: 50) { nodes { name } } } } `
        + `closed: issues(first: ${CLOSED_PAGE}, filterBy: { states: [CLOSED], labels: ["verifying-on-main"], since: ${JSON.stringify(since)} }, orderBy: { field: UPDATED_AT, direction: DESC }) { nodes { number updatedAt closedAt labels(first: 50) { nodes { name } } `
        + 'timelineItems(last: 1, itemTypes: [CLOSED_EVENT]) { nodes { ... on ClosedEvent { closer { ... on PullRequest { number merged repository { nameWithOwner } } } } } } } } }');
      const { data } = JSON.parse(await deps.run(`query { ${selections.join(' ')} rateLimit { cost remaining limit resetAt } }`)) as Response;
      if (!data) throw new Error('GitHub returned no issue lists');
      for (const [index, { key, prefix, changedAt }] of asked.entries()) {
        const answer = data[`r${index}`];
        // One renamed or unreadable repository must not hide the others, and what it held before is no longer proven.
        const issues = answer ? [...answer.issues.nodes.map(listed), ...(answer.closed?.nodes ?? []).flatMap((node) => closedByMerge(node, deps.codeRepository(`${prefix}-${node.number}`)))] : [];
        listings.set(key, { listedAt: now, changedAt: answer ? changedAt ?? null : null, answered: Boolean(answer), issues });
        if (answer && typeof changedAt === 'string') deps.kept.set(key, keptMark(changedAt), issues);
      }
    }
    if (due.length > 0) failures = 0;
  } catch (error) {
    failures += 1;
    askAgainAt = now + noAnswerBackoffMs(failures, FAILURE);
    console.warn(`[deacon-lite] auto close-out could not list the issues on main: ${error instanceof Error ? error.message : String(error)}`);
  }
  return repos.flatMap(({ key, prefix }) => (listings.get(key)?.issues ?? [])
    // A list can be older than the last days it was asked for.
    .filter(({ closed }) => !closed || Date.parse(closed.at) > now - CLOSED_BY_MERGE_MAX_MS)
    .map(({ number, labels, updatedAt, closed }) => ({ issueId: `${prefix}-${number}`, labels, ...(updatedAt ? { updatedAt } : {}), ...(closed ? { closed } : {}) })));
}
