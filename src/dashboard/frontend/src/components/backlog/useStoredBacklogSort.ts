import { useState } from 'react';
import { DEFAULT_BACKLOG_SORT, parseBacklogSort, type BacklogSort } from './backlogTableSort';

export function backlogSortStorageKey(projectKey: string | null): string {
  return `overdeck.backlog.sort:${projectKey ?? 'default'}`;
}

export function readStoredBacklogSort(storageKey: string | null): BacklogSort {
  if (storageKey === null) return DEFAULT_BACKLOG_SORT;
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return DEFAULT_BACKLOG_SORT;
    return parseBacklogSort(JSON.parse(raw)) ?? DEFAULT_BACKLOG_SORT;
  } catch {
    return DEFAULT_BACKLOG_SORT;
  }
}

function writeStoredBacklogSort(storageKey: string | null, sort: BacklogSort): void {
  if (storageKey === null) return;
  try {
    localStorage.setItem(storageKey, JSON.stringify(sort));
  } catch {
    // ignore (private mode / quota)
  }
}

/** PAN-6981: the List sort, remembered per project. `projectKey` undefined = the sequence has not loaded; the default is used and nothing is written. */
export function useStoredBacklogSort(projectKey: string | null | undefined): [BacklogSort, (next: BacklogSort) => void] {
  const storageKey = projectKey === undefined ? null : backlogSortStorageKey(projectKey);
  const [state, setState] = useState(() => ({ storageKey, sort: readStoredBacklogSort(storageKey) }));
  let current = state;
  if (state.storageKey !== storageKey) {
    current = { storageKey, sort: readStoredBacklogSort(storageKey) };
    setState(current); // derived state from a changed prop, set during render (React's documented pattern)
  }
  const setSort = (next: BacklogSort) => {
    setState({ storageKey, sort: next });
    writeStoredBacklogSort(storageKey, next);
  };
  return [current.sort, setSort];
}
