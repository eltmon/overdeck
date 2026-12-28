/**
 * PAN-7396: what to ask GitHub about the issues of a repository.
 *
 * The open issues and the closed ones of the window can be a megabyte. They are
 * read in full once; after that one request asks for what changed since the
 * newest known issue, which is usually a single small page.
 *
 * PAN-7656: every read goes in pieces of 100, the oldest change first, and the
 * position is a moment: the next piece starts where the last one ended. So a
 * read goes on after a refusal, a failure or a restart, and leaves nothing out
 * when an issue changes or closes between two pieces.
 *
 * PAN-7690: a read of everything that somebody waits for shows the newest open issues early. After its first full piece
 * one piece with those comes in between. It moves no position, so the read names them once more later.
 *
 * An issue that was deleted or moved to another repository is in no answer. Once
 * a day the numbers of GitHub are compared (`github-issue-counts.ts`), and only a
 * repository whose numbers differ is read in full again.
 *
 * The cursors are saved, without their ETags. One that was not saved is taken
 * from the saved rows.
 */
/** So long after a list was known to be complete it is checked again. */
export const COMPLETE_FOR_MS = 24 * 60 * 60_000;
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

/** One request: `all` for what changed, the others in a read of everything. */
export interface IssueQuestion {
  /** `newest`: the open ones that changed last, one piece. */
  list: 'all' | 'open' | 'closed' | 'newest';
  since?: string | undefined;
  /** Over 1 only while more than a piece has the same moment. */
  page: number;
  etag?: string | undefined;
}

export interface IssuePiece<T extends IssueRow = IssueRow> extends KnownIssues<T> {
  /** The numbers of the issues, and the moments of everything in the answer, pull requests included, the oldest first. */
  numbers: readonly number[];
  updated: ReadonlyArray<string | undefined>;
  /** There may be more. */
  isFull: boolean;
  /** GitHub says that nothing comes after it, although it is full. */
  isLast?: boolean;
  etag: string | undefined;
}

/** A read of everything that has not ended. */
interface FullRead {
  list: 'open' | 'closed';
  since?: string | undefined;
  page: number;
  startedAt: number;
  /** The start of the closed window when it began. */
  windowStart: string;
  /** The newest moment that it met. */
  newest?: string | undefined;
  /** The piece with the newest open issues: it comes next, or it was there. */
  newestPiece?: 'next' | 'there';
  named: number[];
  /** The rows are shown and right but for a deleted one, so it takes its time. */
  isSlow: boolean;
  /** From when to when an issue may be missing: it needed pages of one moment, and their border moves when an issue changes. */
  paged?: Array<readonly [from: string, to: string]>;
}

interface Cursor {
  since: string;
  /** Over 1 only while more than a piece of changes has the same moment. */
  page?: number | undefined;
  etag?: string | undefined;
  /** When the list was last known to be complete (ms); 0 before the first time. Named as versions before PAN-7656 read it. */
  fullAt: number;
  /** Up to when every change is known (ms). Not `since`, which is as old as the newest issue of a quiet repository. */
  coveredAt: number;
  reading?: FullRead | undefined;
}

/** What is kept over a restart. */
export type SavedIssueCursors = Record<string, { since: string; page?: number; fullAt: number; coveredAt?: number; reading?: FullRead }>;

function newest(moments: ReadonlyArray<string | undefined>): string | undefined {
  return moments.reduce<string | undefined>((latest, at) => (at !== undefined && (latest === undefined || at > latest) ? at : latest), undefined);
}

/** Where the piece after a full one starts: a second before its end, because the rest of that second may be in the next one. */
function positionAfter({ since, page }: IssueQuestion, { updated }: IssuePiece): { since?: string | undefined; page: number } {
  const end = Date.parse(newest(updated) ?? '') - 1_000;
  return Number.isFinite(end) && (since === undefined || end > Date.parse(since)) ? { since: new Date(end).toISOString(), page: 1 } : { since, page: page + 1 };
}

/** Every moment. */
const ALWAYS = ['1970-01-01T00:00:00Z', '9999-01-01T00:00:00Z'] as const;

/** One that the version before saved says only that it had pages, and not of when. */
const withSpans = ({ hadPages, ...reading }: FullRead & { hadPages?: boolean }): FullRead => (hadPages ? { ...reading, paged: [ALWAYS] } : reading);

