import { describe, expect, it } from 'vitest';
import type { PickupFacts } from '../../pickupStatus';
import { BACKLOG_GROUPS, backlogRowStatus, type BacklogStatusInput } from '../rowStatus';

/** The word of the issue comes in; the rules only say what follows it (PAN-8028). */
const WORD = 'Planned, not started';

const BASE: PickupFacts = {
  ready: true, planned: true, parked: false, vetoed: false, blocksMain: false,
  inPipeline: false, released: true, objection: false, gate: 'auto', epic: false,
};

function input(facts: Partial<PickupFacts>, extra: Partial<Omit<BacklogStatusInput, 'facts'>> = {}): BacklogStatusInput {
  return { facts: { ...BASE, ...facts }, words: { text: WORD }, autoPickupBacklog: false, activeBookName: null, wait: null, ...extra };
}

describe('BACKLOG_GROUPS', () => {
  it('lists the six groups in pickup order', () => {
    expect(BACKLOG_GROUPS.map((g) => g.key)).toEqual(['next', 'waiting', 'queued', 'notReleased', 'needsPlan', 'held']);
    expect(BACKLOG_GROUPS.map((g) => g.label)).toEqual(['Starts next', 'Waiting', 'Queued', 'Not released', 'Needs a plan', 'Held']);
  });
});

describe('backlogRowStatus: one case per Status rules row', () => {
  it('rule 1: vetoed → ruled out', () => {
    expect(backlogRowStatus(input({ vetoed: true }))).toEqual({
      group: 'held', status: { tone: 'wait', headline: WORD, rest: ': ruled out by hand' },
    });
  });

  it('rule 2: parked → skipped, with Unpark', () => {
    expect(backlogRowStatus(input({ parked: true }))).toEqual({
      group: 'held', status: { tone: 'wait', headline: WORD, rest: ': skipped until you unpark it', action: 'unpark' },
    });
  });

  it('rule 3: objection → you decide, with Decide', () => {
    expect(backlogRowStatus(input({ objection: true }))).toEqual({
      group: 'held', status: { tone: 'need', headline: WORD, rest: ': the planner objected, you decide', action: 'decide' },
    });
  });

  it('rule 4: epic → Epic', () => {
    expect(backlogRowStatus(input({ epic: true }))).toEqual({
      group: 'held', status: { tone: 'wait', headline: WORD, rest: ': an epic, its child issues are built instead' },
    });
  });

  it('rule 5: active-book member not planned and ready → Queued', () => {
    expect(backlogRowStatus(input({ ready: false }, { activeBookName: 'December intake' }))).toEqual({
      group: 'queued', status: { tone: 'wait', headline: WORD, rest: ': in order book December intake' },
    });
  });

  it('rule 6: not planned → Needs a plan with Plan and start…', () => {
    expect(backlogRowStatus(input({ planned: false }))).toEqual({
      group: 'needsPlan', status: { tone: 'wait', headline: WORD, rest: ': nobody has planned it yet', action: 'plan' },
    });
  });

  it('rule 7: planned, ready, not released and no auto pickup → Not released with Start', () => {
    expect(backlogRowStatus(input({ released: false }))).toEqual({
      group: 'notReleased', status: { tone: 'need', headline: WORD, rest: ': not released, nobody has told it to start', action: 'start' },
    });
  });

  const words: Record<string, string> = { 'PAN-7': 'Building', 'PAN-12': 'In review', 'PAN-13': 'Parked' };
  const wordsFor = (issueId: string) => words[issueId] ?? null;

  it('rule 8: blocked-by → waits for the first blocker, its word, and how many more', () => {
    expect(backlogRowStatus(input({}, { wordsFor, wait: { kind: 'blocked-by', blockers: ['PAN-12'] } }))).toEqual({
      group: 'waiting', status: { tone: 'wait', headline: WORD, rest: ': waits for PAN-12 (In review)', waits: true },
    });
    expect(backlogRowStatus(input({}, { wordsFor, wait: { kind: 'blocked-by', blockers: ['PAN-12', 'PAN-13'] } })).status.rest).toBe(': waits for PAN-12 (In review), and 1 more');
    expect(backlogRowStatus(input({}, { wait: { kind: 'blocked-by', blockers: ['PAN-12'] } })).status.rest).toBe(': waits for PAN-12');
  });

  it.each([['parked', 'Parked'], ['vetoed', 'ruled out']] as const)('rule 8: a %s blocker is named first and needs the operator', (state, word) => {
    const wait = { kind: 'blocked-by' as const, blockers: ['PAN-12', 'PAN-13'], stalled: [{ issue: 'PAN-13', state }] };
    expect(backlogRowStatus(input({}, { wordsFor, wait })).status).toEqual({ tone: 'need', headline: WORD, rest: `: waits for PAN-13 (${word}), and 1 more`, waits: true });
  });

  it('rule 8: a merged blocker shows how far it is, not its own word (PAN-8314)', () => {
    const wait = (stalled?: Array<{ issue: string; state: 'parked' | 'vetoed' }>) => ({ kind: 'blocked-by' as const, blockers: ['PAN-13'], stalled, landings: { 'PAN-13': { state: 'main-red' as const } } });
    expect(backlogRowStatus(input({}, { wordsFor, wait: wait() })).status.rest).toBe(': waits for PAN-13 (merged, main is red)');
    expect(backlogRowStatus(input({}, { wordsFor, wait: wait([{ issue: 'PAN-13', state: 'parked' }]) })).status.rest).toBe(': waits for PAN-13 (Parked)');
    expect(backlogRowStatus(input({}, { wordsFor, wait: wait([{ issue: 'PAN-13', state: 'vetoed' }]) })).status.rest).toBe(': waits for PAN-13 (ruled out)');
  });

  it('rule 8: zone-busy → the holder comes first, with its word', () => {
    const wait = (holder: string) => ({ kind: 'zone-busy' as const, zone: 'fe', zoneTitle: 'Frontend', holder });
    expect(backlogRowStatus(input({}, { wordsFor, wait: wait('PAN-7') })).status).toEqual({ tone: 'wait', headline: WORD, rest: ': PAN-7 comes first in Frontend (Building)', waits: true });
    expect(backlogRowStatus(input({}, { wordsFor, wait: wait('PAN-99') })).status.rest).toBe(': PAN-99 comes first in Frontend');
  });

  it('carries the moment since when the word holds', () => {
    expect(backlogRowStatus(input({}, { words: { text: 'Planning', since: null } })).status).toEqual({ tone: 'wait', headline: 'Planning', rest: ': first in line', since: null });
  });

  it("rule 8: held by its order book's own rule → Queued", () => {
    expect(backlogRowStatus(input({}, { activeBookName: 'December', bookHeld: true }))).toEqual({
      group: 'queued', status: { tone: 'wait', headline: WORD, rest: ': its turn in order book December has not come' },
    });
  });

  it('rule 9: otherwise → Starts next', () => {
    expect(backlogRowStatus(input({}))).toEqual({
      group: 'next', status: { tone: 'wait', headline: WORD, rest: ': first in line' },
    });
  });
});

