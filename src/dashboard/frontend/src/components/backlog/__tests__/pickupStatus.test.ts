import { describe, expect, it } from 'vitest';
import { pickupStatus, waitSentence, type PickupFacts } from '../pickupStatus';

// PAN-6327 D-2: one test per row of the pickup status table, first match wins.

function facts(overrides: Partial<PickupFacts> = {}): PickupFacts {
  return {
    ready: true, planned: true, parked: false, vetoed: false, blocksMain: false,
    inPipeline: false, released: true, objection: false, gate: 'auto',
    ...overrides,
  };
}

describe('pickupStatus', () => {
  it('row 1: Merged', () => {
    expect(pickupStatus(facts({ vetoed: true }), { stage: 'finished' })).toEqual({
      key: 'done', label: 'Merged', tone: 'outcome', verdict: 'Merged. There is nothing left to pick up.',
    });
  });

  it('row 2: In flight', () => {
    expect(pickupStatus(facts({ ready: false, vetoed: true }), { stage: 'picked-up' })).toEqual({
      key: 'flight', label: 'In flight', tone: 'machine', verdict: 'Picked up. An agent has it.',
    });
  });

  it('row 3: Vetoed', () => {
    expect(pickupStatus(facts({ vetoed: true, gate: 'vetoed' }))).toEqual({
      key: 'vetoed', label: 'Vetoed', tone: 'bad', verdict: 'Vetoed. The Flywheel never plans or starts it.',
    });
  });

  it('row 4: Parked', () => {
    expect(pickupStatus(facts({ parked: true }))).toEqual({
      key: 'parked', label: 'Parked', tone: 'human', verdict: 'Parked. The Flywheel skips it until you unpark it.',
    });
  });

  it('row 5: Objection', () => {
    expect(pickupStatus(facts({ objection: true, planned: false }))).toEqual({
      key: 'objection', label: 'Objection', tone: 'human', verdict: 'Held. The planner objected and waits for your decision.',
    });
  });

  it('row 6: Not ready', () => {
    expect(pickupStatus(facts({ ready: false }))).toEqual({
      key: 'notready', label: 'Not ready', tone: 'rest', verdict: 'The Flywheel will not pick this up: it is not marked ready.',
    });
  });

  it('row 7: Needs plan', () => {
    expect(pickupStatus(facts({ planned: false, released: false }))).toEqual({
      key: 'needsplan', label: 'Needs plan', tone: 'rest', verdict: 'Not pickable yet: it has no plan.',
    });
  });

  it('row 8: Needs release', () => {
    expect(pickupStatus(facts({ released: false }))).toEqual({
      key: 'needsrelease', label: 'Needs release', tone: 'human', verdict: 'Not pickable yet: the plan waits for your release.',
    });
  });

  it('row 9: Pickable, first', () => {
    expect(pickupStatus(facts({ gate: 'promote' }), { rank: 4 })).toEqual({
      key: 'pickable', label: 'Pickable, first', tone: 'outcome', verdict: 'The Flywheel picks it up first, ahead of its rank.',
    });
  });

  it('row 10: Pickable', () => {
    expect(pickupStatus(facts(), { rank: 6 })).toEqual({
      key: 'pickable', label: 'Pickable', tone: 'outcome', verdict: 'The Flywheel picks it up in its turn. It is rank 6 in the queue.',
    });
  });

  it('pickable without a rank says the sequencer has not ranked it', () => {
    expect(pickupStatus(facts(), { rank: null }).verdict).toBe('The Flywheel picks it up once the sequencer has ranked it.');
    expect(pickupStatus(facts()).verdict).toBe('The Flywheel picks it up once the sequencer has ranked it.');
  });

  it('auto-pickup counts as released', () => {
    expect(pickupStatus(facts({ released: false }), { autoPickupBacklog: true }).key).toBe('pickable');
  });

  it('active order-book membership counts as released', () => {
    expect(pickupStatus(facts({ released: false }), { activeBookMember: true }).key).toBe('pickable');
  });

  it('vetoed wins over parked, parked wins over objection', () => {
    expect(pickupStatus(facts({ vetoed: true, parked: true, objection: true })).key).toBe('vetoed');
    expect(pickupStatus(facts({ parked: true, objection: true })).key).toBe('parked');
  });

  it('an epic is not pickable', () => {
    expect(pickupStatus(facts({ epic: true }), { rank: 1 })).toEqual({
      key: 'notready', label: 'Epic', tone: 'rest', verdict: 'An epic is a container. The Flywheel picks up its child issues.',
    });
  });

  it('a planned issue whose workspace exists still needs release in the open stage', () => {
    // inPipeline only says a workspace folder exists; the stage comes from the derived state (D-14).
    expect(pickupStatus(facts({ inPipeline: true, released: false }), { stage: 'open' }).key).toBe('needsrelease');
    expect(pickupStatus(facts({ inPipeline: true, released: false })).key).toBe('needsrelease');
  });
});

