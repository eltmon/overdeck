/**
 * Where the plan of a ticket lives (PAN-8090 D-1).
 *
 * "Does the plan stay out of git?" and "does only the operator push?" are two questions. Both are yes for
 * `push_policy: operator`; for a split project (`issues_repo` names another repository than `github_repo`) only the
 * first is, because a committed plan would carry a private ticket into the code repository. A caller that wants to know
 * who pushes asks `issuePushPolicy`.
 */
import { splitProjectOf } from './issues-repo.js';
import { issuePushPolicy } from './push-policy.js';

/** Whether plan, PRD and continue file of the ticket are kept on this computer and never committed. */
export function planStaysOutOfGit(issueId: string): boolean {
  return issuePushPolicy(issueId) === 'operator' || splitProjectOf(issueId) !== null;
}

/** Whether the items of the ticket's plan must be called `wi-<number>`: their ids are in every commit (D-7). */
export function planNeedsNumberedItems(issueId: string): boolean {
  return splitProjectOf(issueId) !== null;
}

/**
 * Why a way of working that needs the plan in git (remote start, swarm, inline plan, migration) is refused for the
 * ticket, or null. It names the setting and no repository, because a refusal can be shown outside.
 */
export function splitWorkflowRefusal(issueId: string): string | null {
  const split = splitProjectOf(issueId);
  return split && `Project ${split.key} sets issues_repo, so the plan of ${issueId.toUpperCase()} stays on this computer, and remote agents, swarm, inline plans and workspace migration need it in the code repository.`;
}
