/** The order of the book list, and which book it opens first (PAN-5597, PAN-7687). */
import type { BookListRow } from './types';

/** Project and ID together name a book: an ID is a date and a name, so two projects can share one. */
export function bookKey(project: string | null | undefined, id: string): string {
  return `${project ?? ''}/${id}`;
}

export function rowKey(row: Pick<BookListRow, 'id' | 'project'>): string {
  return bookKey(row.project, row.id);
}

export function projectNameOf(row: Pick<BookListRow, 'project' | 'projectName'>): string {
  return row.projectName ?? row.project ?? '';
}

const position = (row: BookListRow) => row.queuePosition ?? Number.MAX_SAFE_INTEGER;
const byPosition = (left: BookListRow, right: BookListRow) => (position(left) === position(right) ? 0 : position(left) - position(right));

/** All projects: finished books last, then by project, then by place in that project's queue. */
function acrossProjects(left: BookListRow, right: BookListRow): number {
  const done = (row: BookListRow) => Number(row.finished && row.phase !== 'archived');
  return done(left) - done(right)
    || projectNameOf(left).localeCompare(projectNameOf(right))
    || (left.project ?? '').localeCompare(right.project ?? '')
    || byPosition(left, right);
}

export interface BookGroups<Row> {
  active: Row[];
  queued: Row[];
  drafts: Row[];
  archived: Row[];
}

export function groupRows<Row extends BookListRow>(rows: readonly Row[], allProjects: boolean): BookGroups<Row> {
  const ordered = allProjects ? [...rows].sort(acrossProjects) : rows;
  const queued = ordered.filter((row) => row.phase === 'queued');
  return {
    active: ordered.filter((row) => row.phase === 'active'),
    queued: allProjects ? queued : queued.sort(byPosition),
    drafts: ordered.filter((row) => row.phase === 'draft'),
    archived: ordered.filter((row) => row.phase === 'archived'),
  };
}

/** The first row of the list: active, else queued, else draft. Never archived by default. */
export function defaultRow<Row extends BookListRow>(rows: readonly Row[], allProjects: boolean): Row | null {
  const { active, queued, drafts } = groupRows(rows, allProjects);
  return active[0] ?? queued[0] ?? drafts[0] ?? null;
}
