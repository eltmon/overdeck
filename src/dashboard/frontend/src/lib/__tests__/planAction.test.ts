/**
 * PAN-6143 (WI-4, D-9) — postPlanAction picks the agent or conversation
 * route and surfaces the server's error text.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { postPlanAction } from '../planAction';

afterEach(() => {
  vi.unstubAllGlobals();
});

function stubFetch(response: Response) {
  const fetchMock = vi.fn(async () => response);
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('postPlanAction', () => {
  it('posts approve-manual to the agent route', async () => {
    const fetchMock = stubFetch(Response.json({ ok: true }));

    await expect(postPlanAction({ kind: 'agent', id: 'agent-pan-1', action: 'approve-manual' })).resolves.toEqual({ ok: true });

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/agents/agent-pan-1/plan-action');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({ action: 'approve-manual' });
  });

  it('posts a conversation subject to the conversation route with its feedback', async () => {
    const fetchMock = stubFetch(Response.json({ ok: true }));

    await postPlanAction({ kind: 'conv', id: 'my-conv', action: 'reject-feedback', feedback: 'Split item 3' });

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/conversations/my-conv/plan-action');
    expect(JSON.parse(String(init.body))).toEqual({ action: 'reject-feedback', feedback: 'Split item 3' });
  });

  it('rejects with the error text from the response body', async () => {
    stubFetch(Response.json({ error: 'boom' }, { status: 500 }));

    await expect(postPlanAction({ kind: 'agent', id: 'agent-pan-1', action: 'approve-manual' })).rejects.toThrow('boom');
  });

  it('rejects with the status when the body has no error text', async () => {
    stubFetch(new Response('not json', { status: 502 }));

    await expect(postPlanAction({ kind: 'agent', id: 'agent-pan-1', action: 'approve-manual' })).rejects.toThrow('Failed to deliver plan action (502)');
  });
});
