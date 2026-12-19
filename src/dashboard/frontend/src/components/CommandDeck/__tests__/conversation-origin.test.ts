/** PAN-6825 W2: the pure Mine / Agents / All group filter over the conversation tree. */
import { describe, expect, it } from 'vitest';

import type { ConversationTreeNode } from '../conversation-tree';
import { countConversations, originEmptyText, splitTreeByOrigin, type OriginConversation } from '../conversation-origin';

let nextId = 1;

function conv(extra: Partial<OriginConversation> = {}): OriginConversation {
  const id = nextId++;
  return {
    id,
    name: `conv-${id}`,
    createdAt: new Date(2026, 9, 1, 10, 0, 0).toISOString(),
    sessionAlive: false,
    ...extra,
  };
}

function node(conversation: OriginConversation, descendants: ConversationTreeNode<OriginConversation>[] = []): ConversationTreeNode<OriginConversation> {
  return { conv: conversation, depth: 0, naturalDepth: 0, descendants, orphanOf: null, flattenedFrom: null, criticOf: null };
}

function descendant(conversation: OriginConversation, depth: 1 | 2 = 1): ConversationTreeNode<OriginConversation> {
  return { conv: conversation, depth, naturalDepth: depth, descendants: [], orphanOf: null, flattenedFrom: null, criticOf: null };
}

describe('splitTreeByOrigin', () => {
  it('keeps an operator group with an agent successor in shown, under mine, successor still nested', () => {
    const parent = conv({ startedBy: 'operator' });
    const child = conv({ startedBy: 'agent' });
    const group = node(parent, [descendant(child)]);

    const { shown, hidden } = splitTreeByOrigin([group], 'mine', null);

    expect(shown).toEqual([group]);
    expect(hidden).toEqual([]);
    expect(shown[0]?.descendants[0]?.conv).toBe(child);
  });

  it('keeps an agent group with an operator successor in shown under mine', () => {
    const parent = conv({ startedBy: 'agent' });
    const child = conv({ startedBy: 'operator' });
    const group = node(parent, [descendant(child)]);

    const { shown } = splitTreeByOrigin([group], 'mine', null);

    expect(shown).toEqual([group]);
  });

  it('keeps an agent group with a pending input under mine, root pending or nested', () => {
    const rootPending = node(conv({ startedBy: 'agent', pendingInputCount: 1 }));
    const nestedPending = node(conv({ startedBy: 'agent' }), [descendant(conv({ startedBy: 'agent', pendingInputCount: 2 }))]);

    const { shown } = splitTreeByOrigin([rootPending, nestedPending], 'mine', null);

    expect(shown).toEqual([rootPending, nestedPending]);
  });

  it('keeps the group whose root is the selected conversation, under mine', () => {
    const selected = conv({ startedBy: 'agent' });
    const rootSelected = node(selected);
    const other = node(conv({ startedBy: 'agent' }));

    const { shown, hidden } = splitTreeByOrigin([rootSelected, other], 'mine', selected.name);

    expect(shown).toEqual([rootSelected]);
    expect(hidden).toEqual([other]);
  });

  it('keeps the group whose descendant is the selected conversation, under mine', () => {
    const selectedChild = conv({ startedBy: 'agent' });
    const nestedSelected = node(conv({ startedBy: 'agent' }), [descendant(selectedChild)]);
    const other = node(conv({ startedBy: 'agent' }));

    const { shown, hidden } = splitTreeByOrigin([nestedSelected, other], 'mine', selectedChild.name);

    expect(shown).toEqual([nestedSelected]);
    expect(hidden).toEqual([other]);
  });

  it('a conversation with no startedBy is shown under mine and hidden under agents', () => {
    const unknownGroup = node(conv());

    expect(splitTreeByOrigin([unknownGroup], 'mine', null).shown).toEqual([unknownGroup]);
    expect(splitTreeByOrigin([unknownGroup], 'agents', null).hidden).toEqual([unknownGroup]);
  });

  it('all keeps every group and preserves input order', () => {
    const groups = [node(conv({ startedBy: 'operator' })), node(conv({ startedBy: 'agent' })), node(conv({ startedBy: 'pipeline' }))];

    const { shown, hidden } = splitTreeByOrigin(groups, 'all', null);

    expect(shown).toEqual(groups);
    expect(hidden).toEqual([]);
  });

  it('agents hides an operator-started group with no pending input and no selection', () => {
    const group = node(conv({ startedBy: 'operator' }));

    const { shown, hidden } = splitTreeByOrigin([group], 'agents', null);

    expect(shown).toEqual([]);
    expect(hidden).toEqual([group]);
  });
});

describe('countConversations', () => {
  it('counts top-level and nested conversations together', () => {
    const withTwoDescendants = node(conv(), [descendant(conv()), descendant(conv())]);
    const leaf = node(conv());

    expect(countConversations([withTwoDescendants, leaf])).toBe(4);
  });

  it('is 0 for an empty list', () => {
    expect(countConversations([])).toBe(0);
  });
});

describe('originEmptyText', () => {
  it('names conversations for mine and agents', () => {
    expect(originEmptyText('mine', false)).toBe('No conversations started by you');
    expect(originEmptyText('agents', false)).toBe('No conversations started by agents');
  });

  it('names favorites for mine and agents', () => {
    expect(originEmptyText('mine', true)).toBe('No favorites started by you');
    expect(originEmptyText('agents', true)).toBe('No favorites started by agents');
  });
});
