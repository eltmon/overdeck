/**
 * Where one ticket of an epic stands (PAN-7137), and one loose pull request
 * (PAN-7138). Pure: the operator's marks and waits, the tracker, the live agent
 * and the counting pull requests decide, first match wins. A found pull request
 * or a mention decides nothing, so the input has no field for one. The words for
 * a state are `ISSUE_WORDS`; the others name what Overdeck has no state for.
 */
import { ISSUE_WORDS } from '@overdeck/contracts';
import type { EpicCounts, EpicPullRequest, EpicSignal, EpicTicketStateName, IssueAttention } from '@overdeck/contracts';

interface State { state: EpicTicketStateName; text: string }

/** `waiting`: it has a wait that is not done. */
export type EpicStatePullRequest = Pick<EpicPullRequest, 'state' | 'isDraft' | 'checks' | 'review' | 'mergeable'> & { waiting?: boolean };

export interface EpicTicketStateInput {
  /** The tracker's display name, e.g. "Jira". */
  trackerName: string;
  /** Null when the tracker could not be read. */
  tracker: { done: boolean; cancelled: boolean; started: boolean; status: string | null } | null;
  pullRequests: readonly EpicStatePullRequest[];
  agentLive: boolean;
  /** The derived state is `ready`: the merge gate approved the head. */
  overdeckReady: boolean;
  attention?: IssueAttention;
  /** Its work start waits for a free network in Docker (PAN-8174). */
  waitsForDockerRoom?: boolean;
  /** The key of the ticket that replaces this one. */
  replacedBy?: string;
}

/** The pull request can merge now. A wait is a note and does not change it. */
export function isReadyToMerge(pr: EpicStatePullRequest, overdeckReady: boolean): boolean {
  return pr.state === 'open' && !pr.isDraft && pr.mergeable === true && pr.checks === 'passing' && (pr.review === 'approved' || overdeckReady);
}

/** What open pull requests ask of the operator. */
function pullRequestsNeed(open: readonly EpicStatePullRequest[], overdeckReady: boolean): State | null {
  if (open.some((pr) => pr.checks === 'failing')) return { state: 'needs-you', text: ISSUE_WORDS.inReviewTestFailed };
  if (open.some((pr) => pr.review === 'changes-requested')) return { state: 'needs-you', text: ISSUE_WORDS.changesRequested };
  if (open.some((pr) => isReadyToMerge(pr, overdeckReady))) return { state: 'needs-you', text: ISSUE_WORDS.ready };
  return null;
}

const OPEN_PROGRESS: State = { state: 'in-progress', text: ISSUE_WORDS.inReview };

export function epicTicketState(input: EpicTicketStateInput): State {
  const { tracker, trackerName, attention } = input;
  // A closed PR, and one that could not be read (`unknown`), are neither.
  const open = input.pullRequests.filter((pr) => pr.state === 'open');
  const merged = input.pullRequests.some((pr) => pr.state === 'merged');

  if (input.replacedBy) return { state: 'finished', text: `Replaced by ${input.replacedBy}` };
  if (!tracker) return { state: 'unknown', text: `Status unknown: ${trackerName} did not answer` };
  if (tracker.done && open.length === 0) return { state: 'finished', text: ISSUE_WORDS.closed };
  if (open.some((pr) => pr.waiting)) return { state: 'blocked', text: 'Blocked' };

  if (attention === 'needs-you') return { state: 'needs-you', text: ISSUE_WORDS.needsYou };
  const need = pullRequestsNeed(open, input.overdeckReady);
  if (need) return need;
  if (attention === 'awaiting-push') return { state: 'needs-you', text: ISSUE_WORDS.awaitingPush };
  if (attention === 'work-not-started') return { state: 'needs-you', text: input.waitsForDockerRoom ? ISSUE_WORDS.waitsForDockerRoom : ISSUE_WORDS.plannedNotStarted };

  if (input.agentLive) return { state: 'in-progress', text: ISSUE_WORDS.building };
  if (open.length > 0) return OPEN_PROGRESS;
  if (merged) return { state: 'merged-not-finished', text: `Merged, ${tracker.status ?? 'not finished'}` };
  if (input.waitsForDockerRoom) return { state: 'not-started', text: ISSUE_WORDS.waitsForDockerRoom };
  if (tracker.started) return { state: 'in-progress', text: `${tracker.status ?? 'In progress'} in ${trackerName}` };
  return { state: 'not-started', text: ISSUE_WORDS.notStarted };
}

/** Where a pull request stands that belongs to the epic but to no ticket. */
export function loosePullRequestState(pr: EpicStatePullRequest): State {
  if (pr.state === 'unknown') return { state: 'unknown', text: 'Could not be read' };
  if (pr.state === 'merged') return { state: 'finished', text: ISSUE_WORDS.merged };
  if (pr.state === 'closed') return { state: 'finished', text: 'Closed without merging' };
  if (pr.waiting) return { state: 'blocked', text: 'Blocked' };
  return pullRequestsNeed([pr], false) ?? OPEN_PROGRESS;
}

export function epicCounts(states: readonly EpicTicketStateName[]): EpicCounts {
  const byState: EpicCounts['byState'] = {
    unknown: 0, finished: 0, blocked: 0, 'needs-you': 0, 'in-progress': 0, 'merged-not-finished': 0, 'not-started': 0,
  };
  for (const state of states) byState[state] += 1;
  return { total: states.length, byState };
}

/**
 * What the epic says first. `needed` leaves out the optional and replaced
 * tickets; `states` are those of all children and loose pull requests.
 */
export function epicSignal(input: { finished: boolean; needed: EpicCounts; states: readonly EpicTicketStateName[] }): EpicSignal {
  const count = (state: EpicTicketStateName) => input.states.filter((candidate) => candidate === state).length;
  if (input.finished) return { name: 'finished', count: 0 };
  const needsYou = count('needs-you');
  if (needsYou > 0) return { name: 'needs-you', count: needsYou };
  if (input.needed.total > 0 && input.needed.byState.finished === input.needed.total) return { name: 'work-finished', count: 0 };
  const blocked = count('blocked');
  return blocked > 0 ? { name: 'blocked', count: blocked } : { name: 'in-progress', count: 0 };
}
