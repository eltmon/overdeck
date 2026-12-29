/**
 * The comments of an issue as `sync-discussions` writes them into the workspace. The status review gives these files to
 * a model, so a comment that the owner did not approve is one line in them (PAN-7937).
 */
import { gitHubCommentId, holdBack } from '../../../lib/tracker/foreign-comments.js';

interface SyncedComment {
  readonly id: string;
  readonly author: string;
  readonly body: string;
  readonly createdAt: string;
}

/** Markdown, or an empty string when there is nothing to show. */
export function syncedComments(tracker: 'github' | 'linear', issueId: string, comments: readonly SyncedComment[]): string {
  return holdBack(tracker, issueId, comments)
    .map((comment) => `${comment.held ? '' : `## ${comment.author} (${comment.createdAt})\n\n`}${comment.body}\n\n---\n`)
    .join('\n');
}

/** The same, from what `gh issue view --json comments` prints. */
export function syncedGitHubComments(issueId: string, json: unknown): string {
  const { comments } = json as { comments: { author: { login: string } | null; body: string; createdAt: string; url: string }[] };
  return syncedComments('github', issueId, comments.map(({ author, body, createdAt, url }) => ({ id: gitHubCommentId(url), author: author?.login ?? 'unknown', body, createdAt })));
}
