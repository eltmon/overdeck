/**
 * PAN-6990 WI-2b (FR-9): a node cut from its source's tree by sameGroupLinks
 * still shows under Mine / Agents whenever the node holding its source shows.
 */
import { describe, expect, it } from 'vitest';

import { buildConversationTree, sameGroupLinks, type TreeConversation } from '../conversation-tree';
import { splitTreeByOrigin, type OriginConversation } from '../conversation-origin';

interface Row extends TreeConversation, OriginConversation {
  project: string;
}

let clock = Date.parse('2026-12-01T10:00:00.000Z');

function row(id: number, project: string, parentConversationId: number | null, extra: Partial<Row> = {}): Row {
  clock += 60_000;
  return {
    id,
    name: `conv-${id}`,
    createdAt: new Date(clock).toISOString(),
    sessionAlive: false,
    project,
    parentConversationId,
    ...extra,
  };
}

const groupKeyOf = (c: Row) => c.project;

describe('splitTreeByOrigin keeps a cut successor with its source (PAN-6990 FR-9)', () => {
  it('shows an agent-started cross-project successor of an operator-started source under mine', () => {
    const rows = [row(1, 'a', null, { startedBy: 'operator' }), row(2, 'b', 1, { startedBy: 'agent' })];
    const tree = buildConversationTree(rows, sameGroupLinks(groupKeyOf));
    const { shown, hidden } = splitTreeByOrigin(tree, 'mine', null);
    expect(shown.map((n) => n.conv.id).sort()).toEqual([1, 2]);
    expect(hidden).toEqual([]);
  });

  it('hides both nodes under mine when the source is also agent-started', () => {
    const rows = [row(1, 'a', null, { startedBy: 'agent' }), row(2, 'b', 1, { startedBy: 'agent' })];
    const tree = buildConversationTree(rows, sameGroupLinks(groupKeyOf));
    const { shown, hidden } = splitTreeByOrigin(tree, 'mine', null);
    expect(shown).toEqual([]);
    expect(hidden.map((n) => n.conv.id).sort()).toEqual([1, 2]);
  });

  it('keeps today\'s behavior when the orphaned parent is absent from the list', () => {
    const rows = [row(1, 'a', 99, { startedBy: 'agent' })];
    const tree = buildConversationTree(rows, sameGroupLinks(groupKeyOf));
    const { shown, hidden } = splitTreeByOrigin(tree, 'mine', null);
    expect(shown).toEqual([]);
    expect(hidden.map((n) => n.conv.id)).toEqual([1]);
  });
});
