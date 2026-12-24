/**
 * Where one ticket of an epic stands (PAN-7137). Pure: the tracker, the live
 * agent and the ticket's own pull requests decide, first match wins. A found
 * pull request or a mention decides nothing, so the input has no field for one.
 */
import type { EpicCounts, EpicPullRequest, EpicTicketStateName, IssueAttention } from '@overdeck/contracts';

export interface EpicTicketStateInput {
  /** The tracker's display name, e.g. "Jira". */
  trackerName: string;
  /** Null when the tracker could not be read. */
  tracker: { done: boolean; cancelled: boolean; started: boolean; status: string | null } | null;
  pullRequests: readonly Pick<EpicPullRequest, 'state' | 'isDraft' | 'checks' | 'review' | 'mergeable'>[];
  agentLive: boolean;
  /** The derived state is `ready`: the merge gate approved the head. */
  overdeckReady: boolean;
  attention?: IssueAttention;
}

export function epicTicketState(input: EpicTicketStateInput): { state: EpicTicketStateName; text: string } {
  const { tracker, trackerName, attention } = input;
  // A closed PR, and one that could not be read (`unknown`), are neither.
  const open = input.pullRequests.filter((pr) => pr.state === 'open');
  const merged = input.pullRequests.some((pr) => pr.state === 'merged');

  if (!tracker) return { state: 'unknown', text: `Status unknown: ${trackerName} did not answer` };
  if (tracker.done && open.length === 0) return { state: 'finished', text: tracker.cancelled ? 'Closed' : 'Finished' };

  if (attention === 'needs-you') return { state: 'needs-you', text: 'Needs you' };
  if (open.some((pr) => pr.checks === 'failing')) return { state: 'needs-you', text: 'Checks failing' };
  if (open.some((pr) => pr.review === 'changes-requested')) return { state: 'needs-you', text: 'Changes requested' };
  if (open.some((pr) => !pr.isDraft && pr.mergeable === true && pr.checks === 'passing' && (pr.review === 'approved' || input.overdeckReady))) {
    return { state: 'needs-you', text: 'Ready to merge' };
  }
  if (attention === 'awaiting-push') return { state: 'needs-you', text: 'Waiting for your push' };
  if (attention === 'work-not-started') return { state: 'needs-you', text: 'Work not started' };

  if (input.agentLive) return { state: 'in-progress', text: 'Agent working' };
  if (open.length > 0) {
    return { state: 'in-progress', text: open.some((pr) => pr.checks === 'running') ? 'Checks running' : 'Pull request open' };
  }
  if (merged) return { state: 'merged-not-finished', text: `Merged, ${tracker.status ?? 'not finished'}` };
  if (tracker.started) return { state: 'in-progress', text: `${tracker.status ?? 'In progress'} in ${trackerName}` };
  return { state: 'not-started', text: 'Not started' };
}

export function epicCounts(states: readonly EpicTicketStateName[]): EpicCounts {
  const byState: EpicCounts['byState'] = {
    unknown: 0, finished: 0, 'needs-you': 0, 'in-progress': 0, 'merged-not-finished': 0, 'not-started': 0,
  };
  for (const state of states) byState[state] += 1;
  return { total: states.length, byState };
}
