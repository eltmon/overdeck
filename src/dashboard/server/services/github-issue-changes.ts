/**
 * PAN-7396: what to ask GitHub about the issues of a repository.
 *
 * The open issues and the closed ones of the window can be a megabyte. They are
 * read in full once; after that one request asks for what changed since the
 * newest known issue, which is usually a single small page. An issue that was
 * deleted or moved to another repository is in no such answer, so a full read
 * follows once a day, or later while Overdeck saves data.
 *
 * The cursor and its ETag live in memory. After a restart it is taken from the
 * saved rows.
 */
export const FULL_READ_MS = 24 * 60 * 60_000;

export interface IssueRow {
  identifier: string;
  updatedAt?: string;
}

/** The rows of a repository, as the last read left them. */
export interface KnownIssues<T extends IssueRow> {
  open: readonly T[];
  closed: readonly T[];
}

interface Cursor {
  since: string;
  etag?: string | undefined;
  fullAt: number;
}

/** A question for changes only. */
export interface ChangesQuery {
  since: string;
  etag?: string | undefined;
}

function newest(moments: ReadonlyArray<string | undefined>): string | undefined {
  return moments.reduce<string | undefined>((latest, at) => (at !== undefined && (latest === undefined || at > latest) ? at : latest), undefined);
}

export class IssueCursors {
  private readonly cursors = new Map<string, Cursor>();

  /** Null when the issues must be read in full. `windowStart` is the oldest moment shown of closed issues. */
  plan(repository: string, known: KnownIssues<IssueRow> | null, context: { windowStart: string; now: number; lowData: boolean }): ChangesQuery | null {
    if (!known) return null;
    let cursor = this.cursors.get(repository);
    if (!cursor) {
      // The open list is read first: after a failure in between, the closed one is the older. Start from that.
      const closed = newest(known.closed.map((row) => row.updatedAt));
      const open = newest(known.open.map((row) => row.updatedAt));
      if (closed === undefined) return null;
      const since = open !== undefined && open < closed ? open : closed;
      cursor = { since, fullAt: context.now };
      this.cursors.set(repository, cursor);
    }
    // Off for longer than the window: closed issues may be missing in between.
    if (cursor.since < context.windowStart) return null;
    if (context.now - cursor.fullAt >= FULL_READ_MS && !context.lowData) return null;
    return { since: cursor.since, etag: cursor.etag };
  }

  /** After a full read. `updated` are the moments of everything in the answers, pull requests included. */
  readInFull(repository: string, updated: ReadonlyArray<string | undefined>, now: number): void {
    const since = newest(updated);
    if (since === undefined) this.cursors.delete(repository);
    else this.cursors.set(repository, { since, fullAt: now });
  }

  readChanges(repository: string, query: ChangesQuery, updated: ReadonlyArray<string | undefined>, etag: string | undefined): void {
    const cursor = this.cursors.get(repository);
    if (!cursor) return;
    const since = newest([query.since, ...updated])!;
    // The ETag belongs to the URL, and so to `since`.
    this.cursors.set(repository, { since, fullAt: cursor.fullAt, ...(since === query.since ? { etag } : {}) });
  }
}

/** The known rows with the changed ones in place of their old versions, each in the list it belongs to now. */
export function mergeIssueChanges<T extends IssueRow>(known: KnownIssues<T>, changed: KnownIssues<T>, windowStart: string): { open: T[]; closed: T[] } {
  const replaced = new Set([...changed.open, ...changed.closed].map((row) => row.identifier));
  const kept = (rows: readonly T[]) => rows.filter((row) => !replaced.has(row.identifier));
  return {
    open: [...changed.open, ...kept(known.open)],
    closed: [...changed.closed, ...kept(known.closed)].filter((row) => row.updatedAt === undefined || row.updatedAt >= windowStart),
  };
}
