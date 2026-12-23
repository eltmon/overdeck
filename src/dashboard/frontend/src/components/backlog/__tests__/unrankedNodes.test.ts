import { describe, expect, it } from 'vitest';
import type { SequenceNode } from '../BacklogDAG';
import { mergeUnrankedNodes, type UnrankedIssue } from '../unrankedNodes';

function rankedNode(issueId: string): SequenceNode {
  return {
    issueId, rank: 1, size: 'M', importance: 'medium', score: 0, condition: 'ok',
    dependsOn: [], why: 'because', gate: 'auto', planning: 'planned', inPipeline: false,
  };
}

function unrankedIssue(issueId: string, overrides: Partial<UnrankedIssue> = {}): UnrankedIssue {
  return {
    issueId, isEpic: false, inPipeline: false, hasPrd: false, ready: false,
    state: { ready: false, planned: false, parked: false, vetoed: false, blocksMain: false, inPipeline: false, released: false, objection: false, epic: false, gate: 'auto' } as SequenceNode['state'],
    ...overrides,
  };
}

describe('mergeUnrankedNodes (PAN-6981)', () => {
  it('appends an unranked row per issue with unranked: true', () => {
    const nodes = [rankedNode('PAN-1')];
    const result = mergeUnrankedNodes(nodes, [unrankedIssue('PAN-2', { title: 'Two' })]);
    expect(result).toHaveLength(2);
    expect(result[1]).toMatchObject({ issueId: 'PAN-2', title: 'Two', unranked: true });
  });

  it('drops an unranked entry whose id is already ranked (case-insensitive)', () => {
    const nodes = [rankedNode('PAN-1')];
    const result = mergeUnrankedNodes(nodes, [unrankedIssue('pan-1')]);
    expect(result).toHaveLength(1);
    expect(result[0]?.unranked).toBeUndefined();
  });

  it('returns the same array reference when unranked is empty', () => {
    const nodes = [rankedNode('PAN-1')];
    expect(mergeUnrankedNodes(nodes, [])).toBe(nodes);
  });
});
