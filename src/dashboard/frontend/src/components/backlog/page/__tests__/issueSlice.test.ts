import { describe, expect, it } from 'vitest';
import { sliceSequenceForIssue } from '../../../../../../../lib/backlog/issue-slice.js';
import { buildBacklogRows } from '../../list/backlogRows';
import { backlogRowStatus } from '../../list/rowStatus';
import type { SequenceResponse } from '../../sequence';
import { mergeUnrankedNodes } from '../../unrankedNodes';
import { buildBacklogIndex } from '../backlogIndex';
import { whyNotRunning } from '../whyNotRunning';
import { child, guess, inZones, needs, node, PICKABLE, ZONES } from './fixture';

const waitsFor = (...blockers: string[]) => ({ blockers, wait: { kind: 'blocked-by' as const, blockers } });

/**
 * A-9 is an epic in the epic A-10 and waits for A-3, so its child A-1 waits too.
 * A-2 is only a guess of A-1, A-4 a rejected dependency. A-5 and A-6 share the
 * area "map". A-7 waits for A-1. A-8 is free, A-20 is not ranked.
 */
const WHOLE: SequenceResponse = {
  nodes: [
    node('A-1', { ...waitsFor('A-3'), rank: 4, place: 4 }),
    node('A-2', { line: 1 }),
    node('A-3', { line: 2, frees: ['A-1'] }),
    node('A-4', { state: { parked: true } }),
    node('A-5', { ...inZones('map'), line: 3, frees: ['A-6'] }),
    node('A-6', { ...inZones('map'), heldZones: [{ zone: 'map', holder: 'A-5' }], wait: { kind: 'zone-busy', zone: 'map', zoneTitle: 'Area map', holder: 'A-5' } }),
    node('A-7', waitsFor('A-1')),
    node('A-8', { line: 4 }),
    node('A-9', { isEpic: true, place: null, blockers: ['A-3'], state: { epic: true } }),
    node('A-10', { isEpic: true, place: null, state: { epic: true } }),
  ],
  edges: [
    child('A-10', 'A-9'), child('A-9', 'A-1'), child('A-9', 'A-8'), needs('A-3', 'A-9'), guess('A-2', 'A-1'),
    needs('A-4', 'A-1', { source: 'operator', dismissed: true }), needs('A-50', 'A-9', { source: 'operator', dismissed: true }), needs('A-1', 'A-7'),
  ],
  zones: ZONES,
  unranked: [
    { issueId: 'A-20', title: 'New', isEpic: false, inPipeline: false, hasPrd: false, ready: false, state: { ...PICKABLE, planned: false, ready: false, released: false } },
    { issueId: 'A-21', title: 'Newer', isEpic: false, inPipeline: false, hasPrd: false, ready: false, state: { ...PICKABLE, planned: false } },
  ],
  autoPickupBacklog: false,
  project: 'alpha',
  slots: { inUse: 3, free: 0 },
};

const merged = (data: SequenceResponse) => mergeUnrankedNodes(data.nodes, data.unranked ?? []);
const words = { text: 'Planned, not started', headline: 'Planned, not started', sentence: 'No agent works on it.' };
const wordsFor = (issueId: string) => `word of ${issueId}`;
const ALL = merged(WHOLE).map((entry) => entry.issueId);

const ROWS = buildBacklogRows({
  nodes: merged(WHOLE), belongs: () => true, exclude: new Set(), stageOf: () => 'open', momentsOf: () => ({}) as never,
  autoPickupBacklog: false, wordsOf: () => words, activeBook: null,
});

/** What an issue view says about the issue from one answer. */
function facts(data: SequenceResponse, issueId: string) {
  const index = buildBacklogIndex({ ...data, nodes: merged(data) });
  const own = index.node(issueId)!;
  const { group, status } = backlogRowStatus({
    facts: { ...own.state!, epic: index.isEpic(issueId) }, words, autoPickupBacklog: data.autoPickupBacklog === true, activeBookName: null, wait: own.wait, bookHeld: own.bookHeld, wordsFor: () => words.text,
  }, own.line ?? 1);
  return {
    group, rest: status.rest,
    blockers: index.blockers(issueId),
    guesses: index.guesses(issueId),
    epic: index.epicOf(issueId),
    dependents: index.dependents(issueId),
    titles: index.dependents(issueId).map((id) => index.node(id)?.title),
    dismissed: ALL.filter((from) => index.isDismissed(from, issueId)),
    why: whyNotRunning({ issueId, index, group, words, bookName: null, slots: data.slots ?? null, position: own.line ?? null, wordsFor }),
  };
}

describe('sliceSequenceForIssue', () => {
  it.each(ALL)('says the same about %s as the whole answer and as its row', (issueId) => {
    const cut = facts(sliceSequenceForIssue(WHOLE, issueId.toLowerCase()), issueId);
    expect(cut).toEqual(facts(WHOLE, issueId));
    const row = ROWS.find((entry) => entry.issueId === issueId)!;
    expect({ group: cut.group, rest: cut.rest }).toEqual({ group: row.group, rest: row.status.rest });
  });

  it('has the facts that the comparison is about', () => {
    expect(facts(WHOLE, 'A-1')).toMatchObject({
      group: 'waiting', epic: 'A-9', dependents: ['A-7'], dismissed: ['A-4'], guesses: [{ issueId: 'A-2' }], blockers: [{ issueId: 'A-3', viaEpic: 'A-9' }],
      why: ['A-3 (word of A-3) must land first, because all of A-9 waits for it.'],
    });
    expect(facts(WHOLE, 'A-6').why[0]).toContain('A-5 (word of A-5) comes first in Area map.');
  });

  it('keeps only what belongs to the issue, and every other field', () => {
    const cut = sliceSequenceForIssue(WHOLE, 'A-1');
    expect(cut.nodes.map((entry) => entry.issueId)).toEqual(['A-1', 'A-2', 'A-3', 'A-7', 'A-9', 'A-10']);
    expect(cut.edges).toContainEqual(expect.objectContaining({ from: 'A-50', to: 'A-9', dismissed: true }));
    expect(cut.edges).not.toContainEqual(expect.objectContaining({ to: 'A-8' }));
    expect(cut).toMatchObject({ unranked: [], zones: ZONES, project: 'alpha', slots: { inUse: 3, free: 0 } });
    expect(sliceSequenceForIssue(WHOLE, 'A-20').unranked?.map((entry) => entry.issueId)).toEqual(['A-20']);
  });

  it('gives empty lists for an issue in neither list, and ends on a loop of epics', () => {
    const loop = { ...WHOLE, edges: [...WHOLE.edges, child('A-9', 'A-10'), child('A-9', 'A-99')] };
    expect(sliceSequenceForIssue(loop, 'A-99')).toMatchObject({ nodes: [], edges: [], unranked: [], project: 'alpha' });
    expect(sliceSequenceForIssue(loop, 'A-1').nodes).toHaveLength(6);
  });
});
