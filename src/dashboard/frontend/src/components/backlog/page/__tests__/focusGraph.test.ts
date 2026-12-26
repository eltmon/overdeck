import { describe, expect, it } from 'vitest';
import type { SequenceNode, SequenceResponse } from '../../sequence';
import { buildBacklogIndex } from '../backlogIndex';
import { epicFocusGraph, issueFocusGraph, type FocusGraph } from '../focusGraph';
import { child, guess, inZones, needs, node, ZONES } from './fixture';

const indexOf = (nodes: SequenceNode[], edges: SequenceResponse['edges'] = []) => buildBacklogIndex({ nodes, edges, zones: ZONES });
const levels = (graph: FocusGraph) => graph.levels.map((level) => [...level.ids]);
const lines = (graph: FocusGraph) => graph.edges.map((edge) => `${edge.from}>${edge.to}${edge.soft ? '?' : ''}`).sort();
const wide = { deep: true, boxesPerRow: 3 };

describe('buildBacklogIndex', () => {
  const edges = [needs('A-1', 'A-2'), needs('A-9', 'A-3'), child('A-9', 'A-4'), needs('A-1', 'A-9'), guess('A-2', 'A-4'), needs('A-3', 'A-4', { source: 'operator', dismissed: true })];
  const index = indexOf([
    node('A-1'), node('A-2', { blockers: ['A-1'] }), node('A-3'), node('A-4', { blockers: ['A-1'] }), node('A-9', { isEpic: true, blockers: ['A-1'] }),
  ], edges);

  it('reads open blockers from the server, with the stored edge and the epic they come through', () => {
    expect(index.blockers('A-2')).toEqual([{ issueId: 'A-1', from: 'A-1', to: 'A-2', source: 'github-ref', confidence: 1, viaEpic: null }]);
    expect(index.blockers('A-4')).toMatchObject([{ issueId: 'A-1', to: 'A-9', viaEpic: 'A-9' }]);
    // The server says A-3 waits for nothing: its blocker landed.
    expect(index.blockers('A-3')).toEqual([]);
  });

  it('follows every epic that contains an issue', () => {
    const two = indexOf([node('A-1'), node('A-3', { blockers: ['A-1'] }), node('A-8', { isEpic: true }), node('A-9', { isEpic: true })], [child('A-8', 'A-3'), child('A-9', 'A-3'), needs('A-1', 'A-9')]);
    expect(two.blockers('A-3')).toMatchObject([{ issueId: 'A-1', viaEpic: 'A-9' }]);
    expect(two.epicOf('A-3')).toBe('A-8');
  });

  it('keeps guesses apart and drops a dismissed edge', () => {
    expect(index.guesses('A-4')).toEqual([{ issueId: 'A-2', confidence: 0.5, from: 'A-2', to: 'A-4' }]);
    expect(index.dependents('A-1')).toEqual(['A-2', 'A-4', 'A-9']);
    expect(index.guessedDependents('A-2')).toEqual(['A-4']);
  });
});

describe('issueFocusGraph', () => {
  it('puts blockers above, dependents below, and follows a chain only when deep', () => {
    const index = indexOf([
      node('A-1'), node('A-2', { blockers: ['A-1'] }), node('A-3', { blockers: ['A-2'] }), node('A-4', { blockers: ['A-3'] }), node('A-5', { blockers: ['A-4'] }), node('A-6'),
    ], [needs('A-1', 'A-2'), needs('A-2', 'A-3'), needs('A-3', 'A-4'), needs('A-4', 'A-5')]);
    expect(levels(issueFocusGraph(index, 'A-3', wide))).toEqual([['A-1'], ['A-2'], ['A-3'], ['A-4'], ['A-5']]);
    const near = issueFocusGraph(index, 'A-3', { ...wide, deep: false });
    expect(levels(near)).toEqual([['A-2'], ['A-3'], ['A-4']]);
    expect(lines(near)).toEqual(['A-2>A-3', 'A-3>A-4']);
  });

  it('puts a blocker of a blocker above both, on its longest path', () => {
    const index = indexOf([node('A-1'), node('A-2', { blockers: ['A-1'] }), node('A-3', { blockers: ['A-1', 'A-2'] })], [needs('A-1', 'A-2'), needs('A-1', 'A-3'), needs('A-2', 'A-3')]);
    expect(levels(issueFocusGraph(index, 'A-3', wide))).toEqual([['A-1'], ['A-2'], ['A-3']]);
  });

  it('draws a guess dashed at the focused issue only', () => {
    const index = indexOf([node('A-1'), node('A-2'), node('A-3', { blockers: ['A-2'] })], [guess('A-1', 'A-2'), needs('A-2', 'A-3')]);
    expect(lines(issueFocusGraph(index, 'A-2', wide))).toEqual(['A-1>A-2?', 'A-2>A-3']);
    expect(lines(issueFocusGraph(index, 'A-3', wide))).toEqual(['A-2>A-3']);
  });

  it('shows zone-mates in a band, never as lines, and folds the rest', () => {
    const mates = Array.from({ length: 9 }, (_, i) => node(`A-${i + 1}`, inZones('map')));
    const graph = issueFocusGraph(indexOf([...mates, node('A-20')]), 'A-5', wide);
    expect(levels(graph)).toEqual([['A-5', 'A-1', 'A-2', 'A-3', 'A-4', 'more:map']]);
    expect(graph.levels[0]).toMatchObject({ group: 'zone:map', pinned: true });
    expect(graph.groups['zone:map']).toEqual({ kind: 'band', title: 'Area map', note: 'one at a time' });
    expect(graph.more).toEqual({ 'more:map': 4 });
    expect(graph.edges).toEqual([]);
  });

  it('names the linked issue when only a blocker shares the area, and leaves out parked mates', () => {
    const index = indexOf([node('A-1', inZones('map')), node('A-2', { ...inZones('map'), blockers: ['A-1'] }), node('A-3', { ...inZones('map'), state: { parked: true } })], [needs('A-1', 'A-2')]);
    const graph = issueFocusGraph(index, 'A-2', wide);
    expect(levels(graph)).toEqual([['A-1'], ['A-2']]);
    expect(graph.groups['zone:map']!.note).toBe('shared with A-1');
  });

  it('says when an issue stands alone', () => {
    expect(issueFocusGraph(indexOf([node('A-1', inZones('map')), node('A-2')]), 'A-1', wide)).toMatchObject({ alone: true, levels: [{ ids: ['A-1'] }] });
  });
});

