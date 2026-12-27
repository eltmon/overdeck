import { hasEpicLabel } from '../../../lib/backlog/pickup.js';
import { listedChildNumbers } from '../../../lib/epics/listed-children.js';

/** PAN-6922: how many child tickets an epic has, and how many are closed. Zero total = none known. */
export interface EpicProgress {
  childTotal: number;
  childDone: number;
  /** PAN-7647: when the last child closed. Only when all are done and each one's close date is known. */
  lastChildClosedAt?: string;
}

export interface EpicSourceRow {
  identifier?: string;
  source?: string;
  description?: string;
  labels?: readonly string[];
  completedAt?: string | null;
  /** GitHub's native sub-issue counts, when the issue has any. */
  subIssues?: { total: number; completed: number };
}

/** The newest close date. A child closed long ago has no row, so then the moment is not known. */
function lastClosed(children: readonly string[], closedAt: ReadonlyMap<string, string>): string | undefined {
  const dates = children.flatMap((child) => closedAt.get(child) ?? []);
  if (dates.length < children.length) return undefined;
  return dates.sort((a, b) => Date.parse(a) - Date.parse(b)).at(-1);
}

/**
 * Pass the UNFILTERED tracker rows: the poller loads every open issue of a
 * repository, so a listed child with no open row is closed.
 */
export function epicProgressByIssue(rows: readonly EpicSourceRow[]): Map<string, EpicProgress> {
  const open = new Set<string>();
  const closedAt = new Map<string, string>();
  for (const row of rows) {
    if (row.source !== 'github' || !row.identifier) continue;
    if (row.completedAt) closedAt.set(row.identifier.toUpperCase(), row.completedAt);
    else open.add(row.identifier.toUpperCase());
  }
  const result = new Map<string, EpicProgress>();
  for (const row of rows) {
    if (!row.identifier || !hasEpicLabel(row.labels)) continue;
    const id = row.identifier.toUpperCase();
    const native = { childTotal: row.subIssues?.total ?? 0, childDone: row.subIssues?.completed ?? 0 };
    if (row.source !== 'github') {
      result.set(id, native);
      continue;
    }
    const dash = id.lastIndexOf('-');
    const children = listedChildNumbers(row.description, Number(id.slice(dash + 1))).map((number) => `${id.slice(0, dash)}-${number}`);
    const lastChildClosedAt = lastClosed(children, closedAt);
    const listed = {
      childTotal: children.length, childDone: children.filter((child) => !open.has(child)).length, ...(lastChildClosedAt ? { lastChildClosedAt } : {}),
    };
    result.set(id, listed.childTotal >= native.childTotal ? listed : native);
  }
  return result;
}
