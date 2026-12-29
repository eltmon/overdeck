/**
 * Comments of a tracker that the approval gate took (PAN-7937). A comment that waits, was declined or found no
 * room must not reach a model by another way, so a prompt shows `HELD_COMMENT_LINE` in its place.
 *
 * The gate's own record decides (`foreign-message-records.ts`), never the words of the comment. After an approval
 * a prompt shows the words that the owner approved, because the comment can hold more than they read, and its writer
 * can change it later. A comment that the gate does not know stays as it is.
 *
 * Every reader of issue comments whose text reaches a model calls `commentsForPrompt` or `holdBack`. When the record
 * cannot be read they throw, so no comment gets into the prompt.
 */
import { type ForeignCommentRef, foreignCommentStates } from '../overdeck/foreign-message-records.js';
import { partitionTrustedComments } from './untrusted-text.js';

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

/** A comment as a prompt shows it. A held one is the line alone, without its writer. */
export type ShownComment<T> = (T & { readonly held: false }) | { readonly held: true; readonly body: string; readonly createdAt: string };

/** Puts the line in the place of what was not approved, and the approved words in the place of the original. */
export function holdBack<T extends { id: string | number; body: string; createdAt: string }>(tracker: string, issueId: string, comments: readonly T[]): ShownComment<T>[] {
  if (comments.length === 0) return [];
  const keyOf = ({ id }: T): string => trackerCommentRef(tracker, issueId, id).key;
  const states = foreignCommentStates(comments.map(keyOf));
  return comments.flatMap((comment): ShownComment<T>[] => {
    const state = states.get(keyOf(comment));
    switch (state?.kind) {
      case undefined:
        return [{ ...comment, held: false }];
      case 'approved':
        return [{ ...comment, held: false, body: state.text }];
      case 'held':
        return [{ held: true, body: HELD_COMMENT_LINE, createdAt: comment.createdAt }];
      case 'forgotten':
        // The approved words are gone, and it does not wait.
        return [];
    }
  });
}

/** The comments of an issue that a prompt may show: of trusted authors (PAN-5696), and approved where the gate took them. */
export function commentsForPrompt<T extends { id: string | number; body: string; createdAt: string; authorAssociation?: string | null }>(
  tracker: string,
  issueId: string,
  comments: readonly T[],
): { shown: ShownComment<T>[]; droppedCount: number } {
  const { trusted, droppedCount } = partitionTrustedComments(comments);
  return { shown: holdBack(tracker, issueId, trusted), droppedCount };
}

/** The number of a GitHub issue comment from its URL. `gh` and GraphQL give a node id, and the webhook gives the number. */
export function gitHubCommentId(url: string): string {
  const id = /#issuecomment-(\d+)$/.exec(url)?.[1];
  if (id === undefined) throw new Error('GitHub gave a comment without its number');
  return id;
}
