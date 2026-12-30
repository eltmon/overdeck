import type { DerivedTicket, IssueSource } from '../types';

const TRACKER_NAMES: Record<IssueSource, string> = { linear: 'Linear', github: 'GitHub', gitlab: 'GitLab', jira: 'Jira', rally: 'Rally' };

export function trackerName(source: IssueSource | undefined): string {
  return source ? TRACKER_NAMES[source] : 'the tracker';
}

/**
 * PAN-7108: `QA in Jira`, or `status unknown in Jira` when the tracker named
 * no status — never "open": a read failure can hide any state, closed included.
 */
export function ticketStatusText(ticket: DerivedTicket): string {
  return `${ticket.status ?? 'status unknown'} in ${trackerName(ticket.tracker)}`;
}
