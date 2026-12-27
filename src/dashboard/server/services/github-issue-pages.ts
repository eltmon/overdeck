/** The issues of a GitHub repository over REST, page by page, as rows of the dashboard. For the issue poller. */
import type { createMeteredOctokit } from '../../../lib/github-quota/octokit-meter.js';
import { recordOctokitFailure, recordOctokitPage } from '../../../lib/github-quota/rest-meter.js';
import { gitHubIssueRow, type GitHubRestIssue } from './github-issue-row.js';

type IssueRow = ReturnType<typeof gitHubIssueRow>;

export interface IssuePagesQuestion {
  owner: string;
  repo: string;
  issuePrefix: string;
  listing: { state: 'open' | 'closed' | 'all'; since?: string };
  etag: string | undefined;
  onRateLimit: (limit: { remaining: number; total: number; resetAt: string }) => void;
}

/** All pages of one listing, or null when nothing changed since `etag` (a 304 costs no rate limit). */
export async function fetchGitHubIssuePages(
  octokit: ReturnType<typeof createMeteredOctokit>,
  { owner, repo, issuePrefix, listing, etag, onRateLimit }: IssuePagesQuestion,
): Promise<{ open: IssueRow[]; closed: IssueRow[]; updated: string[]; etag: string | undefined } | null> {
  try {
    let newEtag: string | undefined;
    const question = {
      owner, repo, ...listing, per_page: 100, sort: 'updated' as const, direction: 'desc' as const,
      ...(etag ? { headers: { 'If-None-Match': etag } } : {}),
    };
    const listed = await octokit.paginate(octokit.issues.listForRepo, question, (response) => {
      void recordOctokitPage('issue-poller', response.headers, 'core');
      const header = (name: string): number => Number.parseInt(String(response.headers[name]), 10);
      const [remaining, total] = [header('x-ratelimit-remaining'), header('x-ratelimit-limit')];
      if (!Number.isNaN(remaining) && !Number.isNaN(total)) {
        onRateLimit({ remaining, total, resetAt: new Date(header('x-ratelimit-reset') * 1000).toISOString() });
      }
      // The ETag of the first page stands for the listing: it is sorted by the newest change.
      if (!newEtag && response.headers.etag) newEtag = response.headers.etag;
      return response.data;
    });

    // Pull requests are in the listing too.
    const issues = listed.filter((issue) => !issue.pull_request);
    const rowsOf = (closed: boolean) => issues.filter((issue) => (issue.state === 'closed') === closed)
      .map((issue) => gitHubIssueRow(issue as unknown as GitHubRestIssue, owner, repo, issuePrefix));
    return { open: rowsOf(false), closed: rowsOf(true), updated: listed.map((issue) => issue.updated_at), etag: newEtag };
  } catch (error) {
    if ((error as { status?: unknown } | null)?.status === 304) return null;
    await recordOctokitFailure('issue-poller', error, 'core');
    throw error;
  }
}
