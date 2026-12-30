/**
 * No agent starts and no pull request opens for a ticket of a split project yet (PAN-8020, part 1).
 *
 * Planning commits the ticket's text, and a pull request takes its title, so both would carry a private ticket into
 * the code repository. This is a refusal, not a setting: nobody can turn it off, and the part that keeps the text out
 * of the code repository deletes this module.
 *
 * Every door asks before its first write. The text names neither a repository nor the ticket, because a refusal can
 * end up in a comment on a pull request.
 */
import { requireIssueHome } from '../issue-home.js';
import { parseIssueId } from '../issue-id.js';
import type { ResolvedProject } from '../projects.js';
import { IssueHomeMissingError } from '../workspace-manager/issue-members.js';
import { splitProjectOf } from './issues-repo.js';

export const SEPARATE_TICKETS_HOLD = 'The tickets of this project are kept apart from its code repository. Overdeck shows, labels and closes them, '
  + 'but does not start agents or open pull requests for them yet, because plans, commits and pull requests would carry the ticket\'s text into the code repository.';

/** Why nothing starts for this issue, or null. An id that is no issue (a conversation, the Flywheel) is never held. */
export function separateTicketsHold(issueId: string): string | null {
  return parseIssueId(issueId ?? '') && splitProjectOf(issueId) ? SEPARATE_TICKETS_HOLD : null;
}

export function assertTicketNotHeld(issueId: string): void {
  // A route answers this error as 409, as for a ticket without a home.
  if (separateTicketsHold(issueId)) throw new IssueHomeMissingError(issueId, SEPARATE_TICKETS_HOLD);
}

/** `requireIssueHome` for a door that starts something. */
export function requireStartableIssue(issueId: string): ResolvedProject | null {
  const home = requireIssueHome(issueId);
  assertTicketNotHeld(issueId);
  return home;
}
