import { hasEpicLabel } from '../../../lib/backlog/pickup.js';

/** PAN-6922: how many child tickets an epic has, and how many are closed. Zero total = none known. */
export interface EpicProgress {
  childTotal: number;
  childDone: number;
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

/** A list item that starts with an issue number: `- #12`, `- [x] #12`, `1. **#12`. */
const CHILD_LINE = /^[ \t]*(?:[-*+]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?(?:\*\*)?#(\d+)\b/gm;

/**
 * Pass the UNFILTERED tracker rows: the poller loads every open issue of a
 * repository, so a listed child with no open row is closed.
 */
export function epicProgressByIssue(rows: readonly EpicSourceRow[]): Map<string, EpicProgress> {
  const open = new Set<string>();
  for (const row of rows) {
    if (row.source === 'github' && row.identifier && !row.completedAt) open.add(row.identifier.toUpperCase());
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
    const prefix = id.slice(0, id.lastIndexOf('-'));
    const children = new Set([...(row.description ?? '').matchAll(CHILD_LINE)].map((m) => `${prefix}-${m[1]}`));
    children.delete(id);
    const listed = { childTotal: children.size, childDone: [...children].filter((child) => !open.has(child)).length };
    result.set(id, listed.childTotal >= native.childTotal ? listed : native);
  }
  return result;
}
