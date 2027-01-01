import { describe, expect, it } from 'vitest';

import type { LegacyConversation } from '../../../../lib/overdeck/conversations.js';
import { affectedConversations, affectedRoutes, conversationRoute } from '../plan-usage-affected.js';

// PAN-6058 WI-9 (D-6): which live conversations a switch or a native swap leaves on the old account.

function conv(name: string, harness: LegacyConversation['harness'], model: string | null, over: Partial<LegacyConversation> = {}): LegacyConversation {
  return {
    name, tmuxSession: name, status: 'active', title: name.toUpperCase(), archivedAt: null, harness, model,
    ...over,
  } as LegacyConversation;
}

const CONVERSATIONS = [
  conv('conv-codex', 'codex', 'gpt-5.5'),
  conv('conv-gpt-cc', 'claude-code', 'gpt-5.5'),
  conv('conv-claude', 'claude-code', 'claude-sonnet-4-5'),
  conv('conv-default', null, null),
  conv('conv-kimi', 'claude-code', 'k3'),
  conv('conv-pi', 'pi', 'gpt-5.5'),
  conv('conv-ended', 'claude-code', null, { status: 'ended' }),
  conv('conv-archived', 'claude-code', null, { archivedAt: '2026-12-01T00:00:00.000Z' }),
  conv('conv-dead', 'claude-code', null),
];
const LIVE = new Set(CONVERSATIONS.filter((c) => c.name !== 'conv-dead').map((c) => c.tmuxSession));

async function names(provider: 'claude' | 'codex', change: 'pool' | 'native') {
  const result = await affectedConversations(provider, change, {
    listConversations: () => CONVERSATIONS,
    listLiveSessions: async () => LIVE,
    isAtTurnBoundary: (session) => session !== 'conv-gpt-cc',
  });
  return result;
}

describe('conversationRoute', () => {
  it('maps harness and model to the traffic route', () => {
    expect(conversationRoute({ harness: 'codex', model: 'gpt-5.5' })).toBe('codex-native');
    expect(conversationRoute({ harness: 'claude-code', model: 'gpt-5.5' })).toBe('codex-cliproxy');
    expect(conversationRoute({ harness: 'claude-code', model: 'claude-sonnet-4-5' })).toBe('claude-native');
    expect(conversationRoute({ harness: null, model: null })).toBe('claude-native');
    expect(conversationRoute({ harness: 'claude-code', model: 'k3' })).toBeNull();
    expect(conversationRoute({ harness: 'pi', model: 'gpt-5.5' })).toBeNull();
    expect(conversationRoute({ harness: 'claude-code', model: 'no-such-model-xyz' })).toBeNull();
  });
});

describe('affectedConversations', () => {
  it('selects by change: claude native, claude pool, codex pool, codex native', async () => {
    expect(await names('claude', 'native')).toEqual([]); // PAN-8182: they take the new sign-in by themselves
    expect(await names('claude', 'pool')).toEqual([]);
    expect((await names('codex', 'pool')).map((c) => c.name)).toEqual(['conv-gpt-cc']);
    expect((await names('codex', 'native')).map((c) => c.name)).toEqual(['conv-codex', 'conv-gpt-cc']);
  });

  it('marks a conversation that is not at a turn boundary busy', async () => {
    expect(await names('codex', 'pool')).toEqual([{ name: 'conv-gpt-cc', title: 'CONV-GPT-CC', busy: true }]);
  });

  it('answers none when liveness is unknown', async () => {
    const result = await affectedConversations('codex', 'native', {
      listConversations: () => CONVERSATIONS,
      listLiveSessions: async () => null,
      isAtTurnBoundary: () => true,
    });
    expect(result).toEqual([]);
  });

  it('affectedRoutes matches the D-6 table', () => {
    expect(affectedRoutes('claude', 'pool')).toEqual([]);
    expect(affectedRoutes('claude', 'native')).toEqual([]);
    expect(affectedRoutes('codex', 'native')).toEqual(['codex-native', 'codex-cliproxy']);
  });
});
