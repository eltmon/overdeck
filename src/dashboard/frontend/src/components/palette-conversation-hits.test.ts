import { describe, expect, it } from 'vitest';

import {
  conversationOriginLabel,
  describeConversationHit,
  formatHitDate,
  matchesConversationOriginFilter,
  type PaletteConversationHit,
} from './palette-conversation-hits';

function hit(overrides: Partial<PaletteConversationHit> = {}): PaletteConversationHit {
  return {
    sessionId: 'sess-a',
    conversationId: 'sess-a',
    projectId: '-home-eltmon-Projects-overdeck',
    projectKey: null,
    parentSessionId: null,
    subagentId: null,
    title: null,
    archived: false,
    matchTier: 'text',
    hitCount: 1,
    role: 'assistant',
    ts: '2026-06-02T01:00:00.000Z',
    byteOffset: 100,
    displayContent: 'needle appears here',
    excerpt: 'needle appears here',
    excerptSegments: [],
    rank: 1,
    ...overrides,
  };
}

describe('describeConversationHit', () => {
  it('labels a row with its title when it has one', () => {
    const described = describeConversationHit(hit({ title: 'Personal portfolio deployment' }));
    expect(described.label).toBe('Personal portfolio deployment');
  });

  it('falls back to displayContent when title is null', () => {
    const described = describeConversationHit(hit({ title: null, displayContent: 'needle in prose' }));
    expect(described.label).toBe('needle in prose');
  });

  it('names the harness of a session without a conversation (PAN-2649)', () => {
    const source = (overrides: Partial<PaletteConversationHit>): string => describeConversationHit(hit(overrides)).sourceLabel;
    const rollout = 'rollout-2026-12-29T10-00-00-01a2c000-0000-7000-8000-00000000abcd';
    expect(source({ sessionId: rollout, conversationId: rollout, harness: 'codex' })).toBe('Codex session 0000abcd');
    expect(source({ sessionId: 'acp-agent-pan-1', conversationId: 'acp-agent-pan-1', harness: null })).toBe('Session nt-pan-1');
    expect(source({ harness: 'claude-code' })).toBe('Claude session sess-a');
    expect(source({ conversationId: 'a-conversation', harness: 'codex' })).toBe('Conversation a-conversation');
  });

  it('marks a session without a conversation, with its harness, so that it opens read-only (PAN-2649)', () => {
    const unregistered = (overrides: Partial<PaletteConversationHit>) => describeConversationHit(hit(overrides)).openRequest.unregisteredSession;
    expect(unregistered({ harness: 'codex' })).toEqual({ harness: 'codex' });
    expect(unregistered({ harness: null })).toEqual({ harness: null });
    expect(unregistered({})).toEqual({ harness: 'claude-code' });
    expect(unregistered({ sessionId: 'agent-1', parentSessionId: 'sess-a', harness: 'claude-code' })).toEqual({ harness: 'claude-code' });
    expect(unregistered({ conversationId: 'a-conversation', harness: 'codex' })).toBeUndefined();
    expect(unregistered({ byteOffset: null })).toBeUndefined();
  });

  it('renders a hit of an older linked machine, which sends no harness and no model, as before (PAN-2649)', () => {
    const old = hit();
    expect('harness' in old || 'model' in old).toBe(false);
    expect(describeConversationHit(old).sourceLabel).toBe('Claude session sess-a');
    expect(describeConversationHit(old).chips).toEqual(describeConversationHit({ ...old, harness: 'claude-code', model: 'claude-x' }).chips);
  });

  it('only shows a hit-count chip when hitCount > 1', () => {
    const single = describeConversationHit(hit({ hitCount: 1 }));
    expect(single.chips.some((chip) => chip.kind === 'hits')).toBe(false);

    const multiple = describeConversationHit(hit({ hitCount: 3 }));
    expect(multiple.chips).toContainEqual({ kind: 'hits', text: '3 hits' });
  });

  it('shows an archived chip when archived', () => {
    const archived = describeConversationHit(hit({ archived: true }));
    expect(archived.chips).toContainEqual({ kind: 'archived', text: 'archived' });

    const notArchived = describeConversationHit(hit({ archived: false }));
    expect(notArchived.chips.some((chip) => chip.kind === 'archived')).toBe(false);
  });

  it('sets openRequest.byteOffset to null for a title-only hit', () => {
    const described = describeConversationHit(hit({ byteOffset: null, title: 'Title only row' }));
    expect(described.openRequest.byteOffset).toBeNull();
  });

  it('labels a title-only hit with no Claude session as a conversation, not a bare "Claude session" chip', () => {
    // A title-only row with no claude-code file falls back to sessionId = conversationId
    // (palette.ts), so conversationId === rootSessionId — but it always has a real
    // conversation row (title matching requires a non-null title) (PAN-4358 review).
    const described = describeConversationHit(hit({
      sessionId: 'conv-no-claude-session',
      conversationId: 'conv-no-claude-session',
      byteOffset: null,
      title: 'A conversation with no claude-code file',
    }));
    expect(described.sourceLabel).toBe('Conversation conv-no-claude-session');
  });

  it('date chip uses lastMatchAt when present and falls back to ts (PAN-5677)', () => {
    const withLastMatchAt = describeConversationHit(hit({ ts: '2026-01-01T00:00:00.000Z', lastMatchAt: '2026-11-24T00:00:00.000Z' }));
    expect(withLastMatchAt.chips).toContainEqual({ kind: 'date', text: formatHitDate('2026-11-24T00:00:00.000Z') });

    const withoutLastMatchAt = describeConversationHit(hit({ ts: '2026-01-01T00:00:00.000Z' }));
    expect(withoutLastMatchAt.chips).toContainEqual({ kind: 'date', text: formatHitDate('2026-01-01T00:00:00.000Z') });
  });
});

