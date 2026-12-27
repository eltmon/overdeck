/**
 * PAN-7396: what to ask GitHub about the issues of a repository.
 *
 * The open issues and the closed ones of the window can be a megabyte. They are
 * read in full once; after that one request asks for what changed since the
 * newest known issue, which is usually a single small page. An issue that was
 * deleted or moved to another repository is in no such answer, so a full read
 * follows once a day, or later while Overdeck saves data.
 *
 * The cursors are saved, without their ETags. One that was not saved is taken
 * from the saved rows.
 */
export const FULL_READ_MS = 24 * 60 * 60_000;
/** The open and the closed list are read one after the other. What changed meanwhile, or just before by another clock, is asked for again. */
const FULL_READ_OVERLAP_MS = 2 * 60_000;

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
  /** Up to when every change is known (ms). Not `since`, which is as old as the newest issue of a quiet repository. */
  coveredAt: number;
}

/** What is kept over a restart. */
export type SavedIssueCursors = Record<string, { since: string; fullAt: number; coveredAt?: number }>;

/**
 * Read everything. `conditional`: an unchanged first page may stand for the list. A repair read must not
 * trust that: what was deleted may have been on a later page.
 */
export interface FullQuery {
  full: true;
  conditional: boolean;
}

/** A question for changes only. */
export interface ChangesQuery {
  full?: false;
  since: string;
  etag?: string | undefined;
}

function newest(moments: ReadonlyArray<string | undefined>): string | undefined {
  return moments.reduce<string | undefined>((latest, at) => (at !== undefined && (latest === undefined || at > latest) ? at : latest), undefined);
}

export class IssueCursors {
  private readonly cursors = new Map<string, Cursor>();

  restore(saved: unknown): void {
    if (!saved || typeof saved !== 'object') return;
    for (const [repository, cursor] of Object.entries(saved as SavedIssueCursors)) {
      if (Number.isFinite(Date.parse(cursor?.since)) && Number.isFinite(cursor.fullAt)) {
        this.cursors.set(repository, { since: cursor.since, fullAt: cursor.fullAt, coveredAt: Number.isFinite(cursor.coveredAt) ? cursor.coveredAt! : cursor.fullAt });
      }
    }
  }

  save(): SavedIssueCursors {
    return Object.fromEntries([...this.cursors].map(([repository, { since, fullAt, coveredAt }]) => [repository, { since, fullAt, coveredAt }]));
  }

  /** When the repository was last read in full (ms), or null when that is not known. */
  fullReadAt(repository: string): number | null {
    return this.cursors.get(repository)?.fullAt ?? null;
  }

  /** `windowStart` is the oldest moment shown of closed issues. */
  plan(repository: string, known: KnownIssues<IssueRow> | null, context: { windowStart: string; now: number; lowData: boolean }): ChangesQuery | FullQuery {
    if (!known) return { full: true, conditional: true };
    let cursor = this.cursors.get(repository);
    if (!cursor) {
      // The open list is read first: after a failure in between, the closed one is the older. Start from that.
      const closed = newest(known.closed.map((row) => row.updatedAt));
      const open = newest(known.open.map((row) => row.updatedAt));
      if (closed === undefined) return { full: true, conditional: true };
      const since = open !== undefined && open < closed ? open : closed;
      // Nothing says how long ago these rows were read, so they are taken to be as old as their newest change.
      cursor = { since, fullAt: context.now, coveredAt: Date.parse(since) };
      this.cursors.set(repository, cursor);
    }
    // Off for longer than the window: closed issues may be missing in between.
    if (cursor.coveredAt < Date.parse(context.windowStart)) return { full: true, conditional: false };
    if (context.now - cursor.fullAt >= FULL_READ_MS && !context.lowData) return { full: true, conditional: false };
    return { since: cursor.since, etag: cursor.etag };
  }

  /** After a full read. `updated` are the moments of everything in the answers, pull requests included; `startedAt` is before the first request. */
  readInFull(repository: string, updated: ReadonlyArray<string | undefined>, startedAt: number): void {
    const latest = newest(updated);
    if (latest === undefined) {
      this.cursors.delete(repository);
      return;
    }
    const covered = startedAt - FULL_READ_OVERLAP_MS;
    const since = Date.parse(latest) > covered ? new Date(covered).toISOString() : latest;
    this.cursors.set(repository, { since, fullAt: startedAt, coveredAt: startedAt });
  }

