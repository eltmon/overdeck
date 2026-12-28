import { describe, expect, it } from 'vitest';

import { COMPLETE_FOR_MS, IssueCursors, mergeIssueChanges, type EndedRead, type IssuePiece, type IssueQuestion, type IssueRow } from '../github-issue-changes.js';

const windowStart = '2026-12-01T00:00:00.000Z';
const at = (now: number) => ({ windowStart, now });
const row = (identifier: string, updatedAt: string) => ({ identifier, updatedAt });
const OLD = '2026-12-10T00:00:00Z';
const NEW = '2026-12-20T00:00:00Z';
const LAST = '2026-12-21T00:00:00Z';
const T = Date.parse('2026-12-22T00:00:00Z');
const known = { open: [row('R-1', NEW)], closed: [row('R-2', OLD)] };
const seconds = (moment: number) => new Date(moment).toISOString().replace('.000Z', 'Z');

interface Item { number: number; state: 'open' | 'closed'; at: number; isPull?: boolean }

/** GitHub's list: the oldest change first, `since` included, 100 at a time. */
function answer(items: readonly Item[], { list, since, page }: IssueQuestion): IssuePiece {
  const [state, turn] = list === 'newest' ? ['open', -1] : [list, 1];
  const listed = items.filter((item) => (state === 'all' || item.state === state) && (since === undefined || item.at >= Date.parse(since)))
    .sort((a, b) => turn * (a.at - b.at || a.number - b.number)).slice((page - 1) * 100, page * 100);
  const rowsOf = (state: string) => listed.filter((item) => !item.isPull && item.state === state).map((item) => row(`R-${item.number}`, seconds(item.at)));
  return {
    open: rowsOf('open'), closed: rowsOf('closed'), numbers: listed.filter((item) => !item.isPull).map(({ number }) => number),
    updated: listed.map((item) => seconds(item.at)), isFull: listed.length === 100, etag: undefined,
  };
}

/** A read of everything to its end. `between`: what happens at GitHub after each piece. */
function readAll(cursors: IssueCursors, items: Item[], between: (piece: number) => void = () => {}) {
  const pieces: IssuePiece[] = [];
  let rows: { open: IssueRow[]; closed: IssueRow[] } = { open: [], closed: [] };
  for (let question = cursors.piece('o/r'); question && pieces.length < 200; question = cursors.piece('o/r')) {
    const piece = answer(items, question);
    pieces.push(piece);
    rows = mergeIssueChanges(rows, piece, windowStart);
    const more = cursors.took('o/r', question, piece, T);
    if (typeof more === 'object') return { pieces, rows, ended: more as EndedRead };
    between(pieces.length);
  }
  throw new Error('the read did not end');
}
const named = (pieces: readonly IssuePiece[]) => new Set(pieces.flatMap(({ numbers }) => numbers));

