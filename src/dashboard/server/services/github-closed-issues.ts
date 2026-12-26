/**
 * PAN-7396: which closed issues to ask GitHub for.
 *
 * The closed issues of the window can be a megabyte. They are read in full
 * once; after that only what changed since the newest known one, which is
 * usually a single small page. An issue that was deleted or moved to another
 * repository is in no such answer, so a full read follows once a day.
 *
 * The cursor and its ETag live in memory. After a restart the cursor is the
 * newest saved row.
 */
export const FULL_READ_MS = 24 * 60 * 60_000;

interface ClosedRow {
  identifier: string;
  updatedAt?: string;
}

interface Cursor {
  since: string;
  etag?: string | undefined;
  fullAt: number;
}

export interface ClosedIssuesQuery {
  since: string;
  etag?: string | undefined;
  /** The answer holds only changes, to be merged into the known rows. */
  changesOnly: boolean;
}

function newest(moments: ReadonlyArray<string | undefined>): string | undefined {
  return moments.reduce<string | undefined>((latest, at) => (at !== undefined && (latest === undefined || at > latest) ? at : latest), undefined);
}

export class ClosedIssueCursors {
  private readonly cursors = new Map<string, Cursor>();

  /** `windowStart` is the oldest moment shown. `known` are the rows saved by the last read, if any. */
  plan(repository: string, known: readonly ClosedRow[] | null, windowStart: string, now: number): ClosedIssuesQuery {
    let cursor = this.cursors.get(repository);
    if (!cursor && known) {
      const since = newest(known.map((row) => row.updatedAt));
      if (since !== undefined) {
        cursor = { since, fullAt: now };
        this.cursors.set(repository, cursor);
      }
    }
    // Nothing known, too long ago, or the machine was off for longer than the window.
    if (!cursor || !known || known.length === 0 || now - cursor.fullAt >= FULL_READ_MS || cursor.since < windowStart) {
      return { since: windowStart, changesOnly: false };
    }
    return { since: cursor.since, etag: cursor.etag, changesOnly: true };
  }

  /** `updated` are the moments of everything in the answer, pull requests included. */
  answered(repository: string, query: ClosedIssuesQuery, updated: ReadonlyArray<string | undefined>, etag: string | undefined, now: number): void {
    const since = newest(updated);
    const before = this.cursors.get(repository);
    if (since === undefined) {
      if (!query.changesOnly) this.cursors.delete(repository);
      return;
    }
    this.cursors.set(repository, {
      since,
      // The ETag belongs to the URL, and so to `since`.
      ...(query.changesOnly && since === query.since ? { etag } : {}),
      fullAt: query.changesOnly && before ? before.fullAt : now,
    });
  }
}

/** The known rows with `changed` in place of their old versions, without what is open again or left the window. */
export function mergeClosedIssues<T extends ClosedRow>(known: readonly T[], changed: readonly T[], open: readonly ClosedRow[], windowStart: string): T[] {
  const replaced = new Set([...changed, ...open].map((row) => row.identifier));
  return [...changed, ...known.filter((row) => !replaced.has(row.identifier) && (row.updatedAt === undefined || row.updatedAt >= windowStart))];
}
