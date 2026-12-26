/** Ticket keys as the epic code reads and stores them (PAN-7137, PAN-7138). Pure. */
import { parseIssueId } from '../issue-id.js';
import { parseTicketKey } from '../tickets/ticket-key.js';

export interface EpicKey {
  key: string;
  prefix: string;
}

export function parseEpicKey(text: string): EpicKey | null {
  const ticket = parseTicketKey(text);
  if (ticket) return ticket;
  const issue = parseIssueId(text.trim());
  return issue?.format === 'rally' ? { key: issue.raw.toUpperCase(), prefix: issue.prefix } : null;
}

const REPOSITORY_ISSUE = /^[\w.-]+\/[\w.-]+#[1-9]\d*$/;

/**
 * The one form a ticket key has in `epic_items`: `ABC-12`, `US7`, or
 * `owner/repo#7` in lower case for a GitHub issue of an unregistered
 * repository. Null for anything else. Compare keys only through this.
 */
export function epicTicketSubject(key: string): string | null {
  const text = key.trim();
  return parseEpicKey(text)?.key ?? (REPOSITORY_ISSUE.test(text) ? text.toLowerCase() : null);
}
