/** What the reader (`reader.ts`) makes of the state it keeps of one repository: the next question about it, and the view of it. */
import type { LocalAnswer, LocalPullRequest } from './local-state.js';
import type { RepositoryView } from './local-view.js';
import { MAX_OPEN_PAGE, OPEN_PAGE_SPARE, type PulseTarget } from './pulse.js';
import type { GitHubStateReaderDeps, RepoState } from './reader-state.js';
import type { GitHubStateStore } from './store.js';
import type { PrRecord } from './types.js';

const MAX_ASKED_BY_NUMBER = 50;

/** What the next pulse asks about the repository. */
export async function pulseTargetOf(state: RepoState, { store, ciBranch, interest }: Pick<GitHubStateReaderDeps, 'store' | 'ciBranch' | 'interest'>): Promise<PulseTarget> {
  const open = store.listOpenPrs(state.repository);
  const openPage = state.confirmedAt === null ? MAX_OPEN_PAGE : Math.min(MAX_OPEN_PAGE, open.length + OPEN_PAGE_SPARE);
  let numbers: number[] = [];
  if (state.confirmedAt !== null && open.length > openPage) {
    const newest = new Set([...open].sort((a, b) => Date.parse(b.updatedAt ?? '') - Date.parse(a.updatedAt ?? '')).slice(0, openPage).map((record) => record.key.number));
    const wanted = await interest(state.repository);
    numbers = open.map((record) => record.key.number).filter((number) => wanted.has(number) && !newest.has(number)).slice(0, MAX_ASKED_BY_NUMBER);
  }
  const branch = ciBranch(state.repository);
  return {
    repository: state.repository, openPage, finishedPage: state.finishedPage, numbers,
    ...(branch !== null && branch !== state.defaultBranchName ? { ciBranch: branch } : {}),
  };
}

/** What GitHub confirmed, and for a part it did not confirm yet, what was saved. */
export function viewOf(state: RepoState, store: GitHubStateStore, saved: RepositoryView | null): RepositoryView {
  const statusUnknown = (record: PrRecord): boolean => {
    const [last, seen] = [state.checks.get(record.key.number), state.rollups.get(record.key.number)];
    return last?.statusUnknown === true && last.sha === record.headSha && seen?.sha === record.headSha && seen.rollup === 'pending';
  };
  const answer = <T>(value: T, confirmedAt: number): LocalAnswer<T> => ({ value, confirmedAt, restored: false });
  const local = (record: PrRecord): LocalPullRequest => ({
    ...record, checkRows: store.checkRows(record), advisoryRows: store.advisoryRows(record), statusUnknown: statusUnknown(record),
    checksRead: record.headSha !== null && store.checksFreshness(record.key.repository, record.headSha)?.complete === true,
  });
  return {
    open: state.confirmedAt === null ? saved?.open ?? null
      : answer(store.listOpenPrs(state.repository).filter((record) => !state.gone.has(record.key.number)).map(local), state.confirmedAt),
    finished: state.finishedAt === null ? saved?.finished ?? null : answer(store.listFinishedPrs(state.repository).map(local), state.finishedAt),
    issuesChangedAt: state.issuesChangedAt ?? saved?.issuesChangedAt ?? null,
    defaultBranch: state.defaultBranch ?? saved?.defaultBranch ?? null,
  };
}
