/**
 * PAN-7396: the open issues labelled `verifying-on-main`, for the automatic close-out.
 *
 * All repositories that have to be listed go into one request. A repository is
 * listed again when the local GitHub state says that its issues changed, also
 * over a restart: its list is kept (PAN-7441). While it does not know the
 * repository, every 15 minutes, for the first time 15 minutes after the start.
 * The answer selects candidates only: the close-out reads each issue again
 * before it acts.
 */
import type { GitHubQuotaCaller } from '@overdeck/contracts';

import { KeptAnswers } from '../kept-answers.js';
import { runPartialGraphql } from '../tracker/github-issue-batch.js';
import { noAnswerBackoffMs } from '../tracker/missing-answer.js';
import { parseGitHubRepos } from '../tracker-utils.js';
import { UNKNOWN_CHANGES_WAIT_MS, type AutoCloseOutCandidate } from './closed-by-reference.js';
import { issuesMark, type RepositoryMark } from './repository-mark.js';

export const UNANNOUNCED_LISTING_MS = 15 * 60_000;
const REPOSITORIES_PER_REQUEST = 50;
const FAILURE = { firstMs: 5 * 60_000, maxMs: 30 * 60_000 };
const CALLER: GitHubQuotaCaller = 'close-out';

export interface VerifyingListingDeps {
  repos: () => ReadonlyArray<{ owner: string; repo: string; prefix: string }>;
  run: (query: string) => Promise<string>;
  changedAt: (repository: string) => RepositoryMark;
  /** The last lists, also over a restart. */
  kept: Pick<KeptAnswers<ListedIssue[]>, 'get' | 'set'>;
}

export interface ListedIssue { number: number; labels: string[]; updatedAt?: string | undefined }

const defaultDeps: VerifyingListingDeps = {
  repos: parseGitHubRepos,
  run: (query) => runPartialGraphql(query, CALLER),
  changedAt: issuesMark,
  kept: new KeptAnswers<ListedIssue[]>('close-out-listings'),
};

interface Listing {
  listedAt: number;
  /** Null when GitHub did not answer for the repository, or nobody knew its mark. */
  changedAt: string | null;
  issues: ListedIssue[];
}

interface Response {
  data?: Record<string, { issues: { nodes: Array<{ number: number; updatedAt?: string; labels: { nodes: Array<{ name: string }> } | null }> } } | null> | null;
}

const listings = new Map<string, Listing>();
let failures = 0;
let askAgainAt = 0;
let firstLookAt: number | null = null;

export function resetVerifyingListingForTests(): void {
  listings.clear();
  failures = 0;
  askAgainAt = 0;
  firstLookAt = null;
}

function isDue(listing: Listing | undefined, changedAt: RepositoryMark, now: number): boolean {
  if (!listing) return changedAt !== null || now - (firstLookAt ?? now) >= UNKNOWN_CHANGES_WAIT_MS;
  // A state that knows the repository since the last listing has nothing to compare with yet.
  if (typeof changedAt === 'string' && listing.changedAt !== null) return changedAt !== listing.changedAt;
  return now - listing.listedAt >= UNANNOUNCED_LISTING_MS;
}

export async function listVerifyingOnMainIssues(now: number, overrides: Partial<VerifyingListingDeps> = {}): Promise<AutoCloseOutCandidate[]> {
  const deps = { ...defaultDeps, ...overrides };
  const repos = [...new Map(deps.repos().map((repo) => [`${repo.owner}/${repo.repo}`.toLowerCase(), repo])).entries()]
    .map(([key, repo]) => ({ key, ...repo, changedAt: deps.changedAt(`${repo.owner}/${repo.repo}`) }));

  firstLookAt ??= now;
  for (const { key, changedAt } of repos) {
    const kept = typeof changedAt === 'string' && !listings.has(key) ? deps.kept.get(key, changedAt) : null;
    if (kept) listings.set(key, { listedAt: kept.at, changedAt: changedAt!, issues: kept.value });
  }

  const due = now < askAgainAt ? [] : repos.filter(({ key, changedAt }) => isDue(listings.get(key), changedAt, now));
  try {
    for (let offset = 0; offset < due.length; offset += REPOSITORIES_PER_REQUEST) {
      const asked = due.slice(offset, offset + REPOSITORIES_PER_REQUEST);
      const selections = asked.map(({ owner, repo }, index) => `r${index}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(repo)}) { issues(states: OPEN, labels: ["verifying-on-main"], first: 100) { nodes { number updatedAt labels(first: 50) { nodes { name } } } } }`);
      const { data } = JSON.parse(await deps.run(`query { ${selections.join(' ')} rateLimit { cost remaining limit resetAt } }`)) as Response;
      if (!data) throw new Error('GitHub returned no issue lists');
      for (const [index, { key, changedAt }] of asked.entries()) {
        const nodes = data[`r${index}`]?.issues.nodes;
        // One renamed or unreadable repository must not hide the others, and what it held before is no longer proven.
        const issues: ListedIssue[] = (nodes ?? []).map((node) => ({ number: node.number, updatedAt: node.updatedAt, labels: node.labels?.nodes.map(({ name }) => name) ?? [] }));
        listings.set(key, { listedAt: now, changedAt: nodes ? changedAt ?? null : null, issues });
        if (nodes && typeof changedAt === 'string') deps.kept.set(key, changedAt, issues);
      }
    }
    if (due.length > 0) failures = 0;
  } catch (error) {
    failures += 1;
    askAgainAt = now + noAnswerBackoffMs(failures, FAILURE);
    console.warn(`[deacon-lite] auto close-out could not list the issues on main: ${error instanceof Error ? error.message : String(error)}`);
  }
  return repos.flatMap(({ key, prefix }) => (listings.get(key)?.issues ?? []).map(({ number, labels, updatedAt }) => ({ issueId: `${prefix}-${number}`, labels, ...(updatedAt ? { updatedAt } : {}) })));
}
