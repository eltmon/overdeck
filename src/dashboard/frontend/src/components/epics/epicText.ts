/**
 * The words and tones of an epic, for its page and its row in the Workspaces
 * section (PAN-7139). Every colored dot has one of these texts beside it.
 */
import type { EpicPullRequest, EpicSignal, EpicTicketStateName, EpicTracker, EpicWait } from '@overdeck/contracts';

import type { TicketSignalTone } from '../frame/ticketWorkspaces';
import { trackerName } from '../../lib/ticketStatus';
import { CHECKS_TEXT, REVIEW_TEXT } from '../workspace/ticketWorkspaceText';

export const EPIC_TRACKER_NAMES: Record<EpicTracker, string> = {
  jira: trackerName('jira'), linear: trackerName('linear'), github: trackerName('github'), rally: trackerName('rally'), gitlab: trackerName('gitlab'),
};

/** Where a pull request lives. A self-hosted GitLab is known by its path. */
export const prForge = (url: string): 'GitLab' | 'GitHub' => (/\/merge_requests\/\d+/.test(url) ? 'GitLab' : 'GitHub');

const CHECKS_KEY = { passing: 'passing', failing: 'failing', running: 'pending', unknown: 'unknown' } as const;

/** "Draft · Approved · checks passing", "Merged", "Closed, not merged". */
export function prStateText(pr: Pick<EpicPullRequest, 'state' | 'isDraft' | 'review' | 'checks'> & { stale?: true }): string {
  if (pr.state === 'merged') return 'Merged';
  if (pr.state === 'closed') return 'Closed, not merged';
  if (pr.state === 'unknown') return 'Could not be read';
  if (pr.stale) return `${pr.isDraft ? 'Draft' : 'Open'} · could not be read just now`;
  return [
    pr.isDraft ? 'Draft' : null,
    REVIEW_TEXT[pr.review ?? 'unknown'],
    CHECKS_TEXT[CHECKS_KEY[pr.checks ?? 'unknown']].replace('Checks', 'checks'),
  ].filter(Boolean).join(' · ');
}

/** A pull request of which only the state was read. */
export function foundStateText(state: 'open' | 'merged' | 'closed' | 'unknown', isDraft = false): string {
  if (state === 'open') return isDraft ? 'Draft' : 'Open';
  if (state === 'merged') return 'Merged';
  return state === 'closed' ? 'Closed, not merged' : 'Not read yet';
}

const WAIT_STATUS_TEXT: Partial<Record<EpicWait['status'], string>> = {
  unknown: 'Not read yet',
  'deploy-not-visible': 'Merged, not known to be deployed. Overdeck can\'t see deploys of this repository',
};

/** Where the pull request stands that another one waits for. */
export function waitStatusText({ status, statusText, pullRequest }: Pick<EpicWait, 'status' | 'statusText' | 'pullRequest'>): string {
  return `${WAIT_STATUS_TEXT[status] ?? statusText}.${pullRequest.stale ? ' Could not be read just now.' : ''}`;
}

/** The dot and text color of a row; a hollow dot marks work that rests before its last step or its first. */
export function epicStateTone(row: { state: EpicTicketStateName; agentLive: boolean; pullRequests: ReadonlyArray<Pick<EpicPullRequest, 'state' | 'checks'>> }): { tone: TicketSignalTone; hollow: boolean } {
  const hollow = row.state === 'merged-not-finished' || row.state === 'not-started';
  const tone = (): TicketSignalTone => {
    if (row.state === 'needs-you') return row.pullRequests.some((pr) => pr.state === 'open' && pr.checks === 'failing') ? 'destructive' : 'warning';
    if (row.state === 'finished') return 'success';
    return row.state === 'in-progress' && row.agentLive ? 'info' : 'muted';
  };
  return { tone: tone(), hollow };
}

export const TONE_TEXT_CLASSES: Record<TicketSignalTone, string> = {
  destructive: 'text-destructive-foreground',
  warning: 'text-warning-foreground',
  info: 'text-info-foreground',
  success: 'text-success-foreground',
  muted: 'text-muted-foreground',
};

/** What an epic says first. `asking` is the number of its conversations with a question, which the server does not know. */
export function epicSignalView(signal: EpicSignal | null, asking: number): { tone: TicketSignalTone; text: string } {
  if (!signal) return { tone: 'muted', text: 'Not read yet' };
  if (signal.name === 'finished') return { tone: 'success', text: 'Finished' };
  const forYou = (signal.name === 'needs-you' ? signal.count : 0) + asking;
  if (forYou > 0) return { tone: 'warning', text: forYou === 1 ? '1 waits for you' : `${forYou} wait for you` };
  if (signal.name === 'work-finished') return { tone: 'success', text: 'Work finished' };
  return { tone: 'muted', text: signal.name === 'blocked' ? `${signal.count} blocked` : 'In progress' };
}

export const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
