/**
 * PAN-7686: which organizations a person belongs to on GitHub, and the repositories of one of them, 100 for each request.
 *
 * GitHub is asked when a person asks, with the `gh` login of this computer, and nothing is kept: no file, no table, no
 * log line with a repository's name. So a list never outlives an access that was taken away.
 *
 * A read that GitHub did not answer is an answer too: it has a `problem` in place of a list. An organization that GitHub
 * leaves out of its answer is a problem, never an empty list.
 */
import { githubGraphqlPartial, type GitHubGraphqlDeps, type GitHubGraphqlError, type GitHubGraphqlPartial } from './github-quota/graphql-partial.js';
import { isNoAnswer } from './github-quota/no-answer.js';
import { GitHubQuotaPausedError, GitHubRateLimitedError } from './github-quota/pause-gate.js';
import { forgetGhUserToken, getGhUserToken, ghGitProtocol, type GitProtocol } from './github-quota/user-token.js';
import { NetworkPausedError } from './network/network-call.js';

export interface CatalogProblem {
  reason: 'signed-out' | 'not-found' | 'no-access' | 'limit' | 'offline' | 'failed';
  /** GitHub's own words, or why the request was not sent. */
  message?: string;
  /** ISO time GitHub asked to wait for (`limit`). */
  until?: string;
  /** The account that GitHub does not show the organization to (`no-access`). */
  account?: string;
}

export interface CatalogRepository {
  /** GitHub's node id: it stays when the repository is renamed. */
  id: string;
  nameWithOwner: string;
  description: string | null;
  language: string | null;
  isArchived: boolean;
  isFork: boolean;
  /** Null for a repository without commits. */
  pushedAt: string | null;
  cloneUrl: string;
}

export interface Organization {
  login: string;
  name: string | null;
}

export interface OrganizationsAnswer {
  account: string | null;
  organizations: Organization[];
  problem?: CatalogProblem;
}

export interface RepositoriesPage {
  account: string;
  organization: Organization;
  /** How many repositories the list has, over all its pages. */
  total: number;
  /** How many there are without the filters. */
  all: number;
  repositories: CatalogRepository[];
  /** Where the next page starts; null on the last one. */
  next: string | null;
  /** GitHub left something of this organization out. */
  withheld: boolean;
  readAt: string;
}

export interface RepositoriesRequest {
  org: string;
  /** `next` of the page before; null for the first page. */
  after: string | null;
  /** Archived repositories too. */
  archived: boolean;
  /** Forks too. */
  forks: boolean;
}

export interface OrganizationDeps extends GitHubGraphqlDeps {
  gitProtocol?: () => Promise<GitProtocol>;
}

const ORGANIZATIONS_QUERY = `query {
  rateLimit { cost }
  viewer { login organizations(first: 100) { nodes { login name } } }
}`;

const REPOSITORIES_QUERY = `query($org: String!, $after: String, $archived: Boolean, $forks: Boolean) {
  rateLimit { cost }
  viewer { login }
  organization(login: $org) {
    login name
    all: repositories(first: 1) { totalCount }
    repositories(first: 100, after: $after, isArchived: $archived, isFork: $forks, orderBy: {field: PUSHED_AT, direction: DESC}) {
      totalCount
      pageInfo { hasNextPage endCursor }
      nodes { id nameWithOwner description isArchived isFork pushedAt primaryLanguage { name } }
    }
  }
}`;

interface RepositoryNode extends Omit<CatalogRepository, 'language' | 'cloneUrl'> {
  primaryLanguage: { name: string } | null;
}

interface OrganizationsData {
  viewer: { login: string; organizations: { nodes: Array<Organization | null> | null } | null } | null;
}

interface RepositoriesData {
  viewer: { login: string } | null;
  organization: (Organization & {
    all: { totalCount: number } | null;
    repositories: {
      totalCount: number;
      pageInfo: { hasNextPage: boolean; endCursor: string | null };
      nodes: Array<RepositoryNode | null> | null;
    } | null;
  }) | null;
}