describe('backlogRowStatus: rule order', () => {
  it('a planned, released issue without the ready label and auto pickup off is Not released with Start', () => {
    const result = backlogRowStatus(input({ ready: false, released: true }));
    expect(result.group).toBe('notReleased');
    expect(result.status.rest).toBe(': not released, nobody has told it to start');
    expect(result.status.action).toBe('start');
  });

  it('auto pickup makes a planned, ready, unreleased issue Starts next', () => {
    expect(backlogRowStatus(input({ released: false }, { autoPickupBacklog: true })).group).toBe('next');
  });

  it('auto pickup does not release an issue without the ready label', () => {
    expect(backlogRowStatus(input({ ready: false, released: false }, { autoPickupBacklog: true })).group).toBe('notReleased');
  });

  it('a parked, unplanned issue is skipped', () => {
    expect(backlogRowStatus(input({ parked: true, planned: false })).status.rest).toBe(': skipped until you unpark it');
  });

  it('a vetoed, parked issue is ruled out', () => {
    expect(backlogRowStatus(input({ vetoed: true, parked: true })).status.rest).toBe(': ruled out by hand');
  });

  it('an unplanned member of the active book is Queued in that book', () => {
    const result = backlogRowStatus(input({ planned: false }, { activeBookName: 'Phone fixes' }));
    expect(result.group).toBe('queued');
    expect(result.status.rest).toBe(': in order book Phone fixes');
  });

  it('a planned, ready member of the active book is Starts next even when not released', () => {
    expect(backlogRowStatus(input({ released: false }, { activeBookName: 'Phone fixes' })).group).toBe('next');
  });
});

describe('backlogRowStatus: Starts next position', () => {
  it('position 1 is first in line', () => {
    expect(backlogRowStatus(input({}), 1).status.rest).toBe(': first in line');
  });

  it('position 3 is number 3 in line', () => {
    expect(backlogRowStatus(input({}), 3).status.rest).toBe(': number 3 in line');
  });
});
