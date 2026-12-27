/**
 * PAN-7656: how many issues GitHub has, for all repositories in one question.
 *
 * An issue that was deleted or moved to another repository is in no list of
 * changes. But then GitHub counts one less than Overdeck has. The open ones are
 * counted, and the closed ones that changed since the start of a day which lies
 * wholly inside the window: events cut the window to the second, so its first day
 * is not all there. `newest` is the last change, which a read must have met before
 * the numbers say anything.
 */
import { githubGraphqlPartial } from '../../../lib/github-quota/graphql-partial.js';
import type { KnownIssues, IssueRow } from './github-issue-changes.js';

const DAY_MS = 24 * 60 * 60_000;
export const REPOSITORIES_PER_QUESTION = 50;

export interface IssueCounts { open: number; closed: number; newest: string | null }

type Answer = Record<string, {
  open: { totalCount: number } | null; closed: { totalCount: number } | null; newest: { nodes: Array<{ updatedAt: string } | null> | null } | null;
} | null>;

export const countedSince = (windowDays: number, now: number): string => new Date((Math.floor(now / DAY_MS) - Math.max(0, windowDays - 1)) * DAY_MS).toISOString();

/** Without those that GitHub did not answer for. Rejects when it gave no answer at all. */
export async function askIssueCounts(repositories: readonly string[], closedSince: string, ask: typeof githubGraphqlPartial = githubGraphqlPartial): Promise<Map<string, IssueCounts>> {
  const counts = new Map<string, IssueCounts>();
  for (let from = 0; from < repositories.length; from += REPOSITORIES_PER_QUESTION) {
    const asked = repositories.slice(from, from + REPOSITORIES_PER_QUESTION);
    const parts = asked.map((repository, index) => {
      const [owner, name] = repository.split('/');
      return `r${index}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { ...Counts }`;
    });
    const { data } = await ask<Answer>(`query IssueCounts($since: DateTime!) { ${parts.join(' ')} rateLimit { cost } }
fragment Counts on Repository {
  open: issues(states: OPEN) { totalCount }
  closed: issues(states: CLOSED, filterBy: { since: $since }) { totalCount }
  newest: issues(first: 1, orderBy: { field: UPDATED_AT, direction: DESC }) { nodes { updatedAt } }
}`, { since: closedSince }, { caller: 'issue-poller' });
    asked.forEach((repository, index) => {
      const answer = data[`r${index}`];
      if (answer?.open && answer.closed && answer.newest?.nodes) counts.set(repository, { open: answer.open.totalCount, closed: answer.closed.totalCount, newest: answer.newest.nodes[0]?.updatedAt ?? null });
    });
  }
  return counts;
}

export function countsFit({ open, closed }: KnownIssues<IssueRow>, counts: IssueCounts, closedSince: string): boolean {
  return open.length === counts.open && closed.filter((row) => row.updatedAt !== undefined && Date.parse(row.updatedAt) >= Date.parse(closedSince)).length === counts.closed;
}
