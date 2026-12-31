/**
 * What the Order books page shows, and from where (PAN-7687).
 *
 * The address holds the choice: `all=1`, `project` and `book`. The open book always comes from the
 * full read of its own project (`GET /api/orders?project=<key>`), and `project` names that project
 * for every write and side read. In All projects the list comes from `GET /api/orders?all=1`; the
 * rows of the open project come from its full read once that has answered.
 *
 * An answer to a write belongs to the project it was sent to, so it changes the cached reads of
 * that project, whatever is open by then. The other views of the dashboard read the membership
 * too, so a write marks their reads as old (PAN-8038).
 */
import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';

import { useDashboardStore } from '../../lib/store';
import { bookKey, defaultRow, finishedRule, rowKey } from './bookRows';
import { errorMessage, orderBookRequest } from './orderBookApi';
import type { BookListRow, OrderBookView } from './types';
import { useBookLink, type OrdersAddress } from './useBookLink';
import { isSettled, ORDERS_REFETCH_MS, PROJECT_READS, useProjectBooks, type OrdersPayload } from './useProjectBooks';

export interface AllOrdersPayload {
  books: BookListRow[];
  /** Projects whose books the server has not read yet. */
  reading: number;
  failed: Array<{ project: string; projectName: string | null; message: string }>;
}

const READING_REFETCH_MS = 1_000;
const ALL_KEY = ['order-books', 'all'] as const;

function readAddress(): OrdersAddress {
  const params = new URLSearchParams(window.location.search);
  return { all: params.get('all') === '1', project: params.get('project'), book: params.get('book') };
}

function writeAddress({ all, project, book }: OrdersAddress): void {
  const params = new URLSearchParams(window.location.search);
  for (const [name, value] of [['all', all ? '1' : null], ['project', project], ['book', book]] as const) {
    if (value) params.set(name, value);
    else params.delete(name);
  }
  const query = params.toString();
  window.history.replaceState(null, '', `${window.location.pathname}${query ? `?${query}` : ''}`);
}

/** A full book as a row of All projects. An archived row shows its number of issues only, as the server's rows do. */
function rowOf(book: OrderBookView, project: string | undefined, projectName: string | null | undefined): BookListRow {
  const row = { ...book, project: book.project ?? project, projectName: book.projectName ?? projectName };
  return book.phase === 'archived' ? { ...row, progress: undefined } : row;
}