function problemOf(error: unknown): CatalogProblem {
  // First: `isNoAnswer` is true for these too.
  if (error instanceof GitHubRateLimitedError || error instanceof GitHubQuotaPausedError) return { reason: 'limit', until: error.until };
  // Never sent, and not because GitHub is away: only the error knows why.
  if (error instanceof NetworkPausedError && error.reason !== 'offline') return { reason: 'offline', message: error.message };
  if (isNoAnswer(error)) return { reason: 'offline' };
  const message = error instanceof Error ? error.message : String(error);
  return message.startsWith('GitHub GraphQL: HTTP 401') ? { reason: 'signed-out' } : { reason: 'failed', message };
}

function noAccess(errors: readonly GitHubGraphqlError[], account: string | undefined): CatalogProblem {
  const message = errors.map((error) => error.message).join('; ');
  return { reason: 'no-access', ...(message ? { message } : {}), ...(account ? { account } : {}) };
}

/** One question to GitHub with the `gh` login, or why it has no answer. */
async function ask<T>(query: string, variables: Record<string, unknown>, deps: OrganizationDeps): Promise<GitHubGraphqlPartial<T> | { problem: CatalogProblem }> {
  try {
    const token = await (deps.userToken ?? getGhUserToken)();
    if (token === null) return { problem: { reason: 'signed-out' } };
    return await githubGraphqlPartial<T>(query, variables, { caller: 'ui' }, { ...deps, userToken: async () => token });
  } catch (error) {
    return { problem: problemOf(error) };
  }
}

/** The organizations of the `gh` account. */
export async function readOrganizations(deps: OrganizationDeps = {}): Promise<OrganizationsAnswer> {
  // `gh auth login`, `logout` and `switch` count at once.
  forgetGhUserToken();
  const answer = await ask<OrganizationsData>(ORGANIZATIONS_QUERY, {}, deps);
  if ('problem' in answer) return { account: null, organizations: [], problem: answer.problem };
  const { viewer } = answer.data;
  const account = viewer?.login ?? null;
  const nodes = viewer?.organizations?.nodes;
  if (!nodes) return { account, organizations: [], problem: noAccess(answer.errors, viewer?.login) };
  return { account, organizations: nodes.flatMap((node) => (node ? [{ login: node.login, name: node.name }] : [])) };
}

const cloneUrlOf = (nameWithOwner: string, protocol: GitProtocol): string =>
  (protocol === 'ssh' ? `git@github.com:${nameWithOwner}.git` : `https://github.com/${nameWithOwner}.git`);

/** One page of an organization's repositories, the last changed ones first. */
export async function readOrganizationRepositories(
  { org, after, archived, forks }: RepositoriesRequest,
  deps: OrganizationDeps = {},
): Promise<RepositoriesPage | { problem: CatalogProblem }> {
  if (after === null) forgetGhUserToken();
  const [answer, protocol] = await Promise.all([
    // A filter that is left out is no filter; `true` would show only the archived ones.
    ask<RepositoriesData>(REPOSITORIES_QUERY, { org, after, ...(archived ? {} : { archived: false }), ...(forks ? {} : { forks: false }) }, deps),
    (deps.gitProtocol ?? ghGitProtocol)(),
  ]);
  if ('problem' in answer) return answer;
  const { data: { viewer, organization }, errors } = answer;
  if (organization === null && errors.some((error) => error.type === 'NOT_FOUND')) return { problem: { reason: 'not-found' } };
  if (!organization?.repositories?.nodes) return { problem: noAccess(errors, viewer?.login) };
  const { totalCount, pageInfo, nodes } = organization.repositories;
  return {
    account: viewer?.login ?? '',
    organization: { login: organization.login, name: organization.name },
    total: totalCount,
    all: organization.all?.totalCount ?? totalCount,
    repositories: nodes.flatMap((node) => (node ? [repositoryOf(node, protocol)] : [])),
    next: pageInfo.hasNextPage ? pageInfo.endCursor : null,
    withheld: errors.some((error) => error.path?.[0] === 'organization'),
    readAt: new Date().toISOString(),
  };
}

function repositoryOf({ primaryLanguage, ...node }: RepositoryNode, protocol: GitProtocol): CatalogRepository {
  return { ...node, language: primaryLanguage?.name ?? null, cloneUrl: cloneUrlOf(node.nameWithOwner, protocol) };
}
