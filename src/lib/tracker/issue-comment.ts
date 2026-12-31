/**
 * One door for a comment that Overdeck writes on an issue of any tracker (PAN-8361).
 *
 * It keeps the write rules: nothing for a ticket that another dashboard is responsible for (PAN-7850), nothing for a
 * ticket gathered from existing PRs (PAN-6979), and for GitHub also what `githubIssueWrite` says. `status_owner:
 * tracker` alone is no refusal here: it is about the status of a Jira, Linear or Rally ticket, not about comments.
 * A comment can be public, so secrets are replaced before the text leaves this machine.
 */
import { Effect } from 'effect';
import { withGitHubEvent } from '../github-quota/event.js';
import { issueResponsibility } from '../projects/responsible.js';
import { redactSensitiveText } from '../secret-redaction.js';
import { resolveTrackerType } from '../tracker-utils.js';
import { githubIssueWrite } from './github-issue-write.js';
import { trackerForIssue } from './issue-tracker.js';
import { askAgainAt, causesOf, trackerGaveNoAnswer } from './missing-answer.js';
import { trackerOwnsTicketStatus } from './ticket-status-owner.js';

const COMMENT_LIMIT = '15 seconds';

/** `refused`: a rule forbids it, so another try gives the same answer. */
export type IssueCommentResult = { ok: true } | { ok: false; error: string; uncertain: boolean; refused?: true };

/** Why Overdeck writes no comment on this issue, or null. Reads no network. */
export function issueCommentRefusal(issueId: string): string | null {
  const id = issueId.toUpperCase();
  const here = issueResponsibility(issueId);
  if (!here.ours) return here.reason;
  if (trackerOwnsTicketStatus(issueId)) return `${id} was gathered from existing PRs, so Overdeck writes nothing to its tracker`;
  return resolveTrackerType(issueId) === 'gitlab' ? `Overdeck cannot comment on GitLab issues such as ${id} yet` : null;
}

/** Jira and Rally keep an HTTP status or a lost connection only in the text of their error. */
const NO_CLEAR_ANSWER = /network error|timed out|unreadable response body|invalid JSON response|failed: 5\d\d\b/i;

/** The request may have reached the tracker, so the comment may be there although this failed. */
function mayHaveArrived(error: unknown): boolean {
  // Our own doors held the request back, or the tracker refused it for its rate: it was not taken.
  if (askAgainAt(error) !== null) return false;
  if (trackerGaveNoAnswer(error)) return true;
  return [...causesOf(error)].some((link) => {
    const { status, response, message } = link as { status?: unknown; response?: { status?: unknown }; message?: unknown };
    return Number(status) >= 500 || Number(response?.status) >= 500 || link instanceof SyntaxError || (typeof message === 'string' && NO_CLEAR_ANSWER.test(message));
  });
}

function reasonOf(error: unknown): string {
  const { _tag, message } = (error ?? {}) as { _tag?: unknown; message?: unknown };
  if (_tag === 'TimeoutError') return `the tracker did not answer within ${COMMENT_LIMIT}`;
  // An IssueNotFoundError has no text of its own.
  if (_tag === 'IssueNotFoundError') return 'the tracker does not know this issue';
  return typeof message === 'string' && message !== '' ? message : String(error);
}

/** Never rejects. `uncertain`: the comment may be there all the same. */
export async function commentOnIssue(issueId: string, markdown: string): Promise<IssueCommentResult> {
  const id = issueId.toUpperCase();
  const refused = (error: string): IssueCommentResult => ({ ok: false, error, uncertain: false, refused: true });
  try {
    const refusal = issueCommentRefusal(issueId);
    if (refusal) return refused(refusal);
    return await withGitHubEvent('issue-write', id, async () => {
      if (resolveTrackerType(issueId) === 'github') {
        const write = await githubIssueWrite(issueId);
        // `unknown`: it could not be checked now, and the next try checks again.
        if (!write.may) return write.kind === 'unknown' ? { ok: false, error: write.reason, uncertain: false } : refused(write.reason);
      }
      const tracker = trackerForIssue(issueId);
      if (!tracker) return { ok: false, error: `no tracker is configured for ${id}`, uncertain: false };
      await Effect.runPromise(tracker.addComment(issueId, redactSensitiveText(markdown)).pipe(Effect.timeout(COMMENT_LIMIT)));
      return { ok: true };
    });
  } catch (error) {
    const uncertain = mayHaveArrived(error);
    const reason = redactSensitiveText(reasonOf(error));
    console.warn(`[issue-comment] ${id}: ${uncertain ? 'no clear answer' : 'failed'}: ${reason}`);
    return { ok: false, error: reason, uncertain };
  }
}
