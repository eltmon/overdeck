import type { Issue } from '../types';

/** Whether the issue's ID or title contains `needle`, which the caller trims and lower-cases. Empty matches all. */
export function issueMatches(issue: Pick<Issue, 'identifier'> & { title?: string }, needle: string): boolean {
  return issue.identifier.toLowerCase().includes(needle) || (issue.title ?? '').toLowerCase().includes(needle);
}
