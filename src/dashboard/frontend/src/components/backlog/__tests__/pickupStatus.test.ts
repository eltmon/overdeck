import { describe, expect, it } from 'vitest';
import { pickupStageFor, pickupStatusKey, waitSentence, type PickupFacts, type PickupStage } from '../pickupStatus';

function facts(overrides: Partial<PickupFacts> = {}): PickupFacts {
  return {
    ready: true, planned: true, parked: false, vetoed: false, blocksMain: false,
    inPipeline: false, released: true, objection: false, gate: 'auto',
    ...overrides,
  };
}

describe('pickupStageFor', () => {
  it.each<[string | undefined, PickupStage]>([
    ['backlog', 'open'], ['parked', 'open'], ['planned', 'open'], [undefined, 'open'],
    ['working', 'picked-up'], ['in-review', 'picked-up'], ['changes-requested', 'picked-up'], ['ready', 'picked-up'],
    ['merged', 'finished'], ['closed', 'finished'],
  ])('%s -> %s', (derived, stage) => {
    expect(pickupStageFor(derived)).toBe(stage);
  });
});

// PAN-6327 D-2: first match wins. Each row also has what the rows after it look for.
describe('pickupStatusKey', () => {
  it.each<[string, Partial<PickupFacts>]>([
    ['vetoed', { vetoed: true, parked: true, objection: true, ready: false }],
    ['parked', { parked: true, objection: true, ready: false }],
    ['objection', { objection: true, epic: true, planned: false }],
    ['notready', { epic: true }],
    ['notready', { ready: false, planned: false }],
    ['needsplan', { planned: false, released: false }],
    ['needsrelease', { released: false }],
    ['pickable', {}],
    // A workspace folder does not make an issue picked up (D-14).
    ['pickable', { inPipeline: true }],
  ])('%s: %j', (key, over) => {
    expect(pickupStatusKey(facts(over))).toBe(key);
  });

  it('counts as released with auto-pickup, and in the active order book', () => {
    expect(pickupStatusKey(facts({ released: false }), { autoPickupBacklog: true })).toBe('pickable');
    expect(pickupStatusKey(facts({ released: false }), { activeBookMember: true })).toBe('pickable');
    expect(pickupStatusKey(facts({ released: false }), { autoPickupBacklog: false, activeBookMember: false })).toBe('needsrelease');
  });
});

describe('waitSentence (PAN-8032)', () => {
  const wordFor = (issueId: string) => ({ 'PAN-2': 'Building' }[issueId] ?? null);

  it('names each blocker with its word', () => {
    expect(waitSentence({ kind: 'blocked-by', blockers: ['PAN-2'] }, wordFor)).toBe('It waits for PAN-2 (Building).');
    expect(waitSentence({ kind: 'blocked-by', blockers: ['PAN-2', 'PAN-3'] }, wordFor)).toBe('It waits for PAN-2 (Building) and PAN-3.');
  });

  it('says how far a merged blocker is, and still that it is parked (PAN-8314)', () => {
    const landings = { 'PAN-2': { state: 'main-checking' as const }, 'PAN-3': { state: 'main-red' as const } };
    expect(waitSentence({ kind: 'blocked-by', blockers: ['PAN-2', 'PAN-3'], stalled: [{ issue: 'PAN-3', state: 'parked' }], landings }, wordFor))
      .toBe('It waits for PAN-2 (merged, main is being checked) and PAN-3 (parked).');
  });

  it('gives the title too, when it is asked for', () => {
    expect(waitSentence({ kind: 'blocked-by', blockers: ['PAN-2'] }, wordFor, () => 'New map')).toBe('It waits for PAN-2, New map (Building).');
  });

  it('says when a blocker is parked or ruled out', () => {
    const stalled = [{ issue: 'PAN-2', state: 'parked' as const }, { issue: 'PAN-3', state: 'vetoed' as const }];
    expect(waitSentence({ kind: 'blocked-by', blockers: ['PAN-2', 'PAN-3', 'PAN-4'], stalled }, wordFor)).toBe('It waits for PAN-2 (parked), PAN-3 (ruled out) and PAN-4.');
  });

  it('names the code area that another issue has', () => {
    expect(waitSentence({ kind: 'zone-busy', zone: 'map', zoneTitle: 'Map drawing', holder: 'PAN-2' }, wordFor)).toBe('It waits for PAN-2 (Building), which comes first in Map drawing.');
  });
});
