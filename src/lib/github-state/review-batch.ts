/**
 * PAN-6698 D-3: the review decision of every open PR in one GraphQL query, 100
 * per page at one point each. Only GraphQL has `reviewDecision`, which applies
 * the repository's required-approval rules.
 */
import { readGraphqlRateLimit } from '../github-graphql-run.js';
import { runGh, type GhExecFn } from '../github-quota/run-gh.js';

const QUERY = `query($owner:String!,$name:String!,$after:String){
  rateLimit{cost remaining resetAt limit}
  repository(owner:$owner,name:$name){pullRequests(states:OPEN,first:100,after:$after){nodes{number reviewDecision} pageInfo{hasNextPage endCursor}}}
}`;

interface BatchResponse {
  data?: {
    repository?: {
      pullRequests: { nodes: Array<{ number: number; reviewDecision: string | null }>; pageInfo: { hasNextPage: boolean; endCursor: string | null } };
    } | null;
  };
}

export async function readReviewDecisions(repository: string, page: () => void, exec?: GhExecFn): Promise<ReadonlyMap<number, string | null>> {
  const [owner = '', name = ''] = repository.split('/');
  const decisions = new Map<number, string | null>();
  for (let after: string | null = null; ;) {
    page();
    const { stdout } = await runGh([
      'api', 'graphql', '-f', `query=${QUERY}`, '-f', `owner=${owner}`, '-f', `name=${name}`, ...(after === null ? [] : ['-f', `after=${after}`]),
    ], { caller: 'github-state', timeout: 30_000, onSuccess: readGraphqlRateLimit, ...(exec ? { exec } : {}) });
    const prs = (JSON.parse(stdout) as BatchResponse).data?.repository?.pullRequests;
    if (!prs) throw new Error(`no pull requests in the review batch of ${repository}`);
    for (const { number, reviewDecision } of prs.nodes) decisions.set(number, reviewDecision);
    if (!prs.pageInfo.hasNextPage || prs.pageInfo.endCursor === null) return decisions;
    after = prs.pageInfo.endCursor;
  }
}
