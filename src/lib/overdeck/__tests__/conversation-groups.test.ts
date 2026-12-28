/** The display root of a conversation row (D27; moved here by PAN-7712). */
import { describe, expect, it } from 'vitest';

import { displayRootNameOf, groupByDisplayRoot } from '../conversation-groups.js';
import type { LegacyConversation } from '../conversations.js';

describe('groupByDisplayRoot', () => {
  it('nests critics under their builder and lanes under their parent, root first', () => {
    const groups = groupByDisplayRoot([
      { id: 3, parentConversationId: 1, criticOfConversationId: 2 },
      { id: 2, parentConversationId: 1, criticOfConversationId: null },
      { id: 1, parentConversationId: null, criticOfConversationId: null },
      { id: 4, parentConversationId: 99, criticOfConversationId: null },
    ]);
    expect([...groups.keys()].sort()).toEqual([1, 4]);
    expect(groups.get(1)!.map((row) => row.id)).toEqual([1, 3, 2]);
    expect(groups.get(4)!.map((row) => row.id)).toEqual([4]);
  });

  it('makes each row of a cycle its own root', () => {
    const groups = groupByDisplayRoot([
      { id: 1, parentConversationId: 2, criticOfConversationId: null },
      { id: 2, parentConversationId: 1, criticOfConversationId: null },
    ]);
    expect([...groups.keys()].sort()).toEqual([1, 2]);
  });
});

describe('displayRootNameOf', () => {
  function conv(overrides: Partial<LegacyConversation> & { id: number; name: string }): LegacyConversation {
    return { parentConversationId: null, criticOfConversationId: null, ...overrides } as LegacyConversation;
  }

  it('returns the parent name for a lane under a parent', () => {
    const rows = [conv({ id: 1, name: 'root' }), conv({ id: 2, name: 'lane-a', parentConversationId: 1 })];
    expect(displayRootNameOf('lane-a', rows)).toBe('root');
  });

  it('returns the top root name for a successor two levels down', () => {
    const rows = [
      conv({ id: 1, name: 'root' }),
      conv({ id: 2, name: 'handoff-1', parentConversationId: 1 }),
      conv({ id: 3, name: 'handoff-2', parentConversationId: 2 }),
    ];
    expect(displayRootNameOf('handoff-2', rows)).toBe('root');
  });

  it("returns the builder's root name for a critic", () => {
    const rows = [
      conv({ id: 1, name: 'builder-root' }),
      conv({ id: 2, name: 'builder', parentConversationId: 1 }),
      conv({ id: 3, name: 'critic', criticOfConversationId: 2 }),
    ];
    expect(displayRootNameOf('critic', rows)).toBe('builder-root');
  });

  it('returns the name unchanged when the parent is not listed or the name is unknown', () => {
    const rows = [conv({ id: 2, name: 'orphan', parentConversationId: 99 })];
    expect(displayRootNameOf('orphan', rows)).toBe('orphan');
    expect(displayRootNameOf('does-not-exist', rows)).toBe('does-not-exist');
  });
});
