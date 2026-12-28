/** The groups and the order of the book list, and which book it opens first (PAN-5597, PAN-7687, PAN-7734). */
import type { BookWork } from '../../../../../lib/orders/book-work.js';
import type { DerivedIssueState } from '../../types';
import { bookWorkOf } from './itemStatus';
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

/**
 * The one rule for a book that a person can archive (PAN-7734). In a draft a problem wins: it has to be seen first
 * (PAN-7627). The active book never counts, because the Flywheel still works from it.
 */
export function isFinishedBook(book: Pick<BookListRow, 'phase' | 'finished' | 'validation'>, work: BookWork): boolean {
  if (book.phase === 'draft') return work.total > 0 && work.remaining === 0 && !book.validation?.blocks.length;
  return book.phase === 'queued' && book.finished;
}

type IsFinished = (row: BookListRow) => boolean;

export const finishedRule = (derivedById: Readonly<Record<string, DerivedIssueState>>): IsFinished =>
  (row) => isFinishedBook(row, bookWorkOf(row, derivedById));

export interface BookGroups<Row> {
  active: Row[];
  queued: Row[];
  drafts: Row[];
  /** Drafts and queued books with nothing left to do. They are in no other group. */
  finished: Row[];
  archived: Row[];
}

export function groupRows<Row extends BookListRow>(rows: readonly Row[], allProjects: boolean, isFinished: IsFinished): BookGroups<Row> {
  const ordered = allProjects ? [...rows].sort(acrossProjects) : rows;
  const finished = ordered.filter(isFinished);
  const rest = ordered.filter((row) => !finished.includes(row));
  const queued = rest.filter((row) => row.phase === 'queued');
  return {
    active: rest.filter((row) => row.phase === 'active'),
    queued: allProjects ? queued : queued.sort(byPosition),
    drafts: rest.filter((row) => row.phase === 'draft'),
    finished,
    archived: rest.filter((row) => row.phase === 'archived'),
  };
}

/** The first row of the list: active, else queued, else draft, else a finished one. Never archived by default. */
export function defaultRow<Row extends BookListRow>(rows: readonly Row[], allProjects: boolean, isFinished: IsFinished): Row | null {
  const { active, queued, drafts, finished } = groupRows(rows, allProjects, isFinished);
  return active[0] ?? queued[0] ?? drafts[0] ?? finished[0] ?? null;
}
