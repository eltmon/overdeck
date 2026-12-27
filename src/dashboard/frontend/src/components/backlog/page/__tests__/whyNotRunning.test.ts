import { describe, expect, it } from 'vitest';
import type { SequenceNode, SequenceResponse } from '../../sequence';
import { buildBacklogIndex } from '../backlogIndex';
import { whyNotRunning, type WhyInput } from '../whyNotRunning';
import { child, inZones, needs, node, ZONES } from './fixture';

const BUSY = { inUse: 10, free: 0 };
function why(nodes: SequenceNode[], edges: SequenceResponse['edges'], input: Partial<WhyInput>, words: Record<string, string> = {}) {
  return whyNotRunning({
    issueId: 'A-1', index: buildBacklogIndex({ nodes, edges, zones: ZONES }), group: 'waiting', lane: null, bookName: null, slots: BUSY, position: null,
    wordsFor: (issueId) => words[issueId] ?? null, ...input,
  });
}

describe('whyNotRunning', () => {
  it('names each blocker and where it stands, the parked one first', () => {
    const nodes = [node('A-1', { blockers: ['A-2', 'A-3'] }), node('A-2'), node('A-3', { state: { parked: true } })];
    expect(why(nodes, [needs('A-2', 'A-1'), needs('A-3', 'A-1')], {}, { 'A-2': 'being built now', 'A-3': 'parked' })).toEqual([
      'A-3 must land first. It is parked.',
      'A-2 must land first. It is being built now.',
    ]);
  });

  it('says when the whole epic waits', () => {
    const nodes = [node('A-1', { blockers: ['A-2'] }), node('A-2'), node('A-9', { isEpic: true })];
    expect(why(nodes, [child('A-9', 'A-1'), needs('A-2', 'A-9')], {}, { 'A-2': 'in review' })).toEqual(['A-2 must land first, because all of A-9 waits for it. It is in review.']);
  });

  it('names the holder of the code area, once, in the words of where it stands', () => {
    const held = (holder: string) => [node('A-1', { ...inZones('map'), heldZones: [{ zone: 'map', holder }] }), node('A-2')];
    expect(why(held('A-2'), [], {}, { 'A-2': 'being built now' })).toEqual(['A-2 is working in Area map. This one can start when A-2 lands.']);
    expect(why(held('A-2'), [], {}, { 'A-2': 'next in line' })).toEqual(['A-2 is ahead of it in Area map. Only one issue works in a code area at a time.']);
    expect(why(held('A-2'), [], {}, { 'A-2': 'stalled' })).toEqual(['A-2 is stalled but still holds Area map. This one can start when A-2 lands.']);
    expect(why(held('A-2'), [], {}, { 'A-2': 'started, its conversation is waiting' })).toEqual(['A-2 is waiting but still holds Area map. This one can start when A-2 lands.']);
    const both = [node('A-1', { blockers: ['A-2'], heldZones: [{ zone: 'map', holder: 'A-2' }] }), node('A-2')];
    expect(why(both, [needs('A-2', 'A-1')], {})).toEqual(['A-2 must land first.']);
  });

  it('says the place in line and that every slot is busy', () => {
    expect(why([node('A-1')], [], { group: 'next', position: 1 })).toEqual(['Nothing holds it back. All 10 agent slots are in use, and it is the first to start when one opens.']);
    expect(why([node('A-1')], [], { group: 'next', position: 3 })[0]).toContain('number 3 to start');
    expect(why([node('A-1')], [], { group: 'next', position: 1, slots: { inUse: 2, free: 3 } })).toEqual(['Nothing holds it back. It starts when the Flywheel looks again.']);
  });

  it('does not promise a start when the issues ahead take the free slots', () => {
    expect(why([node('A-1')], [], { group: 'next', position: 2, slots: { inUse: 9, free: 1 } })).toEqual(['Nothing holds it back. It is number 2 to start, and the issues ahead of it take the free agent slots first.']);
  });

  it('gives the operator\'s gate first, then what it waits for after that', () => {
    const nodes = [node('A-1', { blockers: ['A-2'], state: { released: false } }), node('A-2')];
    expect(why(nodes, [needs('A-2', 'A-1')], { group: 'notReleased' })).toEqual([
      'It has a plan, but nobody has released it. It starts by itself only after you release it.',
      'After that it still waits: A-2 must land first.',
    ]);
    expect(why([node('A-1')], [], { group: 'needsPlan' })).toEqual(['It has no plan yet, and an issue without a plan never starts by itself.']);
    expect(why([node('A-1', { state: { planned: true } })], [], { group: 'queued', bookName: 'December' })).toEqual(['It is in the active order book, December, and its turn has not come.']);
    expect(why([node('A-1', { state: { vetoed: true } })], [], { group: 'held' })).toEqual(['You ruled it out. It never starts.']);
  });

  it('speaks of the lane for an issue in flight', () => {
    expect(why([node('A-1')], [], { group: null, lane: 'unchecked' })).toEqual(['It was in progress before the server started. The server has not checked yet whether it still is.']);
    expect(why([node('A-1')], [], { group: null, lane: 'unattended' })).toEqual(['It was started, but no agent is working on it. It still holds its code area.']);
    expect(why([node('A-1')], [], { group: null, lane: 'conversation' })).toEqual(['It is running. A conversation is building it.']);
    expect(why([node('A-1')], [], { group: null, lane: 'waiting' })).toEqual(['It was started. Its conversation waits or works on something else. It still holds its code area.']);
    expect(why([node('A-1')], [], { group: null, lane: 'stalled' })).toEqual(['It was started, but no agent is working on it. It still holds its code area.']);
  });
});
