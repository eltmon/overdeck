/**
 * PAN-7611: the one activity entry about a ticket that a merge closed and that the automatic close-out does not finish.
 *
 * The ticket is closed, so no row of the dashboard says it. The entry is in "Needs you" only when a person can act:
 * the page of a closed ticket offers Reopen. It has one id for each ticket, so a new reason replaces the old one, and
 * it ends by itself when the ticket is no candidate any more. What was said is kept, so a restart neither repeats it
 * nor forgets to end it.
 */
export interface ClosedTicketEntry { message: string; details?: string; needsYou: boolean }

export interface ClosedTicketEntryDeps {
  /** Shared with what the patrol keeps of an issue. */
  kept?: {
    get(key: string, mark: string): { value: object } | null;
    set(key: string, mark: string, value: { told: string }): void;
    delete(key: string): void;
    keys(): string[];
  };
  /** Puts the entry of the ticket up; null ends it. False when it could not be stored. */
  setClosedTicketEntry(issueId: string, entry: ClosedTicketEntry | null): Promise<boolean>;
}

const PREFIX = 'told:';
const MARK = 'told';

/** `why` ends the sentence "… was closed by the merge of #7, but". */
export function closedTicketEntry(issueId: string, by: number, why: string, needsYou: boolean, details?: string): ClosedTicketEntry {
  const act = needsYou ? ` If work is left, reopen it. If it is finished, run \`pan close ${issueId}\`.` : '';
  return { message: `${issueId} was closed by the merge of #${by}, but ${why}.${act}`, needsYou, ...(details ? { details } : {}) };
}

export async function tellAboutClosedTicket(issueId: string, entry: ClosedTicketEntry, deps: ClosedTicketEntryDeps): Promise<void> {
  const told = JSON.stringify(entry);
  const before = deps.kept?.get(PREFIX + issueId, MARK)?.value;
  if (before && 'told' in before && before.told === told) return;
  if (await deps.setClosedTicketEntry(issueId, entry)) deps.kept?.set(PREFIX + issueId, MARK, { told });
}

/** Ends the entries for which `isOver` says so. One that could not be stored is tried again in the next pass. */
export async function endClosedTicketEntries(isOver: (issueId: string) => boolean, deps: ClosedTicketEntryDeps): Promise<void> {
  for (const key of deps.kept?.keys() ?? []) {
    if (!key.startsWith(PREFIX)) continue;
    const issueId = key.slice(PREFIX.length);
    if (isOver(issueId) && await deps.setClosedTicketEntry(issueId, null)) deps.kept?.delete(key);
  }
}
