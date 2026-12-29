/**
 * PAN-6698 WI-14: the reader's conditional REST reads, without the store. Each
 * returns its ETags instead of keeping them: the caller commits them once the
 * answer is applied, so a failure in between is read again in full.
 */
import { commitEtags, forgetEtags, type GitHubRestRequest, type GitHubRestResult } from '../github-quota/github-rest.js';
import { checkRunFromRest, type CheckRunRecord, type RestCheckRun, type RestPullRequest, type StatusRecord } from './types.js';

export type ReaderRequest = <T>(request: Omit<GitHubRestRequest, 'caller'>) => Promise<GitHubRestResult<T>>;

export const MAX_LIST_PAGES = 10;
export const TOO_MANY_OPEN = `more than ${MAX_LIST_PAGES * 100} open pull requests; not tracked`;

export interface ListPage {
  numbers: number[];
  nextPath: string | null;
}

type Etags = Array<{ etagKey: string; etag: string }>;

export const checksEtagKeys = (repository: string, sha: string): [runs: string, status: string] => [`runs:${repository}@${sha}`, `status:${repository}@${sha}`];

/**
 * One pass over the open PRs, newest first. Every page is asked for every
 * time, because a later page can change while page 1 does not. `rows` holds
 * the pages that changed; `known` is the last pass, which a 304 stands for.
 */
export async function listOpenPullRequests(repository: string, known: readonly ListPage[], request: ReaderRequest): Promise<{ pages: ListPage[]; rows: RestPullRequest[]; etags: Etags }> {
  const pages: ListPage[] = [];
  const rows: RestPullRequest[] = [];
  const etags: Etags = [];
  let path: string | null = `repos/${repository}/pulls?state=open&per_page=100&sort=updated&direction=desc`;
  while (path !== null) {
    if (pages.length >= MAX_LIST_PAGES) throw new Error('the list of open pull requests grew while it was read');
    const etagKey = `list:${repository}:${pages.length + 1}`;
    const answer: GitHubRestResult<RestPullRequest[]> = await request({ repo: repository, path, etagKey, deferEtag: true });
    if (answer.status === 404) throw new Error('the repository was not found');
    if (answer.status === 304) {
      const previous = known[pages.length];
      if (!previous) {
        forgetEtags([etagKey]);
        throw new Error('an unchanged page was not remembered');
      }
      pages.push(previous);
    } else {
      pages.push({ numbers: answer.body.map((row) => row.number), nextPath: answer.nextPath });
      rows.push(...answer.body);
      if (answer.etag) etags.push({ etagKey, etag: answer.etag });
    }
    path = pages[pages.length - 1]!.nextPath;
  }
  return { pages, rows, etags };
}

/** A commit's checks. An absent list was not modified since its last read, or not asked for. */
export async function readCommitChecks(
  repository: string,
  sha: string,
  request: ReaderRequest,
  options: { statuses: boolean },
): Promise<{ runs?: CheckRunRecord[]; statuses?: StatusRecord[]; commit: () => void }> {
  const startedAt = Date.now();
  const etags: Etags = [];
  const [runsKey, statusKey] = checksEtagKeys(repository, sha);
  let runs: RestCheckRun[] | undefined;
  const first = await request<{ check_runs?: RestCheckRun[] }>({
    repo: repository, path: `repos/${repository}/commits/${sha}/check-runs?per_page=100`, etagKey: runsKey, deferEtag: true,
  });
  if (first.status === 404) throw new Error(`commit ${sha.slice(0, 8)} was not found`);
  if (first.status === 200) {
    runs = [...first.body.check_runs ?? []];
    for (let path = first.nextPath; path !== null;) {
      const page: GitHubRestResult<{ check_runs?: RestCheckRun[] }> = await request({ repo: repository, path });
      if (page.status !== 200) throw new Error(`a page of check runs answered ${page.status}`);
      runs.push(...page.body.check_runs ?? []);
      path = page.nextPath;
    }
    // The ETag of page 1 says nothing about the pages after it.
    if (first.etag && first.nextPath === null) etags.push({ etagKey: runsKey, etag: first.etag });
  }

  let statuses: StatusRecord[] | undefined;
  if (options.statuses) {
    const status = await request<{ statuses?: Array<{ context?: string; state?: string; target_url?: string | null; updated_at?: string }> }>({
      repo: repository, path: `repos/${repository}/commits/${sha}/status?per_page=100`, etagKey: statusKey, deferEtag: true,
    });
    if (status.status === 200) {
      statuses = (status.body.statuses ?? []).flatMap(({ context, state, target_url, updated_at }) => (
        context && state ? [{ context, state, targetUrl: target_url ?? null, at: Date.parse(updated_at ?? '') || startedAt }] : []
      ));
      if (status.etag) etags.push({ etagKey: statusKey, etag: status.etag });
    }
  }
  return {
    ...(runs ? { runs: runs.flatMap((run) => checkRunFromRest(run) ?? []) } : {}),
    ...(statuses ? { statuses } : {}),
    commit: () => commitEtags(etags),
  };
}
