/**
 * Comments of a tracker that the approval gate took (PAN-7937). A comment that waits, was declined or found no
 * room must not reach a model by another way, so a prompt shows `HELD_COMMENT_LINE` in its place.
 *
 * The gate's own record decides (`foreign-message-records.ts`), never the words of the comment.
 */
import type { ForeignCommentRef } from '../overdeck/foreign-message-records.js';

/** Stands in a prompt for a comment that was not approved. It names nobody. */
export const HELD_COMMENT_LINE = 'A comment of another person waits for the owner.';

/**
 * How the gate and the prompts name one comment. Two Jira sites number alike, so there the issue is part of
 * the key. Rally gives its ids as numbers.
 */
export function trackerCommentRef(tracker: string, issueId: string, commentId: string | number): ForeignCommentRef {
  const issue = issueId.toUpperCase();
  return { key: tracker === 'jira' ? `jira:${issue}:${commentId}` : `${tracker}:${commentId}`, issueId: issue };
}
