/**
 * PAN-7420: several pull requests in one question, for looks. It gives what
 * `gh pr view` and the reviews read give, in the same types, so the same
 * functions judge both. A decision never reads through here.
 */
import { githubGraphqlPartial } from '../github-quota/graphql-partial.js';
import { fetchPullRequestByNumber, type IssuePullRequestData } from '../overdeck/pull-requests.js';
import { defaultReadGitHubReviews, type GitHubReviewsAtHead } from './forge-approval-at-head.js';

export interface PullRequestRef { repository: string; number: number }
export interface PullRequestAnswer { view: IssuePullRequestData; reviews: GitHubReviewsAtHead }

/** Pull requests in one query; its cost stays 1 point. */
export const PULL_REQUESTS_PER_QUERY = 20;

/** The close-out asks for the same (`close-out-facts.ts`). */
export const PULL_REQUEST_FRAGMENT = 'fragment F on PullRequest{number title url state isDraft baseRefName headRefName headRefOid createdAt updatedAt mergedAt'
  + ' reviewDecision mergeable isCrossRepository author{login}'
  + ' comments(last:100){totalCount nodes{id body createdAt authorAssociation author{__typename login}}}'
  + ' reviews(last:100){totalCount nodes{id fullDatabaseId state submittedAt authorAssociation author{__typename login} commit{oid}}}'
  + ' commits(last:1){nodes{commit{oid committedDate authoredDate statusCheckRollup{contexts(first:100){totalCount nodes{__typename'
  + ' ...on CheckRun{name status conclusion detailsUrl startedAt checkSuite{workflowRun{workflow{name}}}}'
  + ' ...on StatusContext{context state targetUrl createdAt}}}}}}}}';

interface Page<T> { totalCount: number; nodes: T[] }
interface Author { __typename?: string; login: string }
interface RawCheck {
  __typename: string; name?: string; status?: string; conclusion?: string | null; detailsUrl?: string | null; startedAt?: string | null;
  checkSuite?: { workflowRun?: { workflow?: { name?: string } } | null } | null;
  context?: string; state?: string; targetUrl?: string | null; createdAt?: string;
}
export interface RawPullRequest extends Pick<IssuePullRequestData,
  'number' | 'title' | 'url' | 'state' | 'isDraft' | 'baseRefName' | 'headRefName' | 'headRefOid' | 'createdAt' | 'updatedAt' | 'reviewDecision' | 'mergeable' | 'isCrossRepository'> {
  mergedAt: string | null;
  author: Author | null;
  comments: Page<{ id: string; body: string; createdAt: string; authorAssociation: string; author: Author | null }>;
  reviews: Page<{ id: string; fullDatabaseId: string | null; state: string; submittedAt: string | null; authorAssociation: string; author: Author | null; commit: { oid: string } | null }>;
  commits: { nodes: Array<{ commit: { oid: string; committedDate: string; authoredDate: string; statusCheckRollup: { contexts: Page<RawCheck> } | null } }> };
}

const whole = (page: Page<unknown> | undefined): boolean => !page || page.nodes.length >= page.totalCount;
/** Whether the answer has all comments, reviews and checks, and not only their first page. */
export const isWhole = (raw: RawPullRequest): boolean => whole(raw.comments) && whole(raw.reviews) && whole(raw.commits.nodes[0]?.commit.statusCheckRollup?.contexts);

function checkRow(row: RawCheck): IssuePullRequestData['statusCheckRollup'][number] & { startedAt?: string } {
  const started = row.startedAt ?? row.createdAt;
  return row.__typename === 'CheckRun'
    ? { __typename: row.__typename, name: row.name, status: row.status, conclusion: row.conclusion ?? '', detailsUrl: row.detailsUrl ?? '', workflowName: row.checkSuite?.workflowRun?.workflow?.name ?? '', ...(started ? { startedAt: started } : {}) }
    : { __typename: row.__typename, context: row.context, state: row.state, targetUrl: row.targetUrl ?? '', ...(started ? { startedAt: started } : {}) };
}

export function answerOf(raw: RawPullRequest): PullRequestAnswer {
  const head = raw.commits.nodes[0]?.commit;
  const { comments, reviews, commits: _, mergedAt, ...fields } = raw;
  return {
    view: {
      ...fields, ...(mergedAt ? { mergedAt } : {}), comments: comments.nodes, statusCheckRollup: (head?.statusCheckRollup?.contexts.nodes ?? []).map(checkRow),
      commits: head ? [{ oid: head.oid, committedDate: head.committedDate, authoredDate: head.authoredDate }] : [],
      // No look reads these.
      reviewRequests: [], additions: 0, deletions: 0, changedFiles: 0, files: [], labels: [], body: '',
    },
    reviews: {
      headRefOid: raw.headRefOid ?? null,
      reviews: reviews.nodes.map(({ fullDatabaseId, ...review }) => ({ ...review, databaseId: fullDatabaseId === null ? null : Number(fullDatabaseId) })),
    },
  };
}

/** A pull request with more than one page of something, as a decision reads it. */
async function readInFull({ repository, number }: PullRequestRef): Promise<PullRequestAnswer> {
  const [read, reviews] = await Promise.all([fetchPullRequestByNumber('', repository, number), defaultReadGitHubReviews(repository, number)]);
  if (!read.pr) throw new Error(read.error ?? `${repository}#${number} could not be read`);
  return { view: read.pr, reviews };
}

async function askOnce(refs: readonly PullRequestRef[]): Promise<Array<PullRequestAnswer | Error>> {
  const fields = refs.map(({ repository, number }, index) => {
    const [owner, name] = repository.split('/');
    return `p${index}:repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}){pullRequest(number:${number}){...F}}`;
  });
  let result: Awaited<ReturnType<typeof githubGraphqlPartial<Record<string, { pullRequest: RawPullRequest | null } | null>>>>;
  try {
    result = await githubGraphqlPartial(`query{${fields.join(' ')} rateLimit{cost remaining limit resetAt}} ${PULL_REQUEST_FRAGMENT}`, {}, { caller: 'pr-facts' });
  } catch (error) {
    return refs.map(() => (error instanceof Error ? error : new Error(String(error))));
  }
  const { data, errors } = result;
  return Promise.all(refs.map(async (ref, index) => {
    const raw = data[`p${index}`]?.pullRequest;
    const failure = errors.find(({ path }) => path?.[0] === `p${index}`);
    // A part GitHub could not answer is null in `raw`, and null would read as "none".
    if (!raw || failure) return new Error(failure?.message ?? `GitHub did not answer for ${ref.repository}#${ref.number}`);
    if (isWhole(raw)) return answerOf(raw);
    return readInFull(ref).catch((error: unknown) => (error instanceof Error ? error : new Error(String(error))));
  }));
}

/** One answer or error for each, in their order. Never rejects. */
export async function askPullRequests(refs: readonly PullRequestRef[]): Promise<Array<PullRequestAnswer | Error>> {
  const parts: PullRequestRef[][] = [];
  for (let from = 0; from < refs.length; from += PULL_REQUESTS_PER_QUERY) parts.push(refs.slice(from, from + PULL_REQUESTS_PER_QUERY));
  return (await Promise.all(parts.map(askOnce))).flat();
}
