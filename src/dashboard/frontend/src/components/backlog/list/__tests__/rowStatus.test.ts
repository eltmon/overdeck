import { describe, expect, it } from 'vitest';
import type { PickupFacts } from '../../pickupStatus';
import { BACKLOG_GROUPS, backlogRowStatus, type BacklogStatusInput } from '../rowStatus';

const BASE: PickupFacts = {
  ready: true, planned: true, parked: false, vetoed: false, blocksMain: false,
  inPipeline: false, released: true, objection: false, gate: 'auto', epic: false,
};

function input(facts: Partial<PickupFacts>, extra: Partial<Omit<BacklogStatusInput, 'facts'>> = {}): BacklogStatusInput {
  return { facts: { ...BASE, ...facts }, autoPickupBacklog: false, activeBookName: null, wait: null, ...extra };
}

describe('BACKLOG_GROUPS', () => {
  it('lists the six groups in pickup order', () => {
    expect(BACKLOG_GROUPS.map((g) => g.key)).toEqual(['next', 'waiting', 'queued', 'notReleased', 'needsPlan', 'held']);
    expect(BACKLOG_GROUPS.map((g) => g.label)).toEqual(['Starts next', 'Waiting', 'Queued', 'Not released', 'Needs a plan', 'Held']);
  });
});

describe('backlogRowStatus: one case per Status rules row', () => {
  it('rule 1: vetoed → Never start', () => {
    expect(backlogRowStatus(input({ vetoed: true }))).toEqual({
      group: 'held', status: { tone: 'wait', headline: 'Never start', rest: ': ruled out by hand' },
    });
  });

  it('rule 2: parked → Parked with Unpark', () => {
    expect(backlogRowStatus(input({ parked: true }))).toEqual({
      group: 'held', status: { tone: 'wait', headline: 'Parked', rest: ': skipped until you unpark it', action: 'unpark' },
    });
  });

  it('rule 3: objection → Your decision with Decide', () => {
    expect(backlogRowStatus(input({ objection: true }))).toEqual({
      group: 'held', status: { tone: 'need', headline: 'Your decision', rest: ': the planner objected to it', action: 'decide' },
    });
  });

  it('rule 4: epic → Epic', () => {
    expect(backlogRowStatus(input({ epic: true }))).toEqual({
      group: 'held', status: { tone: 'wait', headline: 'Epic', rest: ': its child issues are built instead' },
    });
  });

  it('rule 5: active-book member not planned and ready → Queued', () => {
    expect(backlogRowStatus(input({ ready: false }, { activeBookName: 'December intake' }))).toEqual({
      group: 'queued', status: { tone: 'wait', headline: 'Queued', rest: ': in order book December intake' },
    });
  });

  it('rule 6: not planned → Needs a plan with Plan and start…', () => {
    expect(backlogRowStatus(input({ planned: false }))).toEqual({
      group: 'needsPlan', status: { tone: 'wait', headline: 'Needs a plan', rest: ': nobody has planned it yet', action: 'plan' },
    });
  });

  it('rule 7: planned, ready, not released and no auto pickup → Not released with Start', () => {
    expect(backlogRowStatus(input({ released: false }))).toEqual({
      group: 'notReleased', status: { tone: 'need', headline: 'Not released', rest: ': nobody has told it to start', action: 'start' },
    });
  });

  const words: Record<string, string> = { 'PAN-7': 'being built now', 'PAN-8': 'next in line', 'PAN-9': 'stalled', 'PAN-12': 'in review', 'PAN-10': 'started, its conversation is waiting' };
  const wordsFor = (issueId: string) => words[issueId] ?? null;

  it('rule 8: blocked-by → Waiting for the first blocker, where it stands, and how many more', () => {
    expect(backlogRowStatus(input({}, { wordsFor, wait: { kind: 'blocked-by', blockers: ['PAN-12', 'PAN-13'] } }))).toEqual({
      group: 'waiting', status: { tone: 'wait', headline: 'Waiting for PAN-12', rest: ': in review, and 1 more' },
    });
    expect(backlogRowStatus(input({}, { wait: { kind: 'blocked-by', blockers: ['PAN-12'] } })).status.rest).toBe('');
  });

  it('rule 8: a parked blocker is named first and needs the operator', () => {
    const wait = { kind: 'blocked-by' as const, blockers: ['PAN-12', 'PAN-13'], stalled: [{ issue: 'PAN-13', state: 'parked' as const }] };
    expect(backlogRowStatus(input({}, { wordsFor, wait })).status).toEqual({ tone: 'need', headline: 'Waiting for PAN-13', rest: ': parked, and 1 more' });
  });

  it('rule 8: zone-busy → Waiting, in the words of where the holder stands', () => {
    const rest = (holder: string) => backlogRowStatus(input({}, { wordsFor, wait: { kind: 'zone-busy', zone: 'fe', zoneTitle: 'Frontend', holder } })).status;
    expect(rest('PAN-7')).toEqual({ tone: 'wait', headline: 'Waiting', rest: ': PAN-7 is working in Frontend' });
    expect(rest('PAN-8').rest).toBe(': PAN-8 goes first in Frontend');
    expect(rest('PAN-9').rest).toBe(': PAN-9 holds Frontend, stalled');
    expect(rest('PAN-10').rest).toBe(': PAN-10 holds Frontend, waiting');
  });

  it("rule 8: held by its order book's own rule → Queued", () => {
    expect(backlogRowStatus(input({}, { activeBookName: 'December', bookHeld: true }))).toEqual({
      group: 'queued', status: { tone: 'wait', headline: 'Queued', rest: ': its turn in order book December has not come' },
    });
  });

  it('rule 9: otherwise → Starts next', () => {
    expect(backlogRowStatus(input({}))).toEqual({
      group: 'next', status: { tone: 'wait', headline: 'Starts next', rest: ': first in line' },
    });
  });
});

describe('backlogRowStatus: rule order', () => {
  it('a planned, released issue without the ready label and auto pickup off is Not released with Start', () => {
    const result = backlogRowStatus(input({ ready: false, released: true }));
    expect(result.group).toBe('notReleased');
    expect(result.status.headline).toBe('Not released');
    expect(result.status.action).toBe('start');
  });

  it('auto pickup makes a planned, ready, unreleased issue Starts next', () => {
    expect(backlogRowStatus(input({ released: false }, { autoPickupBacklog: true })).group).toBe('next');
  });

  it('auto pickup does not release an issue without the ready label', () => {
    expect(backlogRowStatus(input({ ready: false, released: false }, { autoPickupBacklog: true })).group).toBe('notReleased');
  });

  it('a parked, unplanned issue is Parked', () => {
    expect(backlogRowStatus(input({ parked: true, planned: false })).status.headline).toBe('Parked');
  });

  it('a vetoed, parked issue is Never start', () => {
    expect(backlogRowStatus(input({ vetoed: true, parked: true })).status.headline).toBe('Never start');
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