describe('conversation origin label (PAN-5849)', () => {
  it('labels operator, agent and pipeline rows', () => {
    expect(conversationOriginLabel({ startedBy: 'operator', startedFrom: null })).toBe('You');
    expect(conversationOriginLabel({ startedBy: 'agent', startedFrom: 'Flywheel' })).toBe('Agent · from Flywheel');
    expect(conversationOriginLabel({ startedBy: 'agent', startedFrom: null })).toBe('Agent');
    expect(conversationOriginLabel({ startedBy: 'pipeline', startedFrom: null })).toBe('Pipeline');
  });

  it('cuts a long starter title to 40 characters plus an ellipsis', () => {
    const long = 'x'.repeat(60);
    expect(conversationOriginLabel({ startedBy: 'agent', startedFrom: long })).toBe(`Agent · from ${'x'.repeat(40)}…`);
  });

  it('puts the origin chip first, and adds none for unknown or a missing field', () => {
    expect(describeConversationHit(hit({ startedBy: 'operator' })).chips[0]).toEqual({ kind: 'origin', text: 'You' });
    expect(describeConversationHit(hit({ startedBy: 'unknown' })).chips.some((chip) => chip.kind === 'origin')).toBe(false);
    expect(describeConversationHit(hit()).chips.some((chip) => chip.kind === 'origin')).toBe(false);
  });

  it('filters Mine, Agents and All', () => {
    const cases: Array<[PaletteConversationHit['startedBy'], boolean, boolean]> = [
      ['operator', true, false],
      ['unknown', true, false],
      [undefined, true, false],
      ['agent', false, true],
      ['pipeline', false, true],
    ];
    for (const [startedBy, mine, agents] of cases) {
      expect(matchesConversationOriginFilter(startedBy, 'mine')).toBe(mine);
      expect(matchesConversationOriginFilter(startedBy, 'agents')).toBe(agents);
      expect(matchesConversationOriginFilter(startedBy, 'all')).toBe(true);
    }
  });
});
