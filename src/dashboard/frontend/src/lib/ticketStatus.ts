import type { DerivedTicket } from '../types';

const TRACKER_LABEL: Record<DerivedTicket['tracker'], string> = { jira: 'Jira', linear: 'Linear', rally: 'Rally' };

/**
 * PAN-7108: `QA in Jira`, or `status unknown in Jira` when the tracker named
 * no status — never "open": a read failure can hide any state, closed included.
 */
export function ticketStatusText(ticket: DerivedTicket): string {
  return `${ticket.status ?? 'status unknown'} in ${TRACKER_LABEL[ticket.tracker]}`;
}
