/** PAN-7682: which ticket list is read next, and which one waits. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setDeferred } from '../../../../lib/github-state/deferred.js';
import { NOTHING_RESTS, setResting } from '../../../../lib/projects/resting.js';
import type { DetailsRank } from '../room-for-rest.js';
import { TicketTurns } from '../ticket-turns.js';

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const NOW = Date.parse('2026-12-28T12:00:00Z');
const five = ['a', 'b', 'c', 'd', 'e'];

let ranks: Record<string, DetailsRank>;
let failures: Record<string, number>;
let free: number | null;
let turns: TicketTurns;
const waiting = () => five.filter((repository) => turns.waits(repository));
const pass = (ms: number) => vi.setSystemTime(Date.now() + ms);

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  [ranks, failures, free] = [{}, {}, 7];
  turns = new TicketTurns({ rankOf: (name) => ranks[name] ?? 'rest', freePlaces: () => free, failures: (name) => failures[name] ?? 0 });
  turns.tell(five);
});
afterEach(() => {
  setResting(NOTHING_RESTS, 0);
  vi.useRealTimers();
});

describe('who waits', () => {
  it('each of the rest while fewer than 8 places are free, and nobody without a limit', () => {
    expect(waiting()).toEqual(five);
    for (free of [8, null]) expect(waiting()).toEqual([]);
  });

  it('each of the rest while fewer than 10 are free and repositories wait for their first turn (PAN-7683)', () => {
    setDeferred(['o/x'], MINUTE);
    free = 9;
    expect(waiting()).toEqual(five);
    free = 10;
    expect(waiting()).toEqual([]);
    setDeferred([], 0);
  });

  it('not one of an open project, of one with work, or one that was read before', () => {
    ranks = { a: 'open', b: 'work' };
    expect(waiting()).toEqual(['c', 'd', 'e']);
    turns.tell(['a', 'b', 'c', 'd']);
    expect(waiting()).toEqual(['c', 'd']);
  });

  it('nobody with 3 cold lists; one that is asleep does not count', () => {
    turns.tell(['a', 'b', 'c']);
    expect([turns.isFew(), waiting()]).toEqual([true, []]);
    turns.tell(['a', 'b', 'c', 'd']);
    expect(turns.isFew()).toBe(false);
    setResting({ projects: [], repositories: ['D'], linear: false }, MINUTE);
    expect([turns.isFew(), waiting()]).toEqual([true, []]);
  });

  it('one goes after 5 minutes without a turn', () => {
    pass(5 * MINUTE - SECOND);
    expect(waiting()).toEqual(five);
    pass(SECOND);
    expect(waiting()).toEqual([]);
    turns.began('a');
    expect(waiting()).toEqual(five);
  });

  it('it is looked again 10 seconds after the last look, also when the clock was set back', async () => {
    await turns.look(five);
    pass(4 * SECOND);
    expect(turns.nextLookAt()).toBe(NOW + 10 * SECOND);
    pass(-MINUTE);
    expect(turns.nextLookAt() - Date.now()).toBe(10 * SECOND);
  });
});

describe('which one is next', () => {
  const order = (due: string[]) => {
    const names: string[] = [];
    for (let left = due; left.length > 0; left = left.filter((name) => name !== names.at(-1))) names.push(turns.best(left));
    return names.join('');
  };

  it('open, then work and what was read before, then the rest, each in the order of the registry', () => {
    ranks = { e: 'open', c: 'work' };
    expect(order(['a', 'b', 'c', 'known', 'd', 'e'])).toBe('ecknownabd');
  });

  it('within a rank the one that failed the least', () => {
    failures = { a: 2, b: 1, e: 9 };
    ranks = { e: 'open' };
    expect(order(five)).toBe('ecdba');
  });

  it('a list that needs many turns lets the others have theirs in between', () => {
    turns.began('a');
    expect(order(five)).toBe('bcdea');
    for (const name of five) turns.began(name);
    expect(order(five)).toBe('bcdea');
    turns.began('b');
    expect(order(five)).toBe('cdeab');
  });
});
