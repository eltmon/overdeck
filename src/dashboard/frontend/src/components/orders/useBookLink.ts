/**
 * Where the address of the Order books page leads (PAN-7687).
 *
 * A link can name a project that is not registered any more; no request goes out for it. An older
 * link names a book without its project: when the server's own project does not have the book,
 * `GET /api/orders/<id>` looks for it in all projects, once.
 */
import { useQuery } from '@tanstack/react-query';

import { fetchRegisteredProjects } from '../../lib/registeredProjects';
import { bookPath, orderBookRequest } from './orderBookApi';
import { isSettled, useProjectBooks } from './useProjectBooks';

export interface OrdersAddress {
  all: boolean;
  /** Null means the server's own project; in All projects, the project of the first row. */
  project: string | null;
  book: string | null;
}

export interface BookLink {
  /** The project to open: the one the address names, or the one that has the book. */
  project: string | null;
  /** Not known yet which project to open. */
  pending: boolean;
  /** The key the link names, when no such project is registered. */
  goneProject: string | null;
  /** Why the book was found nowhere. */
  searchError: Error | null;
}

/** `linked` is true until something is chosen on the page; only then is the address a link to resolve. */
export function useBookLink({ all, project, book }: OrdersAddress, linked: boolean): BookLink {
  const named = linked && (!all || book !== null) ? project : null;
  const registered = useQuery({ queryKey: ['registered-projects'], queryFn: fetchRegisteredProjects, staleTime: 60_000, enabled: named !== null });
  const unknown = named !== null && registered.data !== undefined && !registered.data.some(({ key }) => key === named);

  const unnamed = linked && project === null ? book : null;
  const own = useProjectBooks(null, unnamed !== null && !all);
  const searches = unnamed !== null && (all || (own.isSuccess && isSettled(own) && !own.data.books.some(({ id }) => id === unnamed)));
  const search = useQuery({
    queryKey: ['order-books', 'search', unnamed],
    queryFn: () => orderBookRequest(bookPath(unnamed ?? ''), null),
    enabled: searches,
    retry: false,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });

  return {
    project: project ?? (unnamed === null ? null : search.data?.project ?? null),
    pending: (named !== null && registered.isPending) || (unknown && !isSettled(registered)) || (searches && search.isPending),
    goneProject: unknown && isSettled(registered) ? named : null,
    searchError: searches ? search.error : null,
  };
}