function isFullRead(value: unknown): value is FullRead {
  const read = value as Partial<FullRead> | null | undefined;
  return (read?.list === 'open' || read?.list === 'closed') && Number.isInteger(read.page) && Number.isFinite(read.startedAt)
    && typeof read.windowStart === 'string' && Array.isArray(read.named) && typeof read.isSlow === 'boolean';
}

export interface EndedRead {
  /** Whether a row that the read did not name is gone. */
  isGone: (row: IssueRow) => boolean;
}

export class IssueCursors {
  private readonly cursors = new Map<string, Cursor>();

  restore(saved: unknown): void {
    if (!saved || typeof saved !== 'object') return;
    for (const [repository, cursor] of Object.entries(saved as SavedIssueCursors)) {
      if (!Number.isFinite(Date.parse(cursor?.since)) || !Number.isFinite(cursor.fullAt)) continue;
      this.cursors.set(repository, {
        since: cursor.since, fullAt: cursor.fullAt, coveredAt: Number.isFinite(cursor.coveredAt) ? cursor.coveredAt! : cursor.fullAt,
        ...(Number.isInteger(cursor.page) ? { page: cursor.page } : {}), ...(isFullRead(cursor.reading) ? { reading: withSpans(cursor.reading) } : {}),
      });
    }
  }

  save(): SavedIssueCursors {
    return Object.fromEntries([...this.cursors].map(([repository, { since, page, fullAt, coveredAt, reading }]) => [
      repository, { since, fullAt, coveredAt, ...(page === undefined ? {} : { page }), ...(reading ? { reading } : {}) },
    ]));
  }

  /** When the list was last known to be complete (ms); null when that is not known, or while it is read. */
  completeAt(repository: string): number | null {
    const cursor = this.cursors.get(repository);
    return cursor && !cursor.reading ? cursor.fullAt : null;
  }

  /** The numbers of GitHub fit. */
  noteComplete(repository: string, now: number): void {
    const cursor = this.cursors.get(repository);
    if (cursor) cursor.fullAt = now;
  }

  /** Whether a read, and not only an event, has met every change up to this moment of GitHub. */
  hasRead(repository: string, moment: string): boolean {
    const cursor = this.cursors.get(repository);
    return cursor !== undefined && cursor.page === undefined && Date.parse(moment) <= Date.parse(cursor.since);
  }

  /** `slow`: one that goes on in the background; `fast`: one whose rows somebody waits for. */
  reading(repository: string): 'slow' | 'fast' | null {
    const reading = this.cursors.get(repository)?.reading;
    return reading ? (reading.isSlow ? 'slow' : 'fast') : null;
  }

  /**
   * How many tickets a read of everything has met that somebody waits for, or null when none runs. Null also while a person
   * has a list read again whose changes are known: its rows are all there.
   */
  metSoFar(repository: string): number | null {
    const cursor = this.cursors.get(repository);
    if (!cursor?.reading || cursor.reading.isSlow || cursor.coveredAt >= Date.parse(cursor.reading.windowStart)) return null;
    return new Set(cursor.reading.named).size;
  }

  /** The newest open issues of a read of everything are there, and the rest is not. */
  hasNewestOnly(repository: string): boolean {
    return this.cursors.get(repository)?.reading?.newestPiece === 'there';
  }

  /** Read everything, from the beginning. */
  beginFullRead(repository: string, { windowStart, now }: { windowStart: string; now: number }, isSlow: boolean): void {
    const reading: FullRead = { list: 'open', page: 1, startedAt: now, windowStart, named: [], isSlow };
    const cursor = this.cursors.get(repository) ?? { since: new Date(now - FULL_READ_OVERLAP_MS).toISOString(), fullAt: 0, coveredAt: isSlow ? now : 0 };
    this.cursors.set(repository, { ...cursor, reading });
  }

  /** What to ask next. `windowStart` is the oldest moment shown of closed issues. While a slow read runs, still the changes. */
  plan(repository: string, known: KnownIssues<IssueRow> | null, context: { windowStart: string; now: number }): IssueQuestion {
    let cursor = this.cursors.get(repository);
    if (cursor?.reading && !cursor.reading.isSlow) return this.piece(repository)!;
    if (!cursor && known) {
      // The open list is read first: after a failure in between, the closed one is the older. Start from that.
      const closed = newest(known.closed.map((row) => row.updatedAt));
      const open = newest(known.open.map((row) => row.updatedAt));
      if (closed !== undefined) {
        const since = open !== undefined && open < closed ? open : closed;
        // Nothing says how long ago these rows were read, so they are taken to be as old as their newest change.
        cursor = { since, fullAt: context.now, coveredAt: Date.parse(since) };
        this.cursors.set(repository, cursor);
      }
    }
    // Nothing is known, or it was off for longer than the window: closed issues may be missing in between.
    if (!known || !cursor || cursor.coveredAt < Date.parse(context.windowStart)) {
      this.beginFullRead(repository, context, false);
      return this.piece(repository)!;
    }
    return { list: 'all', since: cursor.since, page: cursor.page ?? 1, etag: cursor.etag };
  }

