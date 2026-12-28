/**
 * PAN-7690: which lists of tickets are not read to their end, in words. Every place that lists, counts or searches
 * tickets shows them (`TicketsBeingRead.tsx`), so that no list looks complete that is not, and none looks empty.
 */
import type { TicketsBeingRead } from '@overdeck/contracts';
import { useDashboardStore } from '../../lib/store';

const count = (value: number): string => value.toLocaleString('en-US');
const nameOf = ({ repository }: TicketsBeingRead): string => repository.slice(repository.indexOf('/') + 1);

/** "1,684 of 3,000 tickets read", and which lists were not begun. Null when everything is read. */
export function ticketsBeingReadWords(reading: readonly TicketsBeingRead[]): string | null {
  if (reading.length === 0) return null;
  const begun = reading.filter(({ read }) => read > 0);
  const waiting = reading.filter(({ read }) => read === 0);
  const read = begun.reduce((sum, list) => sum + list.read, 0);
  const total = begun.reduce<number | null>((sum, list) => (sum === null || list.total === null ? null : sum + list.total), 0);
  const words = [];
  if (begun.length > 0) words.push(total === null ? `${count(read)} tickets read, more are coming` : `${count(read)} of ${count(total)} tickets read`);
  if (reading.length === 1 && waiting.length === 1) words.push('Tickets not read yet');
  else if (waiting.length > 0) words.push(`${waiting.length > 2 ? `${waiting.length} projects` : waiting.map(nameOf).join(' and ')} not read yet`);
  return words.join(' · ');
}

const NONE: readonly TicketsBeingRead[] = [];

/** Of one project, by its key or by an issue prefix, or of all. */
export interface TicketScope { projectKey?: string | null; prefix?: string | null }

export function useTicketsBeingRead({ projectKey = null, prefix = null }: TicketScope = {}): readonly TicketsBeingRead[] {
  const reading = useDashboardStore((state) => state.ticketsBeingRead ?? NONE);
  if (projectKey === null && prefix === null) return reading;
  return reading.filter((list) => (prefix === null ? list.projectKeys.includes(projectKey!) : list.prefix.toUpperCase() === prefix.toUpperCase()));
}