  /** After a question for changes. `answer` is null when GitHub said that nothing changed; `startedAt` is before the request. */
  readChanges(repository: string, query: ChangesQuery, answer: { updated: ReadonlyArray<string | undefined>; etag: string | undefined } | null, startedAt: number): void {
    const cursor = this.cursors.get(repository);
    if (!cursor) return;
    if (!answer) {
      this.cursors.set(repository, { ...cursor, coveredAt: startedAt });
      return;
    }
    const since = newest([query.since, ...answer.updated])!;
    // The ETag belongs to the URL, and so to `since`.
    this.cursors.set(repository, { since, fullAt: cursor.fullAt, coveredAt: startedAt, ...(since === query.since ? { etag: answer.etag } : {}) });
  }
}

/**
 * The known rows with the changed ones in place of their old versions, each in the list it belongs to now.
 * An answer can be older than what an event brought: then the known row stays (PAN-7574).
 */
export function mergeIssueChanges<T extends IssueRow>(known: KnownIssues<T>, changed: KnownIssues<T>, windowStart: string): { open: T[]; closed: T[] } {
  const knownAt = new Map([...known.open, ...known.closed].map((row) => [row.identifier, row.updatedAt ?? '']));
  const fresh = (rows: readonly T[]) => rows.filter((row) => row.updatedAt === undefined || row.updatedAt >= (knownAt.get(row.identifier) ?? ''));
  const [open, closed] = [fresh(changed.open), fresh(changed.closed)];
  const replaced = new Set([...open, ...closed].map((row) => row.identifier));
  const kept = (rows: readonly T[]) => rows.filter((row) => !replaced.has(row.identifier));
  return {
    open: [...open, ...kept(known.open)],
    closed: [...closed, ...kept(known.closed)].filter((row) => row.updatedAt === undefined || row.updatedAt >= windowStart),
  };
}

/** Field by field: a body can be long, and equal strings are compared without serializing them. */
function sameRow(row: object, other: object): boolean {
  const [a, b] = [row, other] as Array<Record<string, unknown>>;
  return [...new Set([...Object.keys(a!), ...Object.keys(b!)])].every((field) => {
    const [x, y] = [a![field], b![field]];
    return x === y || (typeof x === 'object' && typeof y === 'object' && JSON.stringify(x) === JSON.stringify(y));
  });
}

/**
 * Whether anything that is shown differs. The newest change is no answer: an event may have brought it before the read that
 * corrects another ticket, or one of the same second (PAN-7574). Rows that no read touched are the same objects.
 */
export function rowsDiffer(rows: readonly IssueRow[], before: readonly IssueRow[]): boolean {
  if (rows.length !== before.length) return true;
  const known = new Map(before.map((row) => [row.identifier, row]));
  return rows.some((row) => {
    const last = known.get(row.identifier);
    return last !== row && (last === undefined || !sameRow(row, last));
  });
}

/**
 * The known rows with the ticket of an event (PAN-7574). `known`: it came late or twice, and nothing changes. `unclear`: it
 * is of the same second as the known row and differs, so only a read can tell which of the two is the newer one.
 */
export function withEventTicket<T extends IssueRow & { subIssues?: unknown; labels?: readonly string[] }>(
  known: KnownIssues<T>, row: T, event: { state?: string; [field: string]: unknown }, windowStart: string,
): { open: T[]; closed: T[] } | 'known' | 'unclear' {
  const before = [...known.open, ...known.closed].find(({ identifier }) => identifier === row.identifier);
  const ticket = event['sub_issues_summary'] === undefined && before?.subIssues ? { ...row, subIssues: before.subIssues } : row;
  if (before?.updatedAt !== undefined && before.updatedAt >= (row.updatedAt ?? '')) {
    const sorted = (one: T) => ({ ...one, labels: [...one.labels ?? []].sort() });
    return before.updatedAt === row.updatedAt && !sameRow(sorted(before), sorted(ticket)) ? 'unclear' : 'known';
  }
  return mergeIssueChanges(known, event.state === 'closed' ? { open: [], closed: [ticket] } : { open: [ticket], closed: [] }, windowStart);
}
