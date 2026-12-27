/** PAN-7177: a page that sends its mark gets what changed since, and never a list with a hole or a double row. */
import { describe, expect, it } from 'vitest';
import { applyListDelta } from '../../../frontend/src/lib/listDeltaFetch.js';
import { type ListDelta, createListDelta } from '../list-delta.js';

type Row = Record<string, unknown>;
const row = (name: string, over: Row = {}): Row => ({ name, title: name, totalCost: 1, pullRequest: { number: 1, checks: ['a'] }, ...over });
const list = () => ['a', 'b', 'c'].map((name) => row(name));

/** A page: it holds rows and a mark, as `listDeltaFetch.ts` does. */
function page() {
  let mark = 'new';
  let rows: Row[] = [];
  return {
    read(since: ReturnType<typeof createListDelta>, now: Row[]): ListDelta | null {
      const answer = since(now, mark);
      rows = answer.delta ? applyListDelta(rows as never, answer.delta as never, (each: Row) => String(each['name']))! as unknown as Row[] : now;
      mark = answer.mark!;
      return answer.delta;
    },
    rows: () => rows,
  };
}

describe('conversation list since a mark (PAN-7177)', () => {
  it('gives a new page the whole list, then only the rows that changed', () => {
    const since = createListDelta('name');
    const tab = page();
    expect(tab.read(since, list())).toBeNull();
    expect(tab.read(since, list())).toEqual({ changed: [] });
    const next = [row('a'), row('b', { totalCost: 2 }), row('c')];
    expect(tab.read(since, next)).toEqual({ changed: [next[1]] });
    expect(tab.rows()).toEqual(next);
  });

  it.each<[string, Row]>([
    ['a nested value', { pullRequest: { number: 1, checks: ['a', 'b'] } }],
    ['a field that appears', { pendingInputCount: 0 }],
    ['a field that goes away', { totalCost: undefined }],
    ['a value that becomes null', { pullRequest: null }],
  ])('sees %s', (_what, over) => {
    const since = createListDelta('name');
    const tab = page();
    tab.read(since, list());
    const next = [row('a', over), row('b'), row('c')];
    expect(tab.read(since, next)?.changed).toEqual([next[0]]);
  });

  it('sees a row that its owner changed in place', () => {
    const since = createListDelta('name');
    const tab = page();
    const rows = list();
    tab.read(since, rows);
    rows[0]!['title'] = 'renamed';
    expect(tab.read(since, rows)?.changed).toEqual([rows[0]]);
  });

  it('a change of only the quiet field sends nothing', () => {
    const since = createListDelta('name', 'run', 'seenAt');
    const first = since([row('a', { seenAt: 1 }), row('b')], 'new');
    expect(since([row('a', { seenAt: 2 }), row('b', { seenAt: 1 })], first.mark!)).toEqual({ mark: first.mark, delta: { changed: [] } });
    // Only the row's own field is quiet, not one of the same name deeper down.
    const nested = [row('a', { pullRequest: { seenAt: 1 } }), row('b')];
    expect(since(nested, first.mark!).delta).toEqual({ changed: [nested[0]] });
  });

  it('a list without a quiet field sends a row for every field', () => {
    const since = createListDelta('name');
    const { mark } = since([row('a', { machineLastSeenAt: 1 })], 'new');
    const next = [row('a', { machineLastSeenAt: 2 })];
    expect(since(next, mark!).delta).toEqual({ changed: next });
  });

  it('a row that changes elsewhere is sent with the newest value of the quiet field', () => {
    const since = createListDelta('name', 'run', 'seenAt');
    const { mark } = since([row('a', { seenAt: 1 })], 'new');
    since([row('a', { seenAt: 2 })], mark!);
    const next = [row('a', { seenAt: 3, title: 'renamed' })];
    expect(since(next, mark!).delta).toEqual({ changed: next });
    // A page that asks later for the same change gets the time of that moment.
    const later = [row('a', { seenAt: 4, title: 'renamed' })];
    expect(since(later, mark!).delta).toEqual({ changed: later });
  });

  it('follows rows that come, go and move', () => {
    const since = createListDelta('name');
    const tab = page();
    tab.read(since, list());
    for (const next of [[row('d'), ...list()], [row('c'), row('a'), row('d')], [row('d')], [], list()]) {
      tab.read(since, next);
      expect(tab.rows()).toEqual(next);
    }
  });

  it('serves tabs that read at different times from one state', () => {
    const since = createListDelta('name');
    const tabs = [page(), page(), page()];
    let now = list();
    for (const tab of tabs) tab.read(since, now);
    for (let step = 1; step <= 12; step += 1) {
      now = now.map((each, index) => (index === step % 3 ? { ...each, totalCost: step } : each));
      if (step % 4 === 0) now = [...now.slice(1), now[0]!];
      const tab = tabs[step % 3]!;
      tab.read(since, now);
      expect(tab.rows()).toEqual(now);
    }
    for (const tab of tabs) {
      tab.read(since, now);
      expect(tab.rows()).toEqual(now);
    }
  });

  it('gives the whole list after a restart of the server: nothing missing, nothing double', () => {
    const tab = page();
    const before = createListDelta('name');
    tab.read(before, list());
    tab.read(before, [row('a', { totalCost: 5 }), row('b'), row('c')]);

    const after = createListDelta('name');
    const other = page();
    other.read(after, list());
    other.read(after, [row('b'), row('c'), row('d')]);
    // The number in the mark is one that this run has used as well; only the run differs.
    const now = [row('c'), row('d'), row('e')];
    expect(tab.read(after, now)).toBeNull();
    expect(tab.rows()).toEqual(now);
    now[0] = row('c', { title: 'renamed' });
    expect(tab.read(after, now)).toEqual({ changed: [now[0]] });
    expect(tab.rows().map((each) => each['name'])).toEqual(['c', 'd', 'e']);
  });

  it.each(['', 'new', 'x', '-', 'run-', 'run-1x', 'run-99', 'run--1'])('gives the whole list for the mark %j', (mark) => {
    const since = createListDelta('name', 'run');
    since(list(), 'new');
    expect(since(list(), mark).delta).toBeNull();
  });

  it('gives the whole list and no mark when two rows have one name', () => {
    const since = createListDelta('name');
    expect(since([row('a'), row('a')], 'new')).toEqual({ mark: null, delta: null });
  });
});
