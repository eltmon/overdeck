/**
 * PAN-7396: many GitHub issues in one request.
 *
 * One GraphQL query holds an alias per issue, also for issues of different
 * repositories, so 300 order-book issues cost 3 requests instead of 300. The
 * issue bodies are left out: they are most of the bytes, and only an opened
 * issue page shows one.
 */
import { aboutRequest, numbersOf } from '../github-quota/about.js';
import type { GitHubQuotaCaller } from '@overdeck/contracts';

import { runGh } from '../github-quota/run-gh.js';
import { readGraphqlRateLimit } from '../github-graphql-run.js';
import type { Issue } from './interface.js';

export const ISSUES_PER_REQUEST = 100;

export interface GitHubIssueRef {
  owner: string;
  repo: string;
  number: number;
}

export type GitHubIssueAnswer = { kind: 'found'; issue: Issue } | { kind: 'not-found' | 'unavailable' };

interface IssueNode {
  databaseId: number | null;
  number: number;
  title: string;
  state: 'OPEN' | 'CLOSED';
  stateReason: string | null;
  url: string;
  createdAt: string;
  updatedAt: string;
  author: { login: string } | null;
  assignees: { nodes: Array<{ login: string }> };
  labels: { nodes: Array<{ name: string }> } | null;
}

interface BatchResponse {
  data?: Record<string, Record<string, IssueNode | null> | null> | null;
  errors?: Array<{ type?: string; path?: Array<string | number> }>;
}

const ISSUE_FIELDS = 'fragment IssueRow on Issue { databaseId number title state stateReason url createdAt updatedAt author { login } assignees(first: 1) { nodes { login } } labels(first: 50) { nodes { name } } }';

/** The same row `GitHubTracker.getIssue` gives, without the body. */
function toIssue(node: IssueNode): Issue {
  const labels = node.labels?.nodes.map((label) => label.name) ?? [];
  const closed = node.state === 'CLOSED';
  return {
    id: String(node.databaseId ?? node.number),
    ref: `#${node.number}`,
    title: node.title,
    description: '',
    state: closed ? 'closed' : labels.includes('in-progress') ? 'in_progress' : 'open',
    ...(closed && (node.stateReason === 'NOT_PLANNED' || node.stateReason === 'DUPLICATE') ? { canonicalState: 'canceled' as const } : {}),
    labels,
    author: node.author?.login,
    assignee: node.assignees.nodes[0]?.login,
    url: node.url,
    tracker: 'github',
    createdAt: node.createdAt,
    updatedAt: node.updatedAt,
  };
}

/** One query, sent once. `gh` exits 1 when one alias fails, and still prints the answer for all others: that is returned. */
export async function runPartialGraphql(query: string, caller: GitHubQuotaCaller): Promise<string> {
  try {
    return (await runGh(['api', 'graphql', '-f', `query=${query}`], { caller, timeout: 15_000, onSuccess: readGraphqlRateLimit })).stdout;
  } catch (error) {
    const stdout = (error as { stdout?: unknown }).stdout;
    if (typeof stdout === 'string' && hasData(stdout)) return stdout;
    throw error;
  }
}

function hasData(stdout: string): boolean {
  try {
    return Boolean((JSON.parse(stdout) as BatchResponse).data);
  } catch {
    return false;
  }
}

/**
 * The answers for `refs` (at most `ISSUES_PER_REQUEST`), in their order. One
 * request, sent once: a failure of the whole request rejects. `not-found` only
 * when GitHub names that very issue as missing.
 */
export async function readGitHubIssueBatch(
  refs: readonly GitHubIssueRef[],
  run: (query: string) => Promise<string> = (query) => runPartialGraphql(query, 'tracker-client'),
): Promise<GitHubIssueAnswer[]> {
  if (refs.length === 0) return [];
  if (refs.length > ISSUES_PER_REQUEST) throw new RangeError(`at most ${ISSUES_PER_REQUEST} issues in one request`);
  const repositories = new Map<string, { alias: string; ref: GitHubIssueRef; fields: string[] }>();
  const aliases = refs.map((ref, index) => {
    const slug = `${ref.owner}/${ref.repo}`.toLowerCase();
    const repository = repositories.get(slug) ?? { alias: `r${repositories.size}`, ref, fields: [] };
    repositories.set(slug, repository);
    repository.fields.push(`i${index}: issue(number: ${ref.number}) { ...IssueRow }`);
    return [repository.alias, `i${index}`] as const;
  });
  const selections = [...repositories.values()].map(({ alias, ref, fields }) =>
    `${alias}: repository(owner: ${JSON.stringify(ref.owner)}, name: ${JSON.stringify(ref.repo)}) { ${fields.join(' ')} }`);
  const response = JSON.parse(await aboutRequest('issues', numbersOf(refs.map(({ owner, repo, number }) => ({ repository: `${owner}/${repo}`, number }))),
    () => run(`query { ${selections.join(' ')} rateLimit { cost remaining limit resetAt } } ${ISSUE_FIELDS}`))) as BatchResponse;
  if (!response.data) throw new Error('GitHub returned no issue data');

  const missing = new Set((response.errors ?? []).filter((error) => error.type === 'NOT_FOUND').map((error) => (error.path ?? []).join('.')));
  return aliases.map(([repository, issue]): GitHubIssueAnswer => {
    const node = response.data![repository]?.[issue];
    if (node) return { kind: 'found', issue: toIssue(node) };
    return { kind: missing.has(`${repository}.${issue}`) ? 'not-found' : 'unavailable' };
  });
}