describe('IssueCursors', () => {
  it('reads in full first, then from the newest change, and is complete for a day', () => {
    const cursors = new IssueCursors();
    expect(cursors.plan('o/r', null, at(T))).toEqual({ list: 'open', since: undefined, page: 1 });
    expect([cursors.reading('o/r'), cursors.completeAt('o/r')]).toEqual(['fast', null]);
    // The newest item was a pull request: the cursor passes it although no row shows it.
    readAll(cursors, [{ number: 1, state: 'open', at: Date.parse(NEW) }, { number: 2, state: 'closed', at: Date.parse(LAST), isPull: true }]);
    expect(cursors.plan('o/r', known, at(T + 1))).toEqual({ list: 'all', since: LAST, page: 1, etag: undefined });
    expect([cursors.reading('o/r'), cursors.completeAt('o/r')]).toEqual([null, T]);
    expect(cursors.plan('o/r', known, at(T + COMPLETE_FOR_MS))).toMatchObject({ list: 'all' });
  });

  it('starts from the older of the saved lists when no cursor was saved: the second read may have failed', () => {
    expect(new IssueCursors().plan('o/r', known, at(T))).toEqual({ list: 'all', since: OLD, page: 1, etag: undefined });
    expect(new IssueCursors().plan('o/r', { ...known, closed: [] }, at(T))).toMatchObject({ list: 'open' });
  });

  it('sends an ETag only with the moment it belongs to', () => {
    const cursors = new IssueCursors();
    const took = (updated: string[], etag: string) => {
      const question = cursors.plan('o/r', known, at(T));
      expect(cursors.took('o/r', question, { open: [], closed: [], numbers: [], updated, isFull: false, etag }, T)).toBe(false);
    };
    took([OLD], 'same');
    expect(cursors.plan('o/r', known, at(T))).toMatchObject({ since: OLD, etag: 'same' });
    took([OLD, NEW], 'moved');
    expect(cursors.plan('o/r', known, at(T))).toMatchObject({ since: NEW, etag: undefined });
  });

  it('reads in full after a pause longer than the window', () => {
    const cursors = new IssueCursors();
    cursors.beginFullRead('o/r', { windowStart, now: Date.parse('2026-11-20T00:00:00Z') }, false);
    readAll(cursors, [{ number: 1, state: 'open', at: Date.parse('2026-11-01T00:00:00Z') }]);
    expect(cursors.plan('o/r', known, at(T))).toMatchObject({ list: 'open', page: 1 });
  });

  it('a repository whose newest issue is older than the window was not away: it is asked for changes', () => {
    const quiet = '2026-10-01T00:00:00Z';
    const cursors = new IssueCursors();
    cursors.beginFullRead('o/r', at(T), false);
    readAll(cursors, [{ number: 1, state: 'open', at: Date.parse(quiet) }]);
    const query = cursors.plan('o/r', known, at(T + 1));
    expect(query).toMatchObject({ list: 'all', since: quiet });
    // Nor is one whose last full read is long ago, while questions for changes were answered, also with "nothing changed".
    const later = T + 30 * COMPLETE_FOR_MS;
    cursors.took('o/r', query, null, later);
    const context = { windowStart: new Date(later - 14 * COMPLETE_FOR_MS).toISOString(), now: later + 1 };
    expect(cursors.plan('o/r', known, context)).toMatchObject({ list: 'all', since: quiet });
    const restarted = new IssueCursors();
    restarted.restore(JSON.parse(JSON.stringify(cursors.save())));
    expect(restarted.plan('o/r', known, context)).toMatchObject({ list: 'all', since: quiet });
  });

  it('asks again from before a full read began for what changed during it', () => {
    const cursors = new IssueCursors();
    cursors.beginFullRead('o/r', at(T), false);
    readAll(cursors, [{ number: 1, state: 'open', at: Date.parse(OLD) }, { number: 2, state: 'open', at: T + 5_000 }]);
    expect(cursors.plan('o/r', known, at(T + 6_000))).toMatchObject({ list: 'all', since: new Date(T - 120_000).toISOString() });
  });

  it('takes what an older version saved, and leaves out what is broken', () => {
    const cursors = new IssueCursors();
    cursors.restore({ 'o/r': { since: LAST, fullAt: T }, 'o/broken': { since: 'x' }, 'o/half': { since: LAST, fullAt: T, reading: { list: 'open' } } });
    expect(cursors.completeAt('o/r')).toBe(T);
    expect(cursors.completeAt('o/broken')).toBeNull();
    expect(cursors.reading('o/half')).toBeNull();
    expect(cursors.plan('o/r', known, at(T + 1))).toMatchObject({ list: 'all', since: LAST });
  });
});

