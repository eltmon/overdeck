import { readGraphqlRateLimit } from '../github-graphql-run.js';
import { runGh } from '../github-quota/run-gh.js';
import { readRemoteBranches } from './ticket-remote-branches.js';
import type { TicketCandidatePr, TicketSearchPage, TicketSourceCallOptions, TicketWorkSource } from './ticket-work-search.js';

export interface GitHubTicketSourceInput {
  projectKey: string;
  repoKey: string;
  repoPath: string;
  /** "owner/name" */
  repository: string;
}

export interface GitHubTicketSourceDeps {
  runGh?: typeof runGh;
  remoteBranches?: typeof readRemoteBranches;
}

const MAX_BUFFER = 16 * 1024 * 1024;

/**
 * PAN-7137 D-1: GitHub allows five `OR` operators in one search. A seventh key
 * answers `issueCount: 0` with no error, which looks like "nothing found"
 * (probed 2026-12-24), so a longer query is refused here.
 */
export const GITHUB_MAX_KEYS_PER_SEARCH = 6;

const TICKET_PR_FRAGMENT = `fragment TicketPr on PullRequest {
  number url title body state headRefName headRefOid baseRefName isCrossRepository author { login }
  commits(first: 100) { totalCount nodes { commit { message } } }
}`;

/** The query before the fragment: `isGhRead` takes only a text that begins with a query for a read (PAN-7380). */
const SEARCH_QUERY = `query($q: String!) {
  rateLimit { cost remaining resetAt limit }
  search(type: ISSUE, query: $q, first: 50) {
    issueCount
    nodes { ... on PullRequest { ...TicketPr } }
  }
}

${TICKET_PR_FRAGMENT}`;

export function buildBranchQuery(count: number): string {
  const vars = Array.from({ length: count }, (_, i) => `$b${i}: String!`).join(', ');
  const fields = Array.from(
    { length: count },
    (_, i) => `    b${i}: pullRequests(headRefName: $b${i}, first: 5, states: [OPEN, MERGED, CLOSED]) { nodes { ...TicketPr } }`,
  ).join('\n');
  return `${TICKET_PR_FRAGMENT}

query($owner: String!, $name: String!, ${vars}) {
  rateLimit { cost remaining resetAt limit }
  repository(owner: $owner, name: $name) {
${fields}
  }
}`;
}

const GH_STATE: Record<string, 'open' | 'merged' | 'closed'> = { OPEN: 'open', MERGED: 'merged', CLOSED: 'closed' };

interface RawTicketPrNode {
  number: number;
  url: string;
  title: string;
  body: string;
  state: string;
  headRefName: string;
  headRefOid: string;
  baseRefName: string;
  isCrossRepository: boolean;
  author: { login: string } | null;
  commits: { totalCount: number; nodes: Array<{ commit: { message: string } }> };
}

function toCandidatePr(node: RawTicketPrNode): TicketCandidatePr {
  return {
    number: node.number,
    url: node.url,
    title: node.title,
    body: node.body,
    state: GH_STATE[node.state] ?? 'closed',
    headRef: node.headRefName,
    headSha: node.headRefOid,
    baseRef: node.baseRefName,
    isCrossRepository: node.isCrossRepository,
    author: node.author?.login ?? null,
    commitMessages: node.commits.nodes.map((n) => n.commit.message),
    commitsTruncated: node.commits.totalCount > node.commits.nodes.length,
  };
}

/** One GitHub search for `keys` over all of `repositories` ("owner/name"). */
async function searchRepositoriesOnce(
  repositories: readonly string[],
  keys: readonly string[],
  timeoutMs: number,
  runGhFn: typeof runGh,
): Promise<TicketSearchPage> {
  if (keys.length === 0 || keys.length > GITHUB_MAX_KEYS_PER_SEARCH) {
    throw new Error(`A GitHub search takes 1 to ${GITHUB_MAX_KEYS_PER_SEARCH} ticket keys, not ${keys.length}`);
  }
  const scope = repositories.map((repository) => `repo:${repository}`).join(' ');
  const q = `${scope} is:pr ${keys.map((key) => `"${key}"`).join(' OR ')}`;
  const { stdout } = await runGhFn(['api', 'graphql', '-f', `query=${SEARCH_QUERY}`, '-f', `q=${q}`], {
    caller: 'ui',
    timeout: timeoutMs,
    maxBuffer: MAX_BUFFER,
    onSuccess: readGraphqlRateLimit,
  });
  const parsed = JSON.parse(stdout) as {
    data: { search: { issueCount: number; nodes: Array<RawTicketPrNode | Record<string, unknown>> } };
  };
  const nodes = parsed.data.search.nodes.filter((node): node is RawTicketPrNode => typeof (node as RawTicketPrNode).number === 'number');
  return {
    prs: nodes.map(toCandidatePr),
    truncated: parsed.data.search.issueCount > 50,
  };
}

