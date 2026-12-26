/**
 * forkConversationViaServer always stamps callerKind on the POST body, and
 * forwards allowPrimary only when the caller passed it (PAN-4338). Every
 * call uses { pollMs: 0, timeoutMs: 50 } so a resolved-immediately conv
 * never waits on a real multi-second poll.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { forkConversationViaServer } from '../fork-client.js';

function jsonResponse(body: unknown): Response {
  return { ok: true, json: async () => body } as unknown as Response;
}

let fetchMock: ReturnType<typeof vi.fn>;
let originalFetch: typeof globalThis.fetch;

beforeEach(() => {
  originalFetch = globalThis.fetch;
  const conversation = { id: 1, name: 'n', tmuxSession: 't', forkStatus: null };
  fetchMock = vi.fn(async (url: string) =>
    url.includes('/summary-fork') ? jsonResponse({ conversation }) : jsonResponse(conversation));
  globalThis.fetch = fetchMock as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.unstubAllEnvs();
});

function postBody(): Record<string, unknown> {
  const call = fetchMock.mock.calls.find(([url]: [string]) => url.includes('/summary-fork'));
  return JSON.parse((call![1] as RequestInit).body as string) as Record<string, unknown>;
}

describe('forkConversationViaServer (PAN-4338)', () => {
  it('POSTs allowPrimary and the explicit callerKind', async () => {
    await forkConversationViaServer(
      'source',
      { forkMode: 'summary', allowPrimary: true, callerKind: 'operator' },
      { pollMs: 0, timeoutMs: 50 },
    );
    expect(postBody()).toMatchObject({ allowPrimary: true, callerKind: 'operator' });
  });

  it('omits allowPrimary and still stamps callerKind when neither is requested', async () => {
    await forkConversationViaServer('source', { forkMode: 'summary' }, { pollMs: 0, timeoutMs: 50 });
    const body = postBody();
    expect(body).not.toHaveProperty('allowPrimary');
    expect(typeof body['callerKind']).toBe('string');
  });

  it('POSTs callerKind agent as given, without forcing allowPrimary', async () => {
    await forkConversationViaServer(
      'source',
      { forkMode: 'summary', callerKind: 'agent' },
      { pollMs: 0, timeoutMs: 50 },
    );
    const body = postBody();
    expect(body).not.toHaveProperty('allowPrimary');
    expect(body['callerKind']).toBe('agent');
  });

  it('POSTs effort only when opts.effort is set (PAN-4254)', async () => {
    await forkConversationViaServer(
      'source',
      { forkMode: 'summary', effort: 'low' },
      { pollMs: 0, timeoutMs: 50 },
    );
    expect(postBody()['effort']).toBe('low');
  });

  it('omits effort when opts.effort is unset (PAN-4254)', async () => {
    await forkConversationViaServer('source', { forkMode: 'summary' }, { pollMs: 0, timeoutMs: 50 });
    expect(postBody()).not.toHaveProperty('effort');
  });

  it('sends skills and packs only when given (PAN-4499)', async () => {
    await forkConversationViaServer(
      'source',
      { forkMode: 'handoff', skills: ['grilling'], packs: ['mattpocock'] },
      { pollMs: 0, timeoutMs: 50 },
    );
    expect(postBody()).toMatchObject({ skills: ['grilling'], packs: ['mattpocock'] });
  });

  it('a flagless request body carries no skills, packs or hold keys (PAN-4499 NFR-1)', async () => {
    await forkConversationViaServer('source', { forkMode: 'summary' }, { pollMs: 0, timeoutMs: 50 });
    const body = postBody();
    expect(body).not.toHaveProperty('skills');
    expect(body).not.toHaveProperty('packs');
    expect(body).not.toHaveProperty('hold');
  });

  it('sends hold only when requested (PAN-4499)', async () => {
    await forkConversationViaServer('source', { forkMode: 'handoff', hold: true }, { pollMs: 0, timeoutMs: 50 });
    expect(postBody()).toMatchObject({ hold: true });
  });
});

function postHeaders(): Record<string, string> {
  const call = fetchMock.mock.calls.find(([url]: [string]) => url.includes('/summary-fork'));
  return (call![1] as RequestInit).headers as Record<string, string>;
}

describe('forkConversationViaServer sender header (PAN-5849)', () => {
  it('sends the managed pane id as x-overdeck-sender', async () => {
    vi.stubEnv('OVERDECK_AGENT_ID', 'conv-flywheel');
    await forkConversationViaServer('source', { forkMode: 'handoff' }, { pollMs: 0, timeoutMs: 50 });
    expect(postHeaders()['x-overdeck-sender']).toBe('conv-flywheel');
  });

  it('sends an operator sender id from an operator shell', async () => {
    vi.stubEnv('OVERDECK_AGENT_ID', '');
    await forkConversationViaServer('source', { forkMode: 'handoff' }, { pollMs: 0, timeoutMs: 50 });
    expect(postHeaders()['x-overdeck-sender']).toMatch(/^conv-operator-/);
    expect(typeof postBody()['callerKind']).toBe('string');
  });
});

describe('forkConversationViaServer onCreated (PAN-6087)', () => {
  it('reports the created conversation once, before the first poll, and never sends the callback', async () => {
    const seen: Array<{ id: number; requestsSoFar: number }> = [];
    await forkConversationViaServer(
      'source',
      { forkMode: 'handoff', onCreated: (conv) => { seen.push({ id: conv.id, requestsSoFar: fetchMock.mock.calls.length }); } },
      { pollMs: 0, timeoutMs: 50 },
    );
    expect(seen).toEqual([{ id: 1, requestsSoFar: 1 }]);
    expect(fetchMock.mock.calls.length).toBeGreaterThan(1);
    expect(postBody()).not.toHaveProperty('onCreated');
  });

  it('does not call it when the server refuses the fork', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 409, json: async () => ({ error: 'already running' }) } as unknown as Response);
    const onCreated = vi.fn();
    await expect(forkConversationViaServer('source', { forkMode: 'handoff', onCreated }, { pollMs: 0, timeoutMs: 50 }))
      .rejects.toThrow('Fork request rejected: already running');
    expect(onCreated).not.toHaveBeenCalled();
  });
});