describe('reading in pieces (PAN-7656)', () => {
  const tickets = (count: number, state: Item['state'] = 'open', from = Date.parse('2026-12-02T00:00:00Z')): Item[] =>
    Array.from({ length: count }, (_, index) => ({ number: index + 1, state, at: from + index * 60_000 }));
  const begin = (isSlow = false) => {
    const cursors = new IssueCursors();
    cursors.beginFullRead('o/r', at(T), isSlow);
    return cursors;
  };

  it('names every ticket of a long list, and pull requests move the position too', () => {
    const items = [...tickets(250), ...tickets(120, 'open', Date.parse('2026-12-01T00:00:00Z')).map((item) => ({ ...item, number: item.number + 1_000, isPull: true }))];
    const { pieces } = readAll(begin(), items);
    // The second one is that of the newest.
    expect(pieces.map(({ isFull }) => isFull)).toEqual([true, true, true, true, false, false]);
    expect(named(pieces)).toEqual(new Set(items.filter((item) => !item.isPull).map(({ number }) => number)));
  });

  it('has the newest open tickets after its first full piece, and then goes on where it was (PAN-7690)', () => {
    const items = tickets(350);
    const cursors = begin();
    const asked: IssueQuestion[] = [];
    for (let question = cursors.piece('o/r'), more: boolean | EndedRead = true; more === true; question = cursors.piece('o/r')) {
      asked.push(question!);
      more = cursors.took('o/r', question!, answer(items, question!), T);
      if (asked.length === 2) expect(cursors.hasNewestOnly('o/r')).toBe(true);
    }
    expect(asked.map(({ list, page }) => [list, page])).toEqual([['open', 1], ['newest', 1], ['open', 1], ['open', 1], ['open', 1], ['closed', 1]]);
    // A second before the end of the first piece, as without the newest.
    expect(asked[2]!.since).toBe(new Date(items[99]!.at - 1_000).toISOString());
    // Nobody waits for a slow read, so it needs none.
    expect(readAll(begin(true), items).pieces).toHaveLength(asked.length - 1);
    // A list of one piece has its newest in it.
    expect(readAll(begin(), tickets(99)).pieces).toHaveLength(2);
  });

  it.each([1, 2, 3])('goes on after a restart that came after piece %i, and asks for the newest once (PAN-7690)', (restart) => {
    const items = tickets(350);
    let cursors = begin();
    const lists: string[] = [];
    const seen = new Set<number>();
    for (let more: boolean | EndedRead = true; more === true;) {
      const question = cursors.piece('o/r')!;
      const piece = answer(items, question);
      lists.push(question.list);
      for (const number of piece.numbers) seen.add(number);
      more = cursors.took('o/r', question, piece, T);
      if (lists.length !== restart) continue;
      const saved = JSON.parse(JSON.stringify(cursors.save())) as unknown;
      cursors = new IssueCursors();
      cursors.restore(saved);
    }
    expect(lists.filter((list) => list === 'newest')).toHaveLength(1);
    expect(seen.size).toBe(350);
  });

  it('leaves none out when others change, close or go between the pieces', () => {
    const items = [...tickets(250), ...tickets(150, 'closed').map((item) => ({ ...item, number: item.number + 500 }))];
    const gone: number[] = [];
    const { pieces, rows } = readAll(begin(), items, (piece) => {
      const now = T + piece * 1_000;
      // At the front, where a list by page number would shift.
      for (const index of [0, 1, 2]) Object.assign(items[index]!, { at: now });
      Object.assign(items[3 + piece]!, { state: 'closed', at: now });
      gone.push(...items.splice(20, 2).map(({ number }) => number));
    });
    const left = items.map(({ number }) => number);
    expect(left.filter((number) => !named(pieces).has(number))).toEqual([]);
    expect(rows.open.length + rows.closed.length).toBeGreaterThanOrEqual(left.length);
    expect(gone.length).toBeGreaterThan(4);
  });

  it('ends although more than a piece has the same moment, or the same second', () => {
    const same = tickets(150).map((item) => ({ ...item, at: Date.parse(OLD) + (item.number % 2) * 500 }));
    const items = [...same, { number: 900, state: 'open' as const, at: Date.parse(NEW) }];
    const { pieces } = readAll(begin(), items);
    expect(named(pieces).size).toBe(151);
    expect(pieces.length).toBeLessThan(7);
  });

  it('says of no ticket that it is gone when it needed pages of one moment: the border between them can move (PAN-7659)', () => {
    const items = tickets(150).map((item) => ({ ...item, at: Date.parse(OLD) }));
    const { pieces, ended } = readAll(begin(true), items, (piece) => { if (piece === 2) items[0]!.at = T; });
    const missed = items.find(({ number }) => !named(pieces).has(number))!;
    expect(missed.number).toBe(101);
    expect(ended.isGone(row('R-101', OLD))).toBe(false);
    // One of another moment is gone all the same (PAN-7666).
    expect(ended.isGone(row('R-900', NEW))).toBe(true);
    expect(ended.isGone(row('R-901', '2026-12-09T23:59:50Z'))).toBe(true);
  });

  /** So many tickets of one second, then 20 that changed a minute apart, and a deleted one. */
  const bulk = [99, 100, 101, 150, 200, 201, 250];
  const moved = [0, 1, 2, 60, 99, 100, 130];
  const ways = {
    change: (items: Item[], count: number) => { for (const item of items.slice(0, count)) item.at = T; },
    close: (items: Item[], count: number) => { for (const item of items.slice(0, count)) Object.assign(item, { state: 'closed', at: T }); },
    delete: (items: Item[], count: number) => { items.splice(0, count); },
  };
  it.each(Object.keys(ways) as Array<keyof typeof ways>)('says of no live ticket that it is gone, however far a border of pages moves when others %s (PAN-7666)', (way) => {
    const wrong: string[] = [];
    let deleted = 0;
    for (const count of bulk) for (const change of moved) for (const after of [1, 2, 3, 4]) for (const isRestarted of [false, true]) {
      if (change > count) continue;
      const items = [...tickets(count).map((item) => ({ ...item, at: Date.parse(OLD) })), ...tickets(20, 'open', Date.parse(OLD) + 60_000).map((item) => ({ ...item, number: item.number + 500 }))];
      let cursors = begin(true);
      let ended: EndedRead | null = null;
      for (let piece = 1; !ended; piece += 1) {
        const question = cursors.piece('o/r')!;
        const more = cursors.took('o/r', question, answer(items, question), T);
        if (typeof more === 'object') ended = more;
        if (piece === after) ways[way](items, change);
        if (isRestarted && !ended) {
          const next = new IssueCursors();
          next.restore(JSON.parse(JSON.stringify(cursors.save())));
          cursors = next;
        }
      }
      const live = items.filter((item) => item.at < T && ended!.isGone(row(`R-${item.number}`, seconds(item.at))));
      if (live.length > 0) wrong.push(`${count} of one second, ${change} ${way} after piece ${after}: ${live.map(({ number }) => number).join(', ')}`);
      if (ended.isGone(row('R-999', NEW))) deleted += 1;
    }
    expect(wrong).toEqual([]);
    // And it is no trick: a deleted one of another time is found nearly always.
    expect(deleted).toBeGreaterThan(100);
  });

  it.each(Object.keys(ways) as Array<keyof typeof ways>)('after a time without Overdeck, many tickets changed in one second and others %s while the list is read: none is taken as gone by its old time (PAN-7671)', (way) => {
    const wrong: string[] = [];
    for (const count of bulk) for (const change of moved) for (const after of [1, 2, 3, 4]) {
      if (change > count) continue;
      const items = tickets(count).map((item) => ({ ...item, at: Date.parse(NEW) }));
      const cursors = new IssueCursors();
      // It was last looked at before all of them changed.
      cursors.restore({ 'o/r': { since: OLD, fullAt: Date.parse(OLD), coveredAt: Date.parse(OLD) } });
      cursors.beginFullRead('o/r', { windowStart, now: T }, false);
      const { ended } = readAll(cursors, items, (piece) => { if (piece === after) ways[way](items, change); });
      const live = items.filter((item) => item.at < T && ended.isGone(row(`R-${item.number}`, OLD)));
      if (live.length > 0) wrong.push(`${count} of one second, ${change} ${way} after piece ${after}: ${live.map(({ number }) => number).join(', ')}`);
    }
    expect(wrong).toEqual([]);
  });

  it.each([['are known', T, true], ['were not answered', Date.parse(OLD), false]])('a slow read trusts the times of the rows when the changes beside it %s (PAN-7671)', (_how, coveredAt, isGone) => {
    // The last page of this second is empty, so nothing says where the span ends.
    const items = tickets(200).map((item) => ({ ...item, at: Date.parse(NEW) }));
    const cursors = new IssueCursors();
    cursors.restore({ 'o/r': { since: NEW, fullAt: Date.parse(OLD), coveredAt } });
    cursors.beginFullRead('o/r', { windowStart, now: T }, true);
    expect(readAll(cursors, items).ended.isGone(row('R-900', OLD))).toBe(isGone);
  });

  it('the same read finds a deleted one when it needed pages only of a time that Overdeck knows (PAN-7671)', () => {
    const items = [...tickets(150).map((item) => ({ ...item, at: Date.parse(OLD) })), ...tickets(20, 'open', Date.parse(NEW)).map((item) => ({ ...item, number: item.number + 500 }))];
    const cursors = new IssueCursors();
    cursors.restore({ 'o/r': { since: NEW, fullAt: Date.parse(NEW), coveredAt: T - 10 * 60_000 } });
    cursors.beginFullRead('o/r', { windowStart, now: T }, false);
    const { ended } = readAll(cursors, items);
    expect(ended.isGone(row('R-900', NEW))).toBe(true);
    // One that nobody ever looked at has times that nobody can trust.
    const first = new IssueCursors();
    first.beginFullRead('o/r', { windowStart, now: T }, false);
    expect(readAll(first, items).ended.isGone(row('R-900', NEW))).toBe(false);
  });

  it('spares every ticket when a version before this one saved that it had pages (PAN-7666)', () => {
    const cursors = new IssueCursors();
    cursors.restore({ 'o/r': { since: LAST, fullAt: T, coveredAt: T, reading: { list: 'closed', since: windowStart, page: 1, startedAt: T, windowStart, named: [], isSlow: true, hadPages: true } } });
    expect(readAll(cursors, []).ended.isGone(row('R-1', OLD))).toBe(false);
  });

  it('knows the pages of one moment also after a restart (PAN-7666)', () => {
    const items = [...tickets(150).map((item) => ({ ...item, at: Date.parse(OLD) })), ...tickets(130, 'open', Date.parse(NEW)).map((item) => ({ ...item, number: item.number + 500 }))];
    let cursors = begin(true);
    for (let piece = 0; piece < 4; piece += 1) {
      const question = cursors.piece('o/r')!;
      cursors.took('o/r', question, answer(items, question), T);
    }
    const after = new IssueCursors();
    after.restore(JSON.parse(JSON.stringify(cursors.save())));
    cursors = after;
    const { ended } = readAll(cursors, items);
    expect([ended.isGone(row('R-999', OLD)), ended.isGone(row('R-999', NEW))]).toEqual([false, true]);
  });

  it('goes on after a restart where it stopped', () => {
    const items = tickets(250);
    const before = begin();
    const question = before.piece('o/r')!;
    before.took('o/r', question, answer(items, question), T);
    const after = new IssueCursors();
    after.restore(JSON.parse(JSON.stringify(before.save())));
    expect(after.reading('o/r')).toBe('fast');
    expect(after.plan('o/r', known, at(T + 60_000))).toEqual(before.piece('o/r'));
    expect(after.piece('o/r')).toEqual({ list: 'newest', page: 1 });
    const { pieces, ended } = readAll(after, items);
    // The newest, the rest of the open ones from where it stopped, and the closed ones.
    expect(pieces.map(({ numbers }) => numbers[0])).toEqual([250, 100, 199, undefined]);
    // The first piece was named before the restart.
    expect(ended.isGone(row('R-5', seconds(items[4]!.at)))).toBe(false);
  });

  it('says what is gone: not named, and not changed since it began', () => {
    const { ended } = readAll(begin(true), tickets(3));
    expect(ended.isGone(row('R-2', OLD))).toBe(false);
    expect(ended.isGone(row('R-9', OLD))).toBe(true);
    // It was closed and opened again meanwhile. The clocks may differ.
    expect(ended.isGone(row('R-9', seconds(T - 60_000)))).toBe(false);
  });

  it('beside a slow read the questions for changes go on, and keep their own position', () => {
    const cursors = new IssueCursors();
    cursors.restore({ 'o/r': { since: LAST, fullAt: T - COMPLETE_FOR_MS, coveredAt: T } });
    cursors.beginFullRead('o/r', at(T), true);
    expect(cursors.reading('o/r')).toBe('slow');
    const changes = cursors.plan('o/r', known, at(T));
    expect(changes).toMatchObject({ list: 'all', since: LAST });
    cursors.took('o/r', changes, answer([{ number: 7, state: 'open', at: T + 5_000 }], changes), T + 6_000);
    readAll(cursors, tickets(3));
    expect(cursors.plan('o/r', known, at(T + 7_000))).toMatchObject({ list: 'all', since: seconds(T + 5_000) });
    expect(cursors.completeAt('o/r')).toBe(T);
  });

  it('many changes go in pieces too, and one that was not answered is asked again alone', () => {
    const cursors = new IssueCursors();
    cursors.restore({ 'o/r': { since: OLD, fullAt: T, coveredAt: T } });
    const items = tickets(250, 'open', Date.parse(OLD));
    const first = cursors.plan('o/r', known, at(T));
    expect(cursors.took('o/r', first, answer(items, first), T)).toBe(true);
    // The second one is refused, and the server starts again.
    const after = new IssueCursors();
    after.restore(JSON.parse(JSON.stringify(cursors.save())));
    const second = after.plan('o/r', known, at(T));
    expect(second.since).toBe(new Date(items[99]!.at - 1_000).toISOString());
    const pieces = [answer(items, second)];
    expect(after.took('o/r', second, pieces[0]!, T)).toBe(true);
    const third = after.plan('o/r', known, at(T));
    expect(after.took('o/r', third, answer(items, third), T)).toBe(false);
    expect(after.plan('o/r', known, at(T))).toMatchObject({ since: seconds(items[249]!.at), page: 1 });
  });

  it('has read a moment only when a read met it', () => {
    const cursors = new IssueCursors();
    expect(cursors.hasRead('o/r', OLD)).toBe(false);
    cursors.restore({ 'o/r': { since: NEW, fullAt: T, coveredAt: T } });
    expect([cursors.hasRead('o/r', NEW), cursors.hasRead('o/r', LAST)]).toEqual([true, false]);
    // In the middle of many changes of one moment nobody knows the rest.
    cursors.restore({ 'o/r': { since: NEW, page: 2, fullAt: T, coveredAt: T } });
    expect(cursors.hasRead('o/r', NEW)).toBe(false);
  });
});

describe('mergeIssueChanges', () => {
  it('moves issues between the lists, replaces changed rows, and ends the closed window', () => {
    const before = { open: [row('R-1', OLD), row('R-2', OLD)], closed: [row('R-3', OLD), row('R-4', OLD), row('R-5', '2026-11-30T00:00:00Z')] };
    const changed = { open: [row('R-3', NEW), row('R-6', NEW)], closed: [row('R-1', NEW)] };
    expect(mergeIssueChanges(before, changed, windowStart)).toEqual({
      open: [row('R-3', NEW), row('R-6', NEW), row('R-2', OLD)],
      closed: [row('R-1', NEW), row('R-4', OLD)],
    });
  });
});
