import { describe, expect, it } from 'vitest';
import type { SequenceNode, SequenceResponse } from '../../sequence';
import { buildBacklogIndex } from '../backlogIndex';
import { whyNotRunning, type WhyInput } from '../whyNotRunning';
import { child, inZones, needs, node, ZONES } from './fixture';

const BUSY = { inUse: 10, free: 0 };
function why(nodes: SequenceNode[], edges: SequenceResponse['edges'], input: Partial<WhyInput>, words: Record<string, string> = {}) {
  return whyNotRunning({
    issueId: 'A-1', index: buildBacklogIndex({ nodes, edges, zones: ZONES }), group: 'waiting', words: { headline: 'Planned, not started', sentence: 'The plan is ready. No agent works on it.' }, bookName: null, slots: BUSY, position: null,
    wordsFor: (issueId) => words[issueId] ?? null, ...input,
  });
}

describe('whyNotRunning', () => {
  it('names each blocker with its word, the parked one first', () => {
    const nodes = [node('A-1', { blockers: ['A-2', 'A-3'] }), node('A-2'), node('A-3', { state: { parked: true } })];
    expect(why(nodes, [needs('A-2', 'A-1'), needs('A-3', 'A-1')], {}, { 'A-2': 'Building', 'A-3': 'Parked' })).toEqual([
      'A-3 (Parked) must land first.',
      'A-2 (Building) must land first.',
    ]);
  });

  it('says how far a merged blocker is, and still that it is parked (PAN-8314)', () => {
    const nodes = (state = {}) => [node('A-1', { blockers: ['A-2'], landings: { 'A-2': { state: 'main-checking' } } }), node('A-2', { state })];
    const words = { 'A-2': 'Parked' };
    expect(why(nodes(), [needs('A-2', 'A-1')], {}, words)).toEqual(['A-2 (merged, main is being checked) must land first.']);
    expect(why(nodes({ parked: true }), [needs('A-2', 'A-1')], {}, words)).toEqual(['A-2 (Parked) must land first.']);
  });

  it('says once that the work before it was taken back, also of an issue in flight (PAN-8314)', () => {
    const own = node('A-1', { blockers: ['A-2'], landings: { 'A-2': { state: 'taken-back' } }, takenBack: ['A-2', 'A-3'] });
    const note = (id: string) => `${id}, which came before it, was taken back.`;
    expect(why([own, node('A-2'), node('A-3')], [needs('A-2', 'A-1')], {})).toEqual(['A-2 (taken back) must land first.', note('A-3')]);
    expect(why([own, node('A-2'), node('A-3')], [needs('A-2', 'A-1')], { group: null }).slice(-2)).toEqual([note('A-2'), note('A-3')]);
  });

  it('says when the whole epic waits', () => {
    const nodes = [node('A-1', { blockers: ['A-2'] }), node('A-2'), node('A-9', { isEpic: true })];
    expect(why(nodes, [child('A-9', 'A-1'), needs('A-2', 'A-9')], {}, { 'A-2': 'In review' })).toEqual(['A-2 (In review) must land first, because all of A-9 waits for it.']);
  });

  it('names the holder of the code area, once, with its word', () => {
    const held = [node('A-1', { ...inZones('map'), heldZones: [{ zone: 'map', holder: 'A-2' }] }), node('A-2')];
    expect(why(held, [], {}, { 'A-2': 'Building' })).toEqual(['A-2 (Building) comes first in Area map. Only one issue works in a code area at a time.']);
    expect(why(held, [], {})).toEqual(['A-2 comes first in Area map. Only one issue works in a code area at a time.']);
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

  it('answers with the headline and the sentence of an issue in flight (PAN-8028)', () => {
    const words = { headline: 'A reviewer reads the change', sentence: 'Nothing needs you.' };
    expect(why([node('A-1')], [], { group: null, words })).toEqual(['A reviewer reads the change.', 'Nothing needs you.']);
  });
});
