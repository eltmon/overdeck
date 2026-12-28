/** The issues of a GitHub repository over REST, one piece of 100 after the other, as rows of the dashboard. For the issue poller. */
import type { createMeteredOctokit } from '../../../lib/github-quota/octokit-meter.js';
import { recordOctokitFailure, recordOctokitPage } from '../../../lib/github-quota/rest-meter.js';
import type { IssuePiece, IssueQuestion } from './github-issue-changes.js';
import { gitHubIssueRow, type GitHubRestIssue } from './github-issue-row.js';

export const PIECE_SIZE = 100;

export interface IssuePieceAsker {
  owner: string;
  repo: string;
  issuePrefix: string;
  onRateLimit: (limit: { remaining: number; total: number; resetAt: string }) => void;
}

/** One piece of a list, or null when nothing changed since its ETag (a 304 costs no rate limit). */
export async function fetchGitHubIssuePiece(
  octokit: ReturnType<typeof createMeteredOctokit>,
  { owner, repo, issuePrefix, onRateLimit }: IssuePieceAsker,
  { list, since, page, etag }: IssueQuestion,
): Promise<IssuePiece<ReturnType<typeof gitHubIssueRow>> | null> {
  try {
    let newEtag: string | undefined;
    let isLast = false;
    const question = {
      owner, repo, state: list === 'newest' ? 'open' as const : list, ...(since === undefined ? {} : { since }), ...(page > 1 ? { page } : {}),
      // The oldest change first: what changes meanwhile moves to the end, and the next piece starts at a moment, not at a number.
      per_page: PIECE_SIZE, sort: 'updated' as const, direction: list === 'newest' ? 'desc' as const : 'asc' as const,
      ...(etag ? { headers: { 'If-None-Match': etag } } : {}),
    };
    const listed = await octokit.paginate(octokit.issues.listForRepo, question, (response, done) => {
      done?.();
      void recordOctokitPage('issue-poller', response.headers, 'core');
      const header = (name: string): number => Number.parseInt(String(response.headers[name]), 10);
      const [remaining, total] = [header('x-ratelimit-remaining'), header('x-ratelimit-limit')];
      if (!Number.isNaN(remaining) && !Number.isNaN(total)) {
        onRateLimit({ remaining, total, resetAt: new Date(header('x-ratelimit-reset') * 1000).toISOString() });
      }
      newEtag = response.headers.etag;
      isLast = !/rel="next"/.test(String(response.headers.link ?? ''));
      return response.data;
    });

    // Pull requests are in the listing too. They count for the position, and make no row.
    const issues = listed.filter((issue) => !issue.pull_request);
    const rowsOf = (closed: boolean) => issues.filter((issue) => (issue.state === 'closed') === closed)
      .map((issue) => gitHubIssueRow(issue as unknown as GitHubRestIssue, owner, repo, issuePrefix))
      .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
    return {
      open: rowsOf(false), closed: rowsOf(true), numbers: issues.map(({ number }) => number),
      updated: listed.map((issue) => issue.updated_at), isFull: listed.length >= PIECE_SIZE, isLast, etag: newEtag,
    };
  } catch (error) {
    if ((error as { status?: unknown } | null)?.status === 304) return null;
    await recordOctokitFailure('issue-poller', error, 'core');
    throw error;
  }
}
