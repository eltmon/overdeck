/**
 * PAN-7420: the checks card of an issue page that stays open. After a start,
 * and on every pushed change, it asks again. The local GitHub state tells
 * whether anything it shows has changed; only then GitHub is read.
 */
import { fetchIssueCheckRuns, type IssueCheckRunsResponse } from '../overdeck/pull-requests.js';
import type { LocalPullRequest } from '../github-state/local-state.js';
import { keptPullRequestAnswers, locateIssuePr, pullRequestMark } from './pr-facts-preview.js';

/** `rows`: the checks as the local state had them at the read. Null: it had not read them. */
interface KeptCheckRuns { rows: string | null; response: IssueCheckRunsResponse }

const lower = (text: string | null | undefined): string => (text ?? '').toLowerCase();
const rowsKey = (pr: LocalPullRequest): string | null => (pr.checksRead
  ? JSON.stringify([...pr.checkRows, ...pr.advisoryRows ?? []].map((row) => [row.name ?? row.context ?? '', lower(row.status ?? row.state), lower(row.conclusion)].join(' ')).sort())
  : null);

function stillTrue(saved: KeptCheckRuns, pr: LocalPullRequest): boolean {
  const rows = rowsKey(pr);
  // Right after a start nobody has read the checks yet. Those that have all ended stay as they are until somebody does.
  return rows === null ? saved.response.checkRuns.every((run) => run.status === 'completed') : rows === saved.rows;
}

export async function readPageCheckRuns(issueId: string, read = fetchIssueCheckRuns): Promise<IssueCheckRunsResponse> {
  const located = locateIssuePr(issueId);
  const kept = keptPullRequestAnswers();
  if (located?.kind !== 'found' || !kept) return read(issueId);
  const { pr, repository } = located;
  const key = `checks:${repository}#${pr.key.number}`.toLowerCase();
  const mark = pullRequestMark(pr);
  const saved = kept.get(key, mark)?.value as KeptCheckRuns | undefined;
  if (saved && stillTrue(saved, pr)) {
    const { response } = saved;
    const mergeable = pr.mergeable === null ? 'UNKNOWN' : pr.mergeable ? 'MERGEABLE' : 'CONFLICTING';
    return { ...response, issueId: issueId.toUpperCase(), pr: response.pr && (pr.state === 'open' ? { ...response.pr, mergeable } : response.pr) };
  }
  const rows = rowsKey(pr);
  const response = await read(issueId);
  // Only an answer about this pull request at this head.
  if (!response.error && response.pr?.number === pr.key.number && response.pr.headRefOid === pr.headSha) kept.set(key, mark, { rows, response } satisfies KeptCheckRuns);
  return response;
}