describe('pickupStatus with a pickup constraint (PAN-6395)', () => {
  it('shows a hard dependency as Waiting for the blocker', () => {
    expect(pickupStatus(facts(), { constraint: { kind: 'blocked-by', blockers: ['PAN-A'] } })).toEqual({
      key: 'blocked', label: 'Waiting for PAN-A', tone: 'rest', verdict: 'Not startable yet: PAN-A must land first.',
    });
  });

  it('names a parked blocker in the verdict', () => {
    const status = pickupStatus(facts(), { constraint: { kind: 'blocked-by', blockers: ['PAN-A', 'PAN-B'], stalled: [{ issue: 'PAN-A', state: 'parked' }] } });
    expect(status.label).toBe('Waiting for PAN-A, PAN-B');
    expect(status.verdict).toBe('Not startable yet: PAN-A and PAN-B must land first, and PAN-A is parked.');
  });

  it('shows a busy zone as Waiting: same area', () => {
    expect(pickupStatus(facts(), { constraint: { kind: 'zone-busy', zone: 'backlog', zoneTitle: 'Backlog pickup', holder: 'PAN-H' } })).toEqual({
      key: 'zonebusy', label: 'Waiting: same area', tone: 'rest',
      verdict: 'Not startable yet: PAN-H is working in Backlog pickup. It starts when PAN-H lands.',
    });
  });

  it('keeps a vetoed issue vetoed whatever its constraint', () => {
    expect(pickupStatus(facts({ vetoed: true }), { constraint: { kind: 'blocked-by', blockers: ['PAN-A'] } }).key).toBe('vetoed');
  });
});

describe('waitSentence (PAN-8032)', () => {
  const wordFor = (issueId: string) => ({ 'PAN-2': 'Building' }[issueId] ?? null);

  it('names each blocker with its word', () => {
    expect(waitSentence({ kind: 'blocked-by', blockers: ['PAN-2'] }, wordFor)).toBe('It waits for PAN-2 (Building).');
    expect(waitSentence({ kind: 'blocked-by', blockers: ['PAN-2', 'PAN-3'] }, wordFor)).toBe('It waits for PAN-2 (Building) and PAN-3.');
  });

  it('says when a blocker is parked or ruled out', () => {
    const stalled = [{ issue: 'PAN-2', state: 'parked' as const }, { issue: 'PAN-3', state: 'vetoed' as const }];
    expect(waitSentence({ kind: 'blocked-by', blockers: ['PAN-2', 'PAN-3', 'PAN-4'], stalled }, wordFor)).toBe('It waits for PAN-2 (parked), PAN-3 (ruled out) and PAN-4.');
  });

  it('names the code area that another issue has', () => {
    expect(waitSentence({ kind: 'zone-busy', zone: 'map', zoneTitle: 'Map drawing', holder: 'PAN-2' }, wordFor)).toBe('It waits for PAN-2 (Building), which comes first in Map drawing.');
  });
});
