/**
 * The phone's registered-project list (PAN-6709 D7): one fetch and one query
 * key shared by the conversation list, the timelapse project list and the
 * issue sheet's Timelapse row, so the three screens share one cache entry.
 */
import type { RegisteredProjectLite } from '../CommandDeck/projectsData';
import { fetchWithTimeout } from '../../lib/apiFetch';
import { homeOfIssue, type IssueHomes } from '../../lib/issueHomes';

/** A registered project; `linearTeam` is its issue prefix (`GET /api/registered-projects`). */
export type MobileProject = RegisteredProjectLite & { linearTeam?: string | null };

export const MOBILE_PROJECTS_QUERY_KEY = ['mobile-registered-projects'] as const;

export async function fetchMobileProjects(): Promise<MobileProject[]> {
  const res = await fetchWithTimeout('/api/registered-projects');
  if (!res.ok) throw new Error(`Failed to load registered projects: ${res.status}`);
  const body = (await res.json()) as unknown;
  if (!Array.isArray(body)) throw new Error('Failed to load registered projects: not an array');
  return body as MobileProject[];
}

/** The key of the project an issue belongs to, by the rule of the desktop (`homeOfIssue`); null when it has none. */
export function projectKeyForIssue(issueId: string, projects: readonly MobileProject[], homes?: IssueHomes): string | null {
  return homeOfIssue(issueId, projects, homes) ?? null;
}