  /** The next piece of the read of everything that runs, or null. */
  piece(repository: string): IssueQuestion | null {
    const reading = this.cursors.get(repository)?.reading;
    if (reading?.newestPiece === 'next') return { list: 'newest', page: 1 };
    return reading ? { list: reading.list, since: reading.since, page: reading.page } : null;
  }

  /**
   * After an answer; null is GitHub's word that nothing changed. `askedAt` is before the request.
   * True when there is more to ask, and for the last piece of a full read what is gone.
   */
  took(repository: string, question: IssueQuestion, answer: IssuePiece | null, askedAt: number): boolean | EndedRead {
    const cursor = this.cursors.get(repository);
    if (!cursor) return false;
    if (question.list === 'all') {
      if (!answer) {
        this.cursors.set(repository, { ...cursor, coveredAt: askedAt });
        return false;
      }
      if (answer.isFull) {
        const { since, page } = positionAfter(question, answer);
        this.cursors.set(repository, { ...cursor, since: since!, page, etag: undefined });
        return true;
      }
      const since = newest([question.since, ...answer.updated])!;
      // The ETag belongs to the URL, and so to `since`.
      this.cursors.set(repository, { ...cursor, since, page: undefined, coveredAt: askedAt, etag: since === question.since && question.page === 1 ? answer.etag : undefined });
      return false;
    }

    const reading = cursor.reading;
    if (!reading || !answer) return false;
    reading.named.push(...answer.numbers);
    if (question.list === 'newest') {
      reading.newestPiece = 'there';
      return true;
    }
    reading.newest = newest([reading.newest, ...answer.updated]);
    // What a border that moved hides stood right before the first one of this page, and can be later than all of the page before it.
    if (question.page > 1) (reading.paged ??= []).push([question.since ?? ALWAYS[0], answer.updated[0] ?? ALWAYS[1]]);
    if (answer.isFull) {
      if (reading.list === 'open' && !reading.isSlow && !answer.isLast) reading.newestPiece ??= 'next';
      Object.assign(reading, positionAfter(question, answer));
      return true;
    }
    if (reading.list === 'open') {
      Object.assign(reading, { list: 'closed', since: reading.windowStart, page: 1 });
      return true;
    }
    return this.endFullRead(repository, cursor, reading);
  }

  private endFullRead(repository: string, { reading: _, ...cursor }: Cursor, reading: FullRead): EndedRead {
    const covered = reading.startedAt - FULL_READ_OVERLAP_MS;
    if (reading.isSlow) {
      // The questions for changes went on beside it.
      this.cursors.set(repository, { ...cursor, fullAt: reading.startedAt });
    } else {
      const latest = reading.newest;
      const since = latest === undefined || Date.parse(latest) > covered ? new Date(covered).toISOString() : latest;
      this.cursors.set(repository, { since, fullAt: reading.startedAt, coveredAt: reading.startedAt });
    }
    const named = new Set(reading.named);
    const paged = (reading.paged ?? []).map(([from, to]) => [Date.parse(from), Date.parse(to)] as const);
    const isPaged = (at: string | undefined) => at !== undefined && paged.some(([from, to]) => Date.parse(at) >= from && Date.parse(at) <= to);
    // A ticket may have changed while nobody looked. Its row has an older time than GitHub then, and does not say whether a
    // border hid it (PAN-7671). Beside a slow read the changes are asked for, so they are known up to its start and later.
    const mayBeHidden = cursor.coveredAt < reading.startedAt && paged.some(([, to]) => to > cursor.coveredAt - FULL_READ_OVERLAP_MS);
    return {
      // What changed since it began may have moved between the lists behind its back.
      isGone: (row) => !mayBeHidden && !named.has(numberOf(row)) && !isPaged(row.updatedAt) && (row.updatedAt === undefined || Date.parse(row.updatedAt) < covered),
    };
  }
}

export const numberOf = ({ identifier }: IssueRow): number => Number(/-(\d+)$/.exec(identifier)?.[1]);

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
