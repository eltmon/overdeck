import { ticketsBeingReadWords, useTicketsBeingRead, type TicketScope } from './useTicketsBeingRead';

const MORE = 'Overdeck still reads this list from GitHub.';
const NEWEST = ' The open tickets that changed last are there already.';

/** One quiet line while a list of tickets is read, and nothing when all are there. */
export function TicketsBeingRead({ projectKey, prefix, className = '' }: TicketScope & { className?: string }) {
  const reading = useTicketsBeingRead({ projectKey, prefix });
  const words = ticketsBeingReadWords(reading);
  if (words === null) return null;
  const title = reading.some(({ read }) => read > 0) ? MORE + NEWEST : MORE;
  return <span role="status" data-testid="tickets-being-read" title={title} className={`text-xs text-muted-foreground ${className}`}>{words}</span>;
}

/** In place of a text that says that there are none. `children` is that text: true only when all are read. */
export function NoTickets({ projectKey, prefix, children }: TicketScope & { children: string }) {
  const words = ticketsBeingReadWords(useTicketsBeingRead({ projectKey, prefix }));
  return <>{words === null ? children : `Nothing here yet. ${words}.`}</>;
}
