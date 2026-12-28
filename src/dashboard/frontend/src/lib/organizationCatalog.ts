/**
 * PAN-7686: the repositories of one organization on GitHub, as the `gh` account of the host sees them.
 *
 * GitHub is asked only when a person opens the page, asks for more, changes a filter, searches or refreshes. The list is
 * in memory only while the page is open (`gcTime: 0`), and goes away at once when GitHub refuses it, so it never
 * outlives a lost access.
 */
import { useEffect, useState } from 'react';
import { infiniteQueryOptions, queryOptions, useInfiniteQuery, useMutation, useQueryClient, type InfiniteData } from '@tanstack/react-query';
import { toast } from 'sonner';

import { fetchWithTimeout } from './apiFetch';
import { GITHUB_LINK } from './projectSearch';

export interface CatalogProblem {
  reason: 'signed-out' | 'not-found' | 'no-access' | 'limit' | 'offline' | 'failed';
  message?: string;
  until?: string;
  account?: string;
}

export interface CatalogRepository {
  id: string;
  nameWithOwner: string;
  description: string | null;
  language: string | null;
  isArchived: boolean;
  isFork: boolean;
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
}

export interface RepositoriesPage {
  account: string;
  organization: Organization;
  /** Over all pages, with the filters. */
  total: number;
  /** Without the filters. */
  all: number;
  repositories: CatalogRepository[];
  next: string | null;
  withheld: boolean;
  /** Starred repositories that GitHub shows. Only on the first page. */
  starred?: CatalogRepository[];
  /** GitHub's id of every starred repository of this owner. */
  starredIds: string[];
  readAt: string;
}

export interface CatalogFilters {
  archived: boolean;
  forks: boolean;
}

/** GitHub gave no list, and says why. */
export class CatalogProblemError extends Error {
  constructor(readonly problem: CatalogProblem) {
    super(problem.message ?? problem.reason);
    this.name = 'CatalogProblemError';
  }
}

/** A next page came from another account than the first one: the two do not belong to one list. */
class AccountChangedError extends Error {}

export const BROWSE_ORGANIZATION_PATH = '/projects/browse';

/** Opens the page: on one organization, or on the choice of one. */
export function openOrganizationPage(org?: string): void {
  window.history.pushState({ tab: 'project-browse' }, '', org ? `${BROWSE_ORGANIZATION_PATH}?org=${encodeURIComponent(org)}` : BROWSE_ORGANIZATION_PATH);
  window.dispatchEvent(new PopStateEvent('popstate'));
}

const ORGANIZATION_LOGIN = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;

/** The login in a typed name or a pasted link. A link to a repository gives its owner. */
export function organizationOf(text: string): string | null {
  const typed = text.trim();
  const link = GITHUB_LINK.exec(typed.toLowerCase());
  // github.com/orgs/acme/repositories is a page about acme.
  const login = link ? (link[1] === 'orgs' ? link[2] : link[1]) : typed;
  return login !== undefined && ORGANIZATION_LOGIN.test(login) ? login : null;
}

/** GitHub no longer shows the list to this account, so the page must not either. */
function takesListAway({ reason }: CatalogProblem): boolean {
  return reason === 'signed-out' || reason === 'not-found' || reason === 'no-access';
}

export function clockTime(iso: string): string {
  return new Date(iso).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
}

/** What the page says about a read that failed, and GitHub's own words where they help. */
export function problemWords(error: Error, org: string | null): { text: string; detail?: string } {
  if (!(error instanceof CatalogProblemError)) return { text: 'Overdeck could not read the list.', detail: error.message };
  const { reason, message, until, account } = error.problem;
  switch (reason) {
    case 'signed-out': return { text: 'GitHub is not signed in on this computer. Run gh auth login, then try again.' };
    case 'not-found': return { text: `There is no organization ${org} on GitHub, or this account cannot see it.` };
    case 'no-access': return { text: `GitHub does not show ${org ?? 'the organizations'} to ${account ?? 'this account'}.`, detail: message };
    case 'limit': return { text: `GitHub asked for a pause${until ? ` until ${clockTime(until)}` : ''}.` };
    case 'offline': return { text: message ?? 'GitHub could not be reached.' };
    case 'failed': return { text: 'GitHub did not answer as expected.', detail: message };
  }
}

