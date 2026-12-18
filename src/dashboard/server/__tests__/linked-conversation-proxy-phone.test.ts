/**
 * PAN-4887 (PAN-4651 D-4651-17): a paired phone forwards a linked-conversation
 * request as the operator, with its scopes (minus `admin`) as the ceiling, the
 * same way an `odk_` token does; a phone with no usable scopes is refused.
 */
import { describe, expect, it, vi } from 'vitest';

import { PHONE_TOKEN_SCOPES } from '../../../lib/access-tokens.js';
import type { LinkForwardInit } from '../../../lib/anywhere/link-client.js';
import type { MachineLink } from '../../../lib/anywhere/link-store.js';
import { forwardLinkedConversationRequest, parseLinkedConversationPath } from '../linked-conversation-proxy.js';

const DESK = { id: 'link-desk', environmentId: 'env-desk', label: 'desk', revokedAt: null } as MachineLink;

describe('linked conversation proxy for a paired phone (PAN-4887)', () => {
  it('forwards GET …/messages as operator with the phone scopes as the ceiling', async () => {
    const forward = vi.fn(async (_env: string, _init: LinkForwardInit) => ({ status: 200, headers: {}, body: Buffer.from('{}') }));
    await forwardLinkedConversationRequest(
      { method: 'GET', target: parseLinkedConversationPath('/api/conversations/@desk/conv-a/messages')!, query: '', credential: { kind: 'phone', tokenId: 'p1', clientId: 'c1', phoneKey: 'aa'.repeat(32), scopes: [...PHONE_TOKEN_SCOPES] } },
      { getLink: async () => DESK, forward, dropLinkedRow: vi.fn() },
    );
    expect(forward.mock.calls[0]![1]).toMatchObject({ actor: 'operator', ceiling: [...PHONE_TOKEN_SCOPES] });
  });

  it('forwards a POST …/message with sender agent-pan-1 still as operator, same ceiling, same body bytes', async () => {
    const forward = vi.fn(async (_env: string, _init: LinkForwardInit) => ({ status: 200, headers: {}, body: Buffer.from('{}') }));
    const body = Buffer.from('{"message":"hi"}');
    await forwardLinkedConversationRequest(
      {
        method: 'POST',
        target: parseLinkedConversationPath('/api/conversations/@desk/conv-a/message')!,
        query: '',
        contentType: 'application/json',
        body,
        sender: 'agent-pan-1',
        credential: { kind: 'phone', tokenId: 'p1', clientId: 'c1', phoneKey: 'aa'.repeat(32), scopes: [...PHONE_TOKEN_SCOPES] },
      },
      { getLink: async () => DESK, forward, dropLinkedRow: vi.fn() },
    );
    expect(forward.mock.calls[0]![1]).toMatchObject({ actor: 'operator', ceiling: [...PHONE_TOKEN_SCOPES] });
    expect(forward.mock.calls[0]![1].body).toEqual(body);
  });

  it('forwards a narrower phone with ceiling limited to its own scopes', async () => {
    const forward = vi.fn(async (_env: string, _init: LinkForwardInit) => ({ status: 200, headers: {}, body: Buffer.from('{}') }));
    await forwardLinkedConversationRequest(
      { method: 'GET', target: parseLinkedConversationPath('/api/conversations/@desk/conv-a/messages')!, query: '', credential: { kind: 'phone', tokenId: 'p1', clientId: 'c1', phoneKey: 'aa'.repeat(32), scopes: ['read:conversations'] } },
      { getLink: async () => DESK, forward, dropLinkedRow: vi.fn() },
    );
    expect(forward.mock.calls[0]![1]).toMatchObject({ actor: 'operator', ceiling: ['read:conversations'] });
  });

  it('answers 403 insufficient_scope for a phone with no usable scopes, and never calls forward', async () => {
    const forward = vi.fn(async (_env: string, _init: LinkForwardInit) => ({ status: 200, headers: {}, body: Buffer.from('{}') }));
    const response = await forwardLinkedConversationRequest(
      { method: 'GET', target: parseLinkedConversationPath('/api/conversations/@desk/conv-a/messages')!, query: '', credential: { kind: 'phone', tokenId: 'p1', clientId: 'c1', phoneKey: 'aa'.repeat(32), scopes: [] } },
      { getLink: async () => DESK, forward, dropLinkedRow: vi.fn() },
    );
    expect(response.status).toBe(403);
    expect(forward).not.toHaveBeenCalled();
  });
});
