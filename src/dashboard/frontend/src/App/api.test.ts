import { afterEach, describe, expect, it, vi } from 'vitest';

import { conversationHitNeedsLocator, describeConversationHitOpenFailure, fetchConversationMessageLocator, respondToChannelPermission } from './api';

vi.mock('../lib/wsTransport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/wsTransport')>()),
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })),
}));

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('fetchConversationMessageLocator (PAN-3982)', () => {
  it('targets a subagent transcript with a bare agentId', async () => {
    const fetchMock = vi.fn(async () => Response.json({ messageId: 'm', messageIndex: 1, sequence: 1, byteOffset: 42 }));
    vi.stubGlobal('fetch', fetchMock);

    await fetchConversationMessageLocator('parent-conv', { byteOffset: 42, sessionId: 'agent-deadbeef01', subagentId: 'deadbeef01' });
    await fetchConversationMessageLocator('parent-conv', { byteOffset: 42, sessionId: 'rollout-a b', subagentId: null });

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      '/api/conversations/parent-conv/message-locator?byteOffset=42&session=agent-deadbeef01&agentId=deadbeef01',
      '/api/conversations/parent-conv/message-locator?byteOffset=42&session=rollout-a+b',
    ]);
  });

  it('names the subagent in an open-failure toast', () => {
    const message = describeConversationHitOpenFailure({
      sessionId: 'agent-deadbeef01',
      conversationId: 'parent-conv',
      projectId: 'enc',
      projectKey: null,
      byteOffset: 42,
      label: 'hit',
      sourceLabel: 'Subagent of Conversation parent-conv',
      subagentId: 'deadbeef01',
    }, new Error('Unable to locate matching message (404)'));

    expect(message).toContain('subagent deadbeef01');
  });
});

describe('respondToChannelPermission (PAN-6033)', () => {
  it.each(['allow', 'deny'] as const)('posts %s to the route of the request', async (behavior) => {
    const fetchMock = vi.fn(async () => Response.json({ success: true }));
    vi.stubGlobal('fetch', fetchMock);
    await respondToChannelPermission('agent-pan-1', 'req-7', behavior);
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/agents/agent-pan-1/permissions/req-7/respond',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ behavior }) }),
    );
  });
});

describe('conversationHitNeedsLocator (PAN-4358)', () => {
  it('is false only when byteOffset is null (a title-only hit)', () => {
    expect(conversationHitNeedsLocator({ byteOffset: null })).toBe(false);
    expect(conversationHitNeedsLocator({ byteOffset: 0 })).toBe(true);
    expect(conversationHitNeedsLocator({ byteOffset: 1234 })).toBe(true);
  });
});