describe('issueFocusGraph: a guess against a confirmed dependency', () => {
  it('keeps the confirmed order and leaves the guess out', () => {
    const index = indexOf([node('A-1'), node('A-2', { blockers: ['A-1'] })], [needs('A-1', 'A-2'), guess('A-2', 'A-1')]);
    const graph = issueFocusGraph(index, 'A-1', wide);
    expect(levels(graph)).toEqual([['A-1'], ['A-2']]);
    expect(lines(graph)).toContain('A-1>A-2');
  });
});

describe('epicFocusGraph', () => {
  it('draws what waits for the whole epic as a line out of the frame, and orders the issues outside', () => {
    const index = indexOf([
      node('A-1'), node('A-2', { blockers: ['A-1'] }), node('A-3', { blockers: ['A-1', 'A-2'] }), node('A-5', { blockers: ['A-9'] }), node('A-9', { isEpic: true }),
    ], [child('A-9', 'A-3'), needs('A-1', 'A-2'), needs('A-1', 'A-3'), needs('A-2', 'A-3'), needs('A-9', 'A-5')]);
    const graph = epicFocusGraph(index, 'A-9');
    expect(levels(graph)).toEqual([['A-1'], ['A-2'], ['A-3'], ['A-5']]);
    expect(lines(graph)).toEqual(['A-1>A-2', 'A-1>A-3', 'A-2>A-3', 'epic:A-9>A-5']);
  });

  it('shows an epic without open children with its own blocker', () => {
    const index = indexOf([node('A-1'), node('A-9', { isEpic: true, blockers: ['A-1'] })], [needs('A-1', 'A-9')]);
    const graph = epicFocusGraph(index, 'A-9');
    expect(graph.alone).toBe(false);
    expect(levels(graph)).toEqual([['A-1'], ['A-9']]);
    expect(lines(graph)).toEqual(['A-1>A-9']);
  });

  it('nests the children in one frame, with what the whole epic waits for as one line', () => {
    const index = indexOf([
      node('A-1'), node('A-2'), node('A-3', { blockers: ['A-1', 'A-2'] }), node('A-4', { blockers: ['A-1', 'A-3'] }), node('A-5', { blockers: ['A-4'] }),
      node('A-9', { isEpic: true, blockers: ['A-1'] }),
    ], [needs('A-1', 'A-9'), child('A-9', 'A-3'), child('A-9', 'A-4'), needs('A-2', 'A-3'), needs('A-3', 'A-4'), needs('A-4', 'A-5')]);
    const graph = epicFocusGraph(index, 'A-9');
    expect(levels(graph)).toEqual([['A-1', 'A-2'], ['A-3'], ['A-4'], ['A-5']]);
    expect(graph.levels.map((level) => level.group)).toEqual([undefined, 'epic:A-9', 'epic:A-9', undefined]);
    expect(lines(graph)).toEqual(['A-1>epic:A-9', 'A-2>A-3', 'A-3>A-4', 'A-4>A-5']);
    expect(graph.groups['epic:A-9']).toEqual({ kind: 'frame', title: 'A-9 Title A-9', note: '2 open child issues' });
  });
});
