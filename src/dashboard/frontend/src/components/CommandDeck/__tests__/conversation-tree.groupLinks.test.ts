/**
 * PAN-6990 WI-2: an optional keepLink predicate cuts a parent link across
 * groups; sameGroupLinks is the project-group rule, findGroupMismatches
 * states the list's invariant.
 */
import { describe, expect, it } from 'vitest';

import { buildConversationTree, findGroupMismatches, sameGroupLinks, type TreeConversation } from '../conversation-tree';

interface Row extends TreeConversation {
  project: string;
}

let clock = Date.parse('2026-12-01T10:00:00.000Z');

function row(id: number, project: string, parentConversationId: number | null, extra: Partial<Row> = {}): Row {
  clock += 60_000;
  return {
    id,
    createdAt: new Date(clock).toISOString(),
    sessionAlive: false,
    project,
    parentConversationId,
    ...extra,
  };
}

const groupKeyOf = (c: Row) => c.project;

/** root 1 (papers); 2 (osdp) child of 1; 3 (osdp) child of 2; 4 (papers) child of 1; 5 (osdp) lane of 1. */
function fixture(): Row[] {
  return [
    row(1, 'papers', null),
    row(2, 'osdp', 1),
    row(3, 'osdp', 2),
    row(4, 'papers', 1),
    row(5, 'osdp', 1, { laneKey: 'l1' }),
  ];
}

describe('findGroupMismatches and sameGroupLinks (PAN-6990 FR-3, FR-5)', () => {
  it('without keepLink, every cross-project descendant is a mismatch', () => {
    const tree = buildConversationTree(fixture());
    const mismatches = findGroupMismatches(tree, groupKeyOf);
    expect(mismatches).toEqual([
      { id: 2, listedKey: 'papers', ownKey: 'osdp' },
      { id: 3, listedKey: 'papers', ownKey: 'osdp' },
      { id: 5, listedKey: 'papers', ownKey: 'osdp' },
    ]);
  });

  it('with sameGroupLinks, cross-project links are cut and no mismatches remain', () => {
    const tree = buildConversationTree(fixture(), sameGroupLinks(groupKeyOf));
    expect(findGroupMismatches(tree, groupKeyOf)).toEqual([]);

    const byId = new Map(tree.map((node) => [node.conv.id, node]));
    expect(byId.get(1)).toMatchObject({ orphanOf: null });
    expect(byId.get(1)?.descendants.map((n) => n.conv.id)).toEqual([4]);
    expect(byId.get(2)).toMatchObject({ orphanOf: 1 });
    expect(byId.get(2)?.descendants.map((n) => n.conv.id)).toEqual([3]);
    expect(byId.get(5)).toMatchObject({ orphanOf: 1, descendants: [] });
  });

  it('with no predicate, the tree equals the tree built with () => true', () => {
    const rows = fixture();
    expect(buildConversationTree(rows)).toEqual(buildConversationTree(rows, () => true));
  });
});