/** "owner/name" in lower case, of a pull request's address. */
const repositoryOfUrl = (url: string): string | undefined =>
  /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/\d+$/.exec(url)?.[1]?.toLowerCase();

/**
 * PAN-7388: one search over many repositories, by "owner/name" in lower case. A
 * repository that is absent was not read completely: search it alone.
 *
 * One busy repository can fill the 50 results and hide the others. So after a
 * full page the repositories it does not name are asked once more, together.
 */
export async function searchGitHubRepositories(
  repositories: readonly string[],
  keys: readonly string[],
  opts: TicketSourceCallOptions,
  deps: Pick<GitHubTicketSourceDeps, 'runGh'> = {},
): Promise<Map<string, TicketCandidatePr[]>> {
  const runGhFn = deps.runGh ?? runGh;
  const deadline = Date.now() + opts.timeoutMs;
  const found = new Map<string, TicketCandidatePr[]>();
  const take = (asked: readonly string[], prs: readonly TicketCandidatePr[]) => {
    for (const repository of asked) found.set(repository.toLowerCase(), []);
    for (const pr of prs) {
      const repository = repositoryOfUrl(pr.url);
      if (repository) found.get(repository)?.push(pr);
    }
  };

  const first = await searchRepositoriesOnce(repositories, keys, opts.timeoutMs, runGhFn);
  if (!first.truncated) {
    take(repositories, first.prs);
    return found;
  }
  const busy = new Set(first.prs.map((pr) => repositoryOfUrl(pr.url)));
  const quiet = repositories.filter((repository) => !busy.has(repository.toLowerCase()));
  // A page that names no asked repository does not say which ones are busy.
  if (quiet.length === 0 || quiet.length === repositories.length) return found;
  const remaining = deadline - Date.now();
  if (remaining <= 0) return found;
  try {
    const second = await searchRepositoriesOnce(quiet, keys, remaining, runGhFn);
    if (!second.truncated) take(quiet, second.prs);
  } catch {
    // Each of these repositories searches alone.
  }
  return found;
}

export function createGitHubTicketSource(input: GitHubTicketSourceInput, deps: GitHubTicketSourceDeps = {}): TicketWorkSource {
  const runGhFn = deps.runGh ?? runGh;
  const remoteBranchesFn = deps.remoteBranches ?? readRemoteBranches;
  const slashIndex = input.repository.indexOf('/');
  const owner = input.repository.slice(0, slashIndex);
  const name = input.repository.slice(slashIndex + 1);
  const searchPullRequests = (keys: readonly string[], opts: TicketSourceCallOptions) =>
    searchRepositoriesOnce([input.repository], keys, opts.timeoutMs, runGhFn);

  async function pullRequestsForBranches(
    branches: string[],
    opts: TicketSourceCallOptions,
  ): Promise<Map<string, TicketCandidatePr[]>> {
    const deadline = Date.now() + opts.timeoutMs;
    const result = new Map<string, TicketCandidatePr[]>();
    for (let start = 0; start < branches.length; start += 20) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('timed out before a branch lookup chunk');
      const chunk = branches.slice(start, start + 20);
      const query = buildBranchQuery(chunk.length);
      const args = ['api', 'graphql', '-f', `query=${query}`, '-f', `owner=${owner}`, '-f', `name=${name}`];
      chunk.forEach((branch, i) => {
        args.push('-f', `b${i}=${branch}`);
      });
      const { stdout } = await runGhFn(args, {
        caller: 'ui',
        timeout: remaining,
        maxBuffer: MAX_BUFFER,
        onSuccess: readGraphqlRateLimit,
      });
      const parsed = JSON.parse(stdout) as {
        data: { repository: Record<string, { nodes: RawTicketPrNode[] } | null> };
      };
      chunk.forEach((branch, i) => {
        const nodes = parsed.data.repository[`b${i}`]?.nodes ?? [];
        result.set(branch, nodes.map(toCandidatePr));
      });
    }
    return result;
  }

  return {
    projectKey: input.projectKey,
    repoKey: input.repoKey,
    forge: 'github',
    repository: input.repository,
    repoPath: input.repoPath,
    candidatePullRequests: (key, opts) => searchPullRequests([key], opts),
    joinedSearch: { maxKeys: GITHUB_MAX_KEYS_PER_SEARCH, search: searchPullRequests },
    pullRequestsForBranches,
    remoteBranches: (opts) => remoteBranchesFn(input.repoPath, opts.timeoutMs),
  };
}
