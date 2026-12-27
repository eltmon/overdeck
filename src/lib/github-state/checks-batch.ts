/**
 * PAN-7532: the checks of several commits in one GraphQL question, for the first read of each.
 *
 * A REST read takes two requests per commit. It stays for every later read, because its ETag makes one that brings
 * nothing new free. At most 10 commits go into a question: GitHub answered 504 when a listing asked for the checks of
 * many pull requests (PAN-5042).
 */
import type { PulseGraphql } from './pulse.js';
import type { RepoState } from './reader-state.js';
import type { GitHubStateStore } from './store.js';
import type { CheckRunRecord, StatusRecord } from './types.js';

const COMMITS_PER_QUESTION = 10;
const ROWS = 100;

export interface CommitOf { repository: string; sha: string }
export interface CommitChecksRead { runs: CheckRunRecord[]; statuses: StatusRecord[] }

interface DueCommit extends CommitOf { state: RepoState; key: string; number: number; asked: boolean }
const nameOf = ({ repository, sha }: CommitOf): string => `${repository}@${sha}`;

/** The commits of the next question, those that somebody asked for first. `alone`: they were in one that failed. */
export function firstChecksDue(states: readonly RepoState[], now: number, store: GitHubStateStore, alone: ReadonlySet<string>): DueCommit[] {
  return states.flatMap((state) => [...state.tasks].flatMap(([key, task]) => {
    const { repository } = state;
    const number = key.startsWith('checks #') ? Number(key.slice(8)) : NaN;
    const sha = task.at <= now ? store.getPrByNumber(repository, number)?.headSha : null;
    if (!sha || alone.has(nameOf({ repository, sha })) || store.checksFreshness(repository, sha)?.complete) return [];
    return [{ state, key, number, sha, repository, asked: task.asked === true }];
  })).sort((a, b) => Number(b.asked) - Number(a.asked)).slice(0, COMMITS_PER_QUESTION);
}

/** The limit for looks refused the question, so nobody asked GitHub: it comes again as one, not as one for each commit (PAN-7668). */
export function againTogether(due: readonly DueCommit[], at: number, alone: Set<string>): void {
  for (const commit of due) {
    alone.delete(nameOf(commit));
    const task = commit.state.tasks.get(commit.key);
    if (task) task.at = at;
  }
}

const FRAGMENT = `
fragment K on Commit{oid statusCheckRollup{contexts(first:${ROWS}){totalCount nodes{__typename
...on CheckRun{databaseId name status conclusion startedAt completedAt checkSuite{databaseId}}
...on StatusContext{context state targetUrl createdAt}}}}}`;

export function checksQuery(commits: readonly CommitOf[]): string {
  const aliases = commits.map(({ repository, sha }, index) => {
    const [owner, name] = repository.split('/');
    return `c${index}:repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}){object(oid:${JSON.stringify(sha)}){...K}}`;
  });
  return `query Checks{rateLimit{cost remaining resetAt limit}\n${aliases.join('\n')}}${FRAGMENT}`;
}

type RawRow = {
  __typename?: string;
  databaseId?: number | null; name?: string; status?: string; conclusion?: string | null; startedAt?: string | null; completedAt?: string | null;
  checkSuite?: { databaseId?: number | null } | null;
  context?: string; state?: string; targetUrl?: string | null; createdAt?: string;
} | null;
interface RawCommit { oid?: string; statusCheckRollup?: { contexts?: { totalCount?: number; nodes?: RawRow[] | null } | null } | null }

const runOf = (row: NonNullable<RawRow>): CheckRunRecord | null => (row.databaseId && row.name && row.status ? {
  id: row.databaseId, suiteId: row.checkSuite?.databaseId ?? null, name: row.name, status: row.status.toLowerCase(),
  conclusion: row.conclusion?.toLowerCase() ?? null, startedAt: row.startedAt ?? null, completedAt: row.completedAt ?? null,
} : null);

const statusOf = (row: NonNullable<RawRow>, askedAt: number): StatusRecord | null => (row.context && row.state ? {
  context: row.context, state: row.state.toLowerCase(), targetUrl: row.targetUrl ?? null, at: Date.parse(row.createdAt ?? '') || askedAt,
} : null);

/** Null unless GitHub named every row: a list with a gap could look green. */
function readOf(commit: RawCommit | null | undefined, sha: string, askedAt: number): CommitChecksRead | null {
  if (commit?.oid !== sha || commit.statusCheckRollup === undefined) return null;
  if (commit.statusCheckRollup === null) return { runs: [], statuses: [] };
  const { totalCount, nodes } = commit.statusCheckRollup.contexts ?? {};
  if (!nodes || nodes.length !== totalCount) return null;
  const read: CommitChecksRead = { runs: [], statuses: [] };
  for (const row of nodes) {
    const run = row?.__typename === 'CheckRun' ? runOf(row) : null;
    const status = row?.__typename === 'StatusContext' ? statusOf(row, askedAt) : null;
    if (run) read.runs.push(run);
    else if (status) read.statuses.push(status);
    else return null;
  }
  return read;
}

/** For each commit its checks, or null when GitHub did not say all of them. Rejects when it said nothing at all. */
export async function askFirstChecks(commits: readonly CommitOf[], graphql: PulseGraphql, signal?: AbortSignal): Promise<Array<CommitChecksRead | null>> {
  const askedAt = Date.now();
  const { data, errors } = await graphql(checksQuery(commits), signal);
  if (data === null || typeof data !== 'object') throw new Error('the question for checks got no data');
  const failed = new Set((Array.isArray(errors) ? errors as Array<{ path?: unknown }> : []).map(({ path }) => (Array.isArray(path) ? path[0] : undefined)));
  // An error that names no commit can be about each of them.
  if (failed.has(undefined)) return commits.map(() => null);
  return commits.map(({ sha }, index) => {
    const alias = `c${index}`;
    return failed.has(alias) ? null : readOf((data as Record<string, { object?: RawCommit | null } | null>)[alias]?.object, sha, askedAt);
  });
}
