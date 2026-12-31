/**
 * PAN-7807: which registered project a ticket belongs to. One lookup for the whole browser.
 *
 * Several projects can share an issue prefix, and then only the server knows the home project of a
 * ticket (`GET /api/issue-homes`). A ticket without a home belongs to no project. The homes are read
 * only when two registered projects list one prefix, and again every 30 s, because a home can also be
 * chosen with `pan project home`.
 */
import { useQuery } from '@tanstack/react-query';
import { parseTrackerIssueUrl, resolveTrackerIssueId } from '@overdeck/contracts';

import type { RegisteredProjectLite } from '../components/CommandDeck/projectsData';
import type { RegisteredProject } from './registeredProjects';
import { readFailed } from './readAgain';
import { dashboardMutationJsonHeaders } from './wsTransport';

export interface IssueHomes {
  /** Upper-case prefix → the projects that share it. */
  shared: Record<string, Array<{ key: string; name: string }>>;
  /** Upper-case ticket → the key of its home. A ticket of a shared prefix without an entry has none. */
  homes: Record<string, string>;
}

export type TicketHome =
  | { status: 'home'; home: string }
  | { status: 'missing'; sharers: Array<{ key: string; name: string }>; message: string; suggestion: { key: string; reason: string } | null }
  | { status: 'unclaimed' };

export type SaveHomeResult = { saved: true; home: string } | { saved: false; error: string };

export const ISSUE_HOMES_QUERY_KEY = ['issue-homes'] as const;
const HOMES_INTERVAL_MS = 30_000;

/** `ACME` of `acme-12`, and `US` of the Rally ID `US123`; undefined for text that is no ticket. */
const prefixOf = (issueId: string) => /^(.+?)-?\d+$/.exec(issueId.trim())?.[1]?.toUpperCase();

type PrefixedProject = Pick<RegisteredProjectLite, 'key' | 'issuePrefixes' | 'linearTeam'>;

/** The projects that list the prefix, else those whose main prefix it is (all that an older server sends). */
function claimantsOf(prefix: string, projects: readonly PrefixedProject[]): PrefixedProject[] {
  const listing = projects.filter((project) => project.issuePrefixes?.some((own) => own.toUpperCase() === prefix));
  return listing.length > 0 ? listing : projects.filter((project) => project.linearTeam?.toUpperCase() === prefix);
}

/** The key of the ticket's project. Undefined when it has none, or while the homes of its shared prefix are not read. */
export function homeOfIssue(issueId: string, projects: readonly PrefixedProject[], homes: IssueHomes | undefined): string | undefined {
  const prefix = prefixOf(issueId);
  if (!prefix) return undefined;
  if (homes?.shared[prefix]) return homes.homes[issueId.trim().toUpperCase()];
  const claimants = claimantsOf(prefix, projects);
  return claimants.length < 2 || homes ? claimants[0]?.key : undefined;
}

/** PAN-8088: the ID of the own issue whose tracker page `href` is, else null. `projects` is the registry, once it is read. */
export function issueOfTrackerUrl(href: string, projects: readonly RegisteredProject[] | undefined, homes: IssueHomes | undefined): string | null {
  const ref = parseTrackerIssueUrl(href);
  if (!ref || !Array.isArray(projects)) return null;
  return resolveTrackerIssueId(ref, projects, (issueId) => homeOfIssue(issueId, projects, homes));
}

/** `issueOfTrackerUrl` over the lists that the main layout holds. It sends no request: until they are read it is null. */
export function useIssueOfTrackerUrl(href: string): string | null {
  const { data: projects } = useQuery<RegisteredProject[]>({ queryKey: ['registered-projects'], enabled: false });
  const { data: homes } = useQuery<IssueHomes>({ queryKey: ISSUE_HOMES_QUERY_KEY, enabled: false });
  return issueOfTrackerUrl(href, projects, homes);
}

/** Whether a list of `projectKey` leaves the ticket out: its home is another project. One without a home stays listed. */
export function isHomedElsewhere(issueId: string, projectKey: string, homes: IssueHomes | undefined): boolean {
  const prefix = prefixOf(issueId);
  if (!prefix || !homes?.shared[prefix]) return false;
  const home = homes.homes[issueId.trim().toUpperCase()];
  return home !== undefined && home !== projectKey;
}

function listsOnePrefixTwice(projects: readonly PrefixedProject[]): boolean {
  const prefixes = projects.flatMap((project) => [...new Set((project.issuePrefixes ?? [project.linearTeam ?? '']).map((prefix) => prefix.toUpperCase()))].filter(Boolean));
  return new Set(prefixes).size < prefixes.length;
}

async function readHomes<T>(path: string): Promise<T> {
  const response = await fetch(path);
  if (!response.ok) throw new Error(`Could not read the home projects (HTTP ${response.status})`);
  return response.json() as Promise<T>;
}

/** The homes of every shared prefix; undefined while they are not read, and when no prefix is shared. */
export function useIssueHomes(projects: readonly PrefixedProject[] | undefined): IssueHomes | undefined {
  return useIssueHomesRead(projects).homes;
}

/**
 * The same homes; `settled` says that they are read or failed, or that no prefix is shared. `failed` says that a read
 * failed and there are still no homes, `asking` that a first attempt is on its way (PAN-8168).
 */
export function useIssueHomesRead(projects: readonly PrefixedProject[] | undefined): { homes: IssueHomes | undefined; settled: boolean; failed: boolean; asking: boolean } {
  const shared = Array.isArray(projects) && listsOnePrefixTwice(projects);
  const { data, isPending, isFetching, failureCount, errorUpdateCount } = useQuery({
    queryKey: ISSUE_HOMES_QUERY_KEY,
    queryFn: () => readHomes<IssueHomes>('/api/issue-homes'),
    enabled: shared,
    refetchInterval: HOMES_INTERVAL_MS,
  });
  return {
    homes: data,
    settled: !shared || !isPending,
    failed: shared && readFailed({ data, failureCount, errorUpdateCount }),
    asking: shared && isFetching && failureCount === 0,
  };
}

/** The status and suggestion of these tickets, for a dialog that chooses their homes. */
export function useTicketHomes(issues: readonly string[]) {
  return useQuery({
    queryKey: [...ISSUE_HOMES_QUERY_KEY, 'tickets', ...issues],
    queryFn: async () => (await readHomes<{ tickets: Record<string, TicketHome> }>(`/api/issue-homes?issues=${encodeURIComponent(issues.join(','))}`)).tickets,
    staleTime: 0,
  });
}

/** Saves the homes and returns one result per ticket. Throws only when the server judged no ticket. */
export async function saveIssueHomes(homes: Record<string, string>): Promise<Record<string, SaveHomeResult>> {
  const response = await fetch('/api/issue-homes', {
    method: 'POST', credentials: 'include', headers: await dashboardMutationJsonHeaders(), body: JSON.stringify({ homes }),
  });
  const body = await response.json().catch(() => null) as { results?: Record<string, SaveHomeResult>; error?: string } | null;
  if (!body?.results) throw new Error(body?.error ?? `The homes could not be saved (HTTP ${response.status})`);
  return body.results;
}
