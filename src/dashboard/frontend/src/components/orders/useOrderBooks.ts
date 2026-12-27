/**
 * What the Order books page shows, and from where (PAN-7687).
 *
 * The address holds the choice: `all=1`, `project` and `book`. The open book always comes from the
 * full read of its own project (`GET /api/orders?project=<key>`), and `project` names that project
 * for every write and side read. In All projects the list comes from `GET /api/orders?all=1`; the
 * rows of the open project come from its full read once that has answered.
 *
 * An answer to a write belongs to the project it was sent to, so it changes the cached reads of
 * that project, whatever is open by then.
 */
import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';

import { bookKey, defaultRow, rowKey } from './bookRows';
import { orderBookRequest } from './orderBookApi';
import type { BookListRow, OrderBookView } from './types';

interface OrdersPayload {
  books: OrderBookView[];
  project?: string;
  projectName?: string | null;
}

export interface AllOrdersPayload {
  books: BookListRow[];
  /** Projects whose books the server has not read yet. */
  reading: number;
  failed: Array<{ project: string; projectName: string | null; message: string }>;
}

interface Address {
  all: boolean;
  /** Null means the server's own project; in All projects, the project of the first row. */
  project: string | null;
  book: string | null;
}

const REFETCH_MS = 15_000;
const READING_REFETCH_MS = 1_000;
const PROJECT_READS = ['order-books', 'page'] as const;
const ALL_KEY = ['order-books', 'all'] as const;

function readAddress(): Address {
  const params = new URLSearchParams(window.location.search);
  return { all: params.get('all') === '1', project: params.get('project'), book: params.get('book') };
}

function writeAddress({ all, project, book }: Address): void {
  const params = new URLSearchParams(window.location.search);
  for (const [name, value] of [['all', all ? '1' : null], ['project', project], ['book', book]] as const) {
    if (value) params.set(name, value);
    else params.delete(name);
  }
  const query = params.toString();
  window.history.replaceState(null, '', `${window.location.pathname}${query ? `?${query}` : ''}`);
}

/** The full books of one project; null reads the server's own project. */
function useProjectBooks(project: string | null, enabled: boolean) {
  return useQuery<OrdersPayload>({
    queryKey: [...PROJECT_READS, project],
    queryFn: async () => {
      const payload = await orderBookRequest<OrdersPayload>('/api/orders', project);
      return { ...payload, project: payload.project ?? project ?? undefined };
    },
    refetchInterval: REFETCH_MS,
    enabled,
  });
}

/** A full book as a row of All projects. An archived row shows its number of issues only, as the server's rows do. */
function rowOf(book: OrderBookView, project: string | undefined, projectName: string | null | undefined): BookListRow {
  const row = { ...book, project: book.project ?? project, projectName: book.projectName ?? projectName };
  return book.phase === 'archived' ? { ...row, progress: undefined } : row;
}

export function useOrderBooks() {
  const queryClient = useQueryClient();
  const [view, setView] = useState(readAddress);

  const allQuery = useQuery<AllOrdersPayload>({
    queryKey: ALL_KEY,
    queryFn: () => orderBookRequest<AllOrdersPayload>('/api/orders?all=1', null),
    refetchInterval: ({ state }) => ((state.data?.reading ?? 0) > 0 ? READING_REFETCH_MS : REFETCH_MS),
    enabled: view.all,
  });
  const allRows = allQuery.data?.books ?? [];

  const chosenKey = view.project !== null && view.book !== null ? bookKey(view.project, view.book) : null;
  // Without a chosen book, All projects opens the first row of its list.
  const firstRow = view.all && chosenKey === null ? defaultRow(allRows, true) : null;
  const readProject = view.all && chosenKey === null ? firstRow?.project ?? null : view.project;
  const opens = !view.all || readProject !== null;
  const openQuery = useProjectBooks(readProject, opens);
  // A read that is off can still hold the last answer for the server's own project.
  const open = opens ? openQuery.data : undefined;

  const books = open?.books ?? [];
  /** The project of the open book. Every write and side read names it. */
  const project = readProject ?? open?.project;
  const chosen = view.book === null ? null : books.find((book) => book.id === view.book) ?? null;
  const selected = chosen ?? (firstRow ? books.find((book) => book.id === firstRow.id) ?? null : null) ?? defaultRow(books, false);

  const rows: BookListRow[] = !view.all ? books : [
    ...allRows.filter((row) => !open || row.project !== project),
    ...books.map((book) => rowOf(book, project, open?.projectName)),
  ];
  const selectedKey = selected ? bookKey(project, selected.id) : chosenKey ?? (firstRow && rowKey(firstRow));

  const go = (next: Address, shownProject: string | null) => {
    writeAddress({ ...next, project: shownProject });
    setView(next);
  };

  const selectBook = (row: Pick<BookListRow, 'id' | 'project'>) => {
    const owner = row.project ?? project ?? null;
    // The state keeps "the server's own project", so choosing a book in it does not read it again.
    go({ all: view.all, project: view.all ? owner : view.project, book: row.id }, owner);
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
      setView((current) => ({ ...current, project: current.all ? null : current.project, book: null }));
    }
    refresh(owner);
  };

  return {
    all: view.all,
    /** The rows of the list. */
    rows,
    /** Every book of the open project, in full. */
    books,
    project,
    /** What reads name: null for the server's own project, which answers without a name. */
    readProject,
    loading: opens ? openQuery.isPending : allQuery.isPending,
    /** The first read that failed. Books that are known stay on the page beside it. */
    failedRead: [...(opens ? [openQuery] : []), ...(view.all ? [allQuery] : [])].find((query) => query.isError) ?? null,
    empty: rows.length === 0 && (view.all ? allQuery.isSuccess && allQuery.data.reading === 0 : openQuery.isSuccess),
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