/** GitHub can ask for a pause of a minute, and the server waits for it. */
const READ_TIMEOUT_MS = 60_000;

async function read<T>(path: string, signal: AbortSignal): Promise<T> {
  const res = await fetchWithTimeout(path, { signal, timeoutMs: READ_TIMEOUT_MS });
  const body = await res.json().catch(() => null) as (T & { problem?: CatalogProblem; error?: string }) | null;
  if (!res.ok || !body) throw new Error(body?.error ?? `The server answered ${res.status}`);
  if (body.problem) throw new CatalogProblemError(body.problem);
  return body;
}

/** Nothing here asks GitHub by itself: no timer, no focus, no reconnect, no second try. */
const ONLY_WHEN_ASKED = {
  staleTime: Infinity,
  gcTime: 0,
  retry: false,
  networkMode: 'always',
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
} as const;

export const organizationsQuery = queryOptions({
  ...ONLY_WHEN_ASKED,
  queryKey: ['github-organizations'],
  queryFn: ({ signal }) => read<OrganizationsAnswer>('/api/github/organizations', signal),
});

const REPOSITORIES_QUERY_KEY = ['organization-repositories'] as const;

function repositoriesQuery(org: string, { archived, forks }: CatalogFilters) {
  return infiniteQueryOptions({
    ...ONLY_WHEN_ASKED,
    queryKey: [...REPOSITORIES_QUERY_KEY, org, archived, forks],
    queryFn: async ({ client, queryKey, pageParam, signal }) => {
      const query = new URLSearchParams({ org });
      if (pageParam !== null) query.set('after', pageParam);
      if (archived) query.set('archived', '1');
      if (forks) query.set('forks', '1');
      const page = await read<RepositoriesPage>(`/api/github/organizations/repositories?${query}`, signal);
      const first = pageParam === null ? undefined : client.getQueryData<InfiniteData<RepositoriesPage>>(queryKey)?.pages[0];
      if (first && first.account !== page.account) throw new AccountChangedError();
      return page;
    },
    initialPageParam: null as string | null,
    getNextPageParam: (last: RepositoriesPage) => last.next,
  });
}

export interface OrganizationRepositories {
  /** Empty before the first answer, and after GitHub took the list away. */
  pages: RepositoriesPage[];
  /** Why the last read brought nothing. */
  error: Error | null;
  /** GitHub no longer shows the list to this account. */
  refused: boolean;
  isReading: boolean;
  hasMore: boolean;
  readNext: () => Promise<void>;
  /** Reads the first page again. The rows stay until it is here. */
  refresh: () => void;
  /** Repeats the read that failed. */
  tryAgain: () => void;
}

export function useOrganizationRepositories(org: string, filters: CatalogFilters): OrganizationRepositories {
  const queryClient = useQueryClient();
  // A removed query with a mounted observer reads again at once, so the refusal lives here and turns the reading off.
  const [refusal, setRefusal] = useState<CatalogProblemError | null>(null);
  const options = repositoriesQuery(org, filters);
  const { data, error, isFetching, hasNextPage, isFetchNextPageError, fetchNextPage } = useInfiniteQuery({ ...options, enabled: refusal === null });

  if (refusal === null && error instanceof CatalogProblemError && takesListAway(error.problem)) setRefusal(error);
  useEffect(() => {
    if (refusal) queryClient.removeQueries({ queryKey: REPOSITORIES_QUERY_KEY });
  }, [refusal, queryClient]);

  const readNext = async () => {
    const result = await fetchNextPage({ cancelRefetch: false });
    if (result.error instanceof AccountChangedError) await queryClient.resetQueries({ queryKey: REPOSITORIES_QUERY_KEY });
  };
  const refresh = () => {
    // One page, not each page that was read. The error is in the query's state.
    queryClient.fetchInfiniteQuery({ ...options, pages: 1, staleTime: 0 }).catch(() => undefined);
  };
  return {
    pages: refusal ? [] : data?.pages ?? [],
    error: refusal ?? (error instanceof AccountChangedError ? null : error),
    refused: refusal !== null,
    isReading: isFetching,
    hasMore: refusal === null && hasNextPage,
    readNext,
    refresh,
    tryAgain: () => {
      if (refusal) setRefusal(null);
      else if (isFetchNextPageError) void readNext();
      else refresh();
    },
  };
}

