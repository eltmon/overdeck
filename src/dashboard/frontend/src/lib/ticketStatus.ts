import type { DerivedTicket } from '../types';

const TRACKER_LABEL: Record<DerivedTicket['tracker'], string> = { jira: 'Jira', linear: 'Linear', rally: 'Rally' };

/** PAN-7108: `QA in Jira`, or `open in Jira` when the tracker named no status. */
export function ticketStatusText(ticket: DerivedTicket): string {
  return `${ticket.status ?? 'open'} in ${TRACKER_LABEL[ticket.tracker]}`;
}
