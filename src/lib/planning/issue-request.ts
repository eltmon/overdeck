/**
 * The request behind a plan (PAN-7863): title, description and trusted comments
 * of an issue, read from the issue's own tracker. The plan critic lists the
 * expected behaviors from this text before it sees the draft.
 *
 * The text is tracker text: callers put it into a prompt only inside
 * `buildTrackerTextEnvelope`.
 */
import { Effect } from 'effect';

import { runGh } from '../github-quota/run-gh.js';
import { NotImplementedError } from '../tracker/interface.js';
import { partitionTrustedComments } from '../tracker/untrusted-text.js';

const REQUEST_READ_TIMEOUT_MS = 15_000;

export interface IssueRequest {
  /** The tracker, for example `github` or `linear`. */
  source: string;
  text: string;
}

interface RequestComment {
  body: string;
  author: string;
  authorAssociation?: string;
  createdAt: string;
}

function requestText(issue: { title: string; description: string; comments: readonly RequestComment[] }): string {
  const { trusted } = partitionTrustedComments(issue.comments);
  return [
    `Title: ${issue.title}`,
    ...(issue.description.trim() ? [`Description:\n\n${issue.description.trim()}`] : []),
    ...[...trusted]
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((comment) => `Comment by ${comment.author} (${comment.createdAt.slice(0, 10)}):\n\n${comment.body.trim()}`),
  ].join('\n\n');
}

/** What `gh issue view --json title,body,comments` prints. */
interface GhIssue {
  title: string;
  body: string | null;
  comments: Array<{ author: { login: string } | null; authorAssociation?: string; body: string; createdAt: string }>;
}

function gitHubRequestText(json: unknown): string {
  const issue = json as GhIssue;
  return requestText({
    title: issue.title,
    description: issue.body ?? '',
    comments: issue.comments.map((comment) => ({ ...comment, author: comment.author?.login ?? 'unknown' })),
  });
}

/** Throws when the issue does not resolve to a tracker, or cannot be read there. */
export async function readIssueRequest(issueId: string): Promise<IssueRequest> {
  const { issueTrackerClient, locateTrackerIssue } = await import('../cloister/auto-merge-eligibility.js');
  const located = locateTrackerIssue(issueId);
  if (!located) throw new Error(`${issueId} does not resolve to an issue of its project's tracker`);

  if (located.tracker === 'github') {
    const { stdout } = await runGh(
      ['issue', 'view', String(located.number), '--repo', `${located.owner}/${located.repo}`, '--json', 'title,body,comments'],
      { fallbackCaller: 'cli', timeout: REQUEST_READ_TIMEOUT_MS, pick: gitHubRequestText },
    );
    return { source: 'github', text: stdout };
  }

  const client = await issueTrackerClient(issueId, located.tracker, 'text');
  const [issue, comments] = await Promise.all([
    Effect.runPromise(client.getIssue(issueId)),
    Effect.runPromise(client.getComments(issueId)).catch((error: unknown) => {
      if (error instanceof NotImplementedError) return [];
      throw error;
    }),
  ]);
  return { source: located.tracker, text: requestText({ title: issue.title, description: issue.description ?? '', comments }) };
}
