/**
 * PAN-7110 WI-8: the archived children of each parent whose archived line is
 * open (FR-7, NFR-3). One query per open line; no open line, no request. The
 * key carries the parent's archived count, so archiving another child of an
 * open parent reads the line again.
 */
import { useQueries } from '@tanstack/react-query';
import { fetchWithTimeout } from '../../lib/apiFetch';
import type { ArchivedChildren } from './conversation-thread';
import type { Conversation } from './conversation-types';

export const ARCHIVED_CHILDREN_QUERY_KEY = 'conversation-archived-children';

async function fetchArchivedChildren(name: string): Promise<Conversation[]> {
  const res = await fetchWithTimeout(`/api/conversations/${encodeURIComponent(name)}/archived-children`);
  if (!res.ok) throw new Error(`Failed to load archived conversations: ${res.status}`);
  const body = (await res.json()) as { conversations?: Conversation[] };
  return Array.isArray(body.conversations) ? body.conversations : [];
}

export interface OpenArchivedParent { name: string; archivedChildCount: number }

export interface ArchivedChildrenState {
  children: ReadonlyMap<string, ArchivedChildren<Conversation>>;
  /** Reads one parent's archived children again (the Retry button). */
  retry: (name: string) => void;
}

export function useArchivedChildren(parents: readonly OpenArchivedParent[]): ArchivedChildrenState {
  const results = useQueries({
    queries: parents.map(({ name, archivedChildCount }) => ({
      queryKey: [ARCHIVED_CHILDREN_QUERY_KEY, name, archivedChildCount],
      queryFn: () => fetchArchivedChildren(name),
      retry: false,
      // Opening a line always reads it: a count that returns to an earlier value (a restore) reuses the key.
      staleTime: 0,
    })),
  });
  const children = new Map<string, ArchivedChildren<Conversation>>();
  parents.forEach(({ name }, index) => {
    const result = results[index]!;
    children.set(name, result.isError
      ? { state: 'error', rows: [] }
      : result.data ? { state: 'ready', rows: result.data } : { state: 'loading', rows: [] });
  });
  const retry = (name: string) => {
    const index = parents.findIndex((parent) => parent.name === name);
    if (index >= 0) void results[index]!.refetch();
  };
  return { children, retry };
}