export const isGithubLink = (text: string): boolean => GITHUB_LINK.test(text.trim().toLowerCase());

/** Each word is somewhere in the name, the language or the description; names come first. A link finds only its repository. */
export function searchRepositories(repositories: readonly CatalogRepository[], text: string): CatalogRepository[] {
  const wanted = text.trim().toLowerCase();
  const link = GITHUB_LINK.exec(wanted);
  if (link) {
    const address = `${link[1]}/${link[2]?.replace(/\.git$/, '') ?? ''}`;
    return repositories.filter(({ nameWithOwner }) => nameWithOwner.toLowerCase() === address);
  }
  const words = wanted.split(/\s+/);
  const byName: CatalogRepository[] = [];
  const byTheRest: CatalogRepository[] = [];
  for (const repository of repositories) {
    const name = nameOf(repository).toLowerCase();
    const missing = words.filter((word) => !name.includes(word));
    const rest = `${repository.language ?? ''}\n${repository.description ?? ''}`.toLowerCase();
    if (missing.length === 0) byName.push(repository);
    else if (missing.every((word) => rest.includes(word))) byTheRest.push(repository);
  }
  return [...byName, ...byTheRest];
}

interface RepositoryStarChange {
  id: string;
  owner: string;
  starred: boolean;
}

const REPOSITORY_STAR_KEY = ['repository-star'] as const;

export const ownerOf = ({ nameWithOwner }: CatalogRepository): string => nameWithOwner.slice(0, nameWithOwner.indexOf('/'));
export const nameOf = ({ nameWithOwner }: CatalogRepository): string => nameWithOwner.slice(nameWithOwner.indexOf('/') + 1);

export interface RepositoryStars {
  isStarred: (id: string) => boolean;
  /** At once on the page, then on the server. A failed save puts the star back and says so. */
  setStar: (repository: CatalogRepository, starred: boolean) => void;
}

/**
 * The stars of repositories that are no project here. What a person changes lies over the ids of the first page and not
 * in the query's data: a page that is being read ends with the data it began with, and would undo a star.
 */
export function useRepositoryStars(starredIds: readonly string[]): RepositoryStars {
  const queryClient = useQueryClient();
  const [saved, setSaved] = useState<Readonly<Record<string, boolean>>>({});
  const [wanted, setWanted] = useState<Readonly<Record<string, boolean | undefined>>>({});
  const { mutate } = useMutation({
    mutationKey: REPOSITORY_STAR_KEY,
    // One after another, so the last click is the last to be saved.
    scope: { id: REPOSITORY_STAR_KEY[0] },
    retry: false,
    networkMode: 'always',
    mutationFn: async (change: RepositoryStarChange) => {
      const res = await fetchWithTimeout('/api/github/organizations/star', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(change),
      });
      if (!res.ok) throw new Error(`The server answered ${res.status}`);
    },
    // Here and not in `mutate(…)`: they also run after the page is gone.
    onMutate: ({ id, starred }) => setWanted((all) => ({ ...all, [id]: starred })),
    onSuccess: (_answer, { id, starred }) => setSaved((all) => ({ ...all, [id]: starred })),
    onError: () => { toast.error('Could not save the star.'); },
    onSettled: (_answer, _error, { id }) => {
      // This save still counts. With another one waiting, the page shows what that one wants.
      const ofThisOne = queryClient.isMutating({
        mutationKey: REPOSITORY_STAR_KEY, predicate: (mutation) => (mutation.state.variables as RepositoryStarChange | undefined)?.id === id,
      });
      if (ofThisOne <= 1) setWanted((all) => ({ ...all, [id]: undefined }));
    },
  });
  const ids = new Set(starredIds);
  return {
    isStarred: (id) => wanted[id] ?? saved[id] ?? ids.has(id),
    setStar: (repository, starred) => mutate({ id: repository.id, owner: ownerOf(repository), starred }),
  };
}