export function useOrderBooks() {
  const queryClient = useQueryClient();
  const [view, setView] = useState(readAddress);
  /** The address is a link until something is chosen on the page. */
  const [linked, setLinked] = useState(true);
  const link = useBookLink(view, linked);
  const isFinished = finishedRule(useDashboardStore((s) => s.derivedIssueStateByIssueId));

  const allQuery = useQuery<AllOrdersPayload>({
    queryKey: ALL_KEY,
    queryFn: () => orderBookRequest<AllOrdersPayload>('/api/orders?all=1', null),
    refetchInterval: ({ state }) => ((state.data?.reading ?? 0) > 0 ? READING_REFETCH_MS : ORDERS_REFETCH_MS),
    enabled: view.all,
  });
  const allRows = allQuery.data?.books ?? [];

  // An older link names a book without its project. Once that is found, it belongs in the address.
  useEffect(() => {
    const now = readAddress();
    if (link.project !== null && now.project === null && now.book !== null) writeAddress({ ...now, project: link.project });
  }, [link.project]);

  const chosenKey = link.project !== null && view.book !== null ? bookKey(link.project, view.book) : null;
  // Without a chosen book, All projects opens the first row of its list.
  const firstRow = view.all && chosenKey === null ? defaultRow(allRows, true, isFinished) : null;
  const readProject = view.all && chosenKey === null ? firstRow?.project ?? null : link.project;
  // The server's own project is read in any case: an older link is looked for there first.
  const opens = link.goneProject === null && (view.all ? !link.pending && readProject !== null : !link.pending || readProject === null);
  const openQuery = useProjectBooks(readProject, opens);
  // A read that is off can still hold the last answer for the server's own project.
  const open = opens ? openQuery.data : undefined;

  const books = open?.books ?? [];
  /** The project of the open book. Every write and side read names it. */
  const project = opens ? readProject ?? open?.project : undefined;
  const chosen = view.book === null ? null : books.find((book) => book.id === view.book) ?? null;
  const selected = link.pending ? null : chosen ?? (firstRow ? books.find((book) => book.id === firstRow.id) : undefined) ?? defaultRow(books, false, isFinished);

  const rows: BookListRow[] = !view.all ? books : [
    ...allRows.filter((row) => !open || row.project !== project),
    ...books.map((book) => rowOf(book, project, open?.projectName)),
  ];
  const selectedKey = selected ? bookKey(project, selected.id) : chosenKey ?? (firstRow && rowKey(firstRow));

  const go = (next: OrdersAddress, shownProject: string | null) => {
    writeAddress({ ...next, project: shownProject });
    setView(next);
    setLinked(false);
  };

  const selectBook = (row: Pick<BookListRow, 'id' | 'project'>) => {
    const owner = row.project ?? project ?? null;
    // The state keeps "the server's own project", so choosing a book in it does not read it again.
    go({ all: view.all, project: view.all ? owner : link.project, book: row.id }, owner);
  };

  /** Opens All projects (`null`) or one project. The open book stays open when it belongs there. */
  const selectProject = (key: string | null) => {
    const stays = selected && (key === null || key === project) ? selected.id : null;
    const next = { all: key === null, project: key ?? (stays ? project ?? null : null), book: stays };
    go(next, next.project);
  };

  const refresh = (owner: string | undefined = project) => {
    void queryClient.invalidateQueries({
      queryKey: PROJECT_READS,
      predicate: ({ queryKey, state }) => (queryKey[2] ?? (state.data as OrdersPayload | undefined)?.project ?? null) === (owner ?? null),
    });
    void queryClient.invalidateQueries({ queryKey: ALL_KEY });
    // PAN-8038 (#5919): the List, "Why it waits", the chip and the action menu read these. One by one and exact, because
    // `['order-books']` as a prefix would also read every project of the reads above again.
    for (const queryKey of [['order-books'], ['order-books', owner], ['order-books', 'backlog-candidates', owner ?? null]]) {
      void queryClient.invalidateQueries({ queryKey, exact: true });
    }
    void queryClient.invalidateQueries({ queryKey: ['backlog-issue-state'] });
    // Only marked as old: the page itself uses the whole sequence for the notes of its rows, and it is large.
    for (const queryKey of [['backlog-sequence'], ['backlog-forecast']]) {
      void queryClient.invalidateQueries({ queryKey, refetchType: 'none' });
    }
  };

  /** Shows the server's answer to a write, in the reads of the project it was sent to. */
  const applyBook = (updated: OrderBookView) => {
    const owner = updated.project ?? project;
    const isOwners = (key: readonly unknown[], data: OrdersPayload | undefined) => (key[2] ?? data?.project ?? null) === (owner ?? null);
    const reads = queryClient.getQueryCache().findAll({ queryKey: PROJECT_READS })
      .filter((query) => isOwners(query.queryKey, query.state.data as OrdersPayload | undefined));
    const before = reads.map((query) => (query.state.data as OrdersPayload | undefined)?.books.find((book) => book.id === updated.id)).find(Boolean);

    const put = <Row extends BookListRow>(current: Row[], next: Row, isIt: (row: Row) => boolean): Row[] =>
      (current.some(isIt) ? current.map((row) => (isIt(row) ? next : row)) : [...current, next]);
    for (const query of reads) {
      queryClient.setQueryData<OrdersPayload>(query.queryKey, (data) => data && { ...data, books: put(data.books, updated, (book) => book.id === updated.id) });
    }
    queryClient.setQueryData<AllOrdersPayload>(ALL_KEY, (data) => {
      if (!data) return data;
      const next = rowOf(updated, owner, data.books.find((row) => row.project === owner)?.projectName);
      return { ...data, books: put(data.books, next, (row) => rowKey(row) === rowKey(next)) };
    });

    // After an archive, move on to whichever book becomes active, unless another one was chosen meanwhile.
    const now = readAddress();
    if (updated.phase === 'archived' && before?.phase !== 'archived' && now.book === updated.id && (now.project ?? owner) === owner) {
      writeAddress({ ...now, project: now.all ? null : now.project, book: null });
      setView((current) => ({ ...current, project: current.all ? null : current.project ?? link.project, book: null }));
    }
    refresh(owner);
  };

  // Only a link is judged, and only by a finished read, or a new book would be gone for a moment.
  const bookIsGone = linked && view.book !== null && link.project !== null && openQuery.isSuccess && isSettled(openQuery) && open !== undefined && chosen === null;
  const searchFailed = link.searchError && errorMessage(link.searchError);
  const linkNotice = link.goneProject !== null
    ? `The project "${link.goneProject}" is not registered in Overdeck any more.`
    : bookIsGone
      ? `The book in this link is not in ${open.projectName ?? project} any more.`
      : searchFailed && /not found|Invalid order book id/i.test(searchFailed)
        ? 'The book in this link was not found in any project.'
        : searchFailed;

  return {
    all: view.all,
    /** Why the page could not open what its link names. */
    linkNotice,
    /** The link's project is gone, so there is no project to show books of. */
    projectIsGone: link.goneProject !== null,
    /** The rows of the list. */
    rows,
    /** Every book of the open project, in full. */
    books,
    project,
    /** What reads name: null for the server's own project, which answers without a name. */
    readProject,
    /** Whether it is known which project to read. */
    opens,
    loading: link.pending || (link.goneProject === null && (opens ? openQuery.isPending : allQuery.isPending)),
    /** The first read that failed. Books that are known stay on the page beside it. */
    failedRead: [...(opens ? [openQuery] : []), ...(view.all ? [allQuery] : [])].find((query) => query.isError) ?? null,
    empty: rows.length === 0 && (view.all ? allQuery.isSuccess && allQuery.data.reading === 0 : open !== undefined && openQuery.isSuccess),
    /** All projects only: what the list does not hold yet, or could not read. */
    reading: view.all ? allQuery.data?.reading ?? 0 : 0,
    failed: view.all ? allQuery.data?.failed ?? [] : [],
    selected,
    selectedKey,
    selectBook,
    selectProject,
    applyBook,
    refresh,
  };
}
