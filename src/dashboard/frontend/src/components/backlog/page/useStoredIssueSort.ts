/** The Backlog page's column sort, remembered per project (PAN-7002). */
import { useState } from 'react';
import { PICKUP_ORDER, type IssueSort, type IssueSortKey } from '../list/backlogRows';

const KEYS: ReadonlySet<string> = new Set<IssueSortKey>(['rank', 'id', 'title', 'status', 'size', 'age', 'score', 'inState']);

export function issueSortStorageKey(project: string | null): string {
  return `overdeck.backlog.issueSort:${project ?? ''}`;
}

export function readStoredIssueSort(project: string | null): IssueSort {
  try {
    const value = JSON.parse(localStorage.getItem(issueSortStorageKey(project)) ?? 'null') as Partial<IssueSort> | null;
    return value && typeof value.key === 'string' && KEYS.has(value.key) && typeof value.desc === 'boolean'
      ? { key: value.key, desc: value.desc }
      : PICKUP_ORDER;
  } catch {
    return PICKUP_ORDER;
  }
}

/**
 * Returns the sort, a setter that remembers it, and one that applies it to this visit only.
 * `project` is undefined until the page knows which project it shows; nothing is stored before that.
 */
export function useStoredIssueSort(project: string | null | undefined): [IssueSort, (sort: IssueSort) => void, (sort: IssueSort) => void] {
  const [chosen, setChosen] = useState<{ project: string | null; sort: IssueSort } | null>(null);
  const known = project === undefined ? null : project;
  const sort = chosen && chosen.project === known ? chosen.sort : project === undefined ? PICKUP_ORDER : readStoredIssueSort(project);
  const showSort = (next: IssueSort) => setChosen({ project: known, sort: next });
  const setSort = (next: IssueSort) => {
    showSort(next);
    if (project === undefined) return;
    try {
      localStorage.setItem(issueSortStorageKey(project), JSON.stringify(next));
    } catch { /* storage unavailable: the sort lasts for this visit */ }
  };
  return [sort, setSort, showSort];
}
