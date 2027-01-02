import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { placeRows, readPlaces, writePlaces, type GroupPlaces } from './listPlaces';

const group = (name: string, ...keys: string[]): GroupPlaces => ({ group: name, rows: keys.map((key) => ({ key })) });
const known = (groups: Record<string, string[]>) => Object.entries(groups).map(([name, keys]) => ({ group: name, keys }));

describe('placeRows', () => {
  it('keeps the groups, the rows and their order of the memory, also where a row is not known', () => {
    const kept = [group('building', 'A', 'B'), group('review', 'C'), group('backlog', 'D')];
    const { groups, changes } = placeRows(kept, known({ building: ['B'], review: [], backlog: ['D'] }), false);
    expect(groups).toBe(kept);
    expect(changes).toBe(0);
  });

  it('counts a known row that has no place and one whose place is in another group', () => {
    const kept = [group('building', 'A'), group('review', 'C')];
    const { groups, changes } = placeRows(kept, known({ building: ['A', 'C', 'NEW'], review: [] }), false);
    expect(groups).toBe(kept);
    expect(changes).toBe(2);
  });

  it('does not count a line that is no row', () => {
    const kept = [group('needs', ':empty'), group('merge', 'A')];
    expect(placeRows(kept, known({ needs: [':gap', 'Q'], merge: ['A', ':empty'] }), true)).toEqual({ groups: kept, changes: 1 });
  });

  it('gives all known rows their true places on a first visit', () => {
    expect(placeRows(null, known({ building: ['A'], review: [], ready: ['B'] }), true))
      .toEqual({ groups: [group('building', 'A'), group('ready', 'B')], changes: 0 });
  });

  it('lets a row join only below all others', () => {
    const kept = [group('review', 'C')];
    const { groups, changes } = placeRows(kept, known({ building: ['A'], review: ['D', 'C'], ready: ['E'] }), false);
    expect(groups).toEqual([group('review', 'C', 'D'), group('ready', 'E')]);
    expect(changes).toBe(1);
  });

  it('lets no row join when something stands below the last group', () => {
    const kept = [group('review', 'C')];
    expect(placeRows(kept, known({ building: [], review: ['C', 'D'], ready: ['E'] }), true)).toEqual({ groups: kept, changes: 2 });
  });

  it('leaves a row behind the "Show more" line, unless its place is in another group', () => {
    const kept = [group('needs', 'N'), { ...group('filed', 'A'), more: true }];
    expect(placeRows(kept, known({ needs: [], filed: ['A', 'B', 'N'] }), false)).toEqual({ groups: kept, changes: 1 });
  });
});

describe('the memory', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => vi.restoreAllMocks());

  it('gives back what was written, and nothing for another list', () => {
    const groups = [{ group: 'needs', rows: [{ key: 'A', height: 61.5 }], more: true }];
    writePlaces('home:*', groups);
    expect(readPlaces('home:*')).toEqual(groups);
    expect(readPlaces('home:other')).toBeNull();
  });

  it('keeps what a row said, and a place of an older version that has none of it (PAN-8573)', () => {
    const groups = [{ group: 'needs', rows: [{ key: 'decision:1', height: 61.5, title: 'Release today?', word: 'Needs you', issueId: 'A-1' }, { key: 'A-2' }] }];
    writePlaces('home:*', groups);
    expect(readPlaces('home:*')).toEqual(groups);
    expect(placeRows(readPlaces('home:*'), known({ needs: ['A-2'] }), true)).toEqual({ groups, changes: 0 });
  });

  it.each(['title', 'word', 'issueId'])('is none when the %s of a place is no text', (field) => {
    localStorage.setItem('overdeck.list-places', JSON.stringify([{ name: 'a', groups: [{ group: 'g', rows: [{ key: 'A', [field]: 7 }] }] }]));
    expect(readPlaces('a')).toBeNull();
  });

  it('counts as none when the list is more than 20 px wider or narrower', () => {
    writePlaces('home:*', [group('needs', 'A')], 900);
    expect(readPlaces('home:*', 920)).toEqual([group('needs', 'A')]);
    expect(readPlaces('home:*', 879)).toBeNull();
  });

  it('keeps the 8 lists used last', () => {
    for (let n = 1; n <= 8; n += 1) writePlaces(`list ${n}`, [group('g', String(n))]);
    writePlaces('list 1', [group('g', 'again')]);
    writePlaces('list 9', [group('g', '9')]);
    expect(readPlaces('list 1')).toEqual([group('g', 'again')]);
    expect(readPlaces('list 2')).toBeNull();
    expect(readPlaces('list 3')).not.toBeNull();
    expect(JSON.parse(localStorage.getItem('overdeck.list-places')!)).toHaveLength(8);
  });

  it.each(['{broken', '{}', 'null', '[null,{"name":"a"},{"name":"a","groups":[{"group":"g","rows":[{}]}]}]'])('is none when the stored text is %s', (text) => {
    localStorage.setItem('overdeck.list-places', text);
    expect(readPlaces('a')).toBeNull();
    writePlaces('a', [group('g', 'A')]);
    expect(readPlaces('a')).toEqual([group('g', 'A')]);
  });

  it('is none without a storage or with a full one', () => {
    const refuse = () => { throw new DOMException('no', 'QuotaExceededError'); };
    vi.stubGlobal('localStorage', { getItem: refuse, setItem: refuse });
    expect(() => writePlaces('a', [group('g', 'A')])).not.toThrow();
    expect(readPlaces('a')).toBeNull();
    vi.unstubAllGlobals();
  });
});
