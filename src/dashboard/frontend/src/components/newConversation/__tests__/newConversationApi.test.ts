/** PAN-7886: a linked machine of somebody else keeps the request for its owner. There is no conversation to open yet. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../lib/wsTransport', () => ({ dashboardMutationJsonHeaders: async () => ({ 'content-type': 'application/json' }) }));

import { createFleetConversation } from '../newConversationApi';

const fetchMock = vi.fn();
const answers = (status: number, body: unknown) => fetchMock.mockResolvedValue(new Response(JSON.stringify(body), { status }));
const create = () => createFleetConversation({ message: 'hi' }, 'desk', []);

beforeEach(() => { vi.stubGlobal('fetch', fetchMock); });
afterEach(() => { vi.unstubAllGlobals(); fetchMock.mockReset(); });

describe('createFleetConversation', () => {
  it('gives the conversation that started', async () => {
    const started = { conversation: '@env/lead', machine: { environmentId: 'env', label: 'desk', self: false }, reason: null };
    answers(201, started);
    await expect(create()).resolves.toEqual(started);
  });

  it('says that the request waits', async () => {
    answers(202, { waiting: true, message: "Your message waits for ed's approval." });
    await expect(create()).rejects.toThrow("Your message waits for ed's approval.");
  });

  it('says why it was refused', async () => {
    answers(409, { error: 'desk is offline' });
    await expect(create()).rejects.toThrow('desk is offline');
  });
});
