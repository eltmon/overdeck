import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../dashboard-client/agent-credential.js', () => ({ dashboardAuthHeaders: () => ({ 'x-test': 'token' }) }));

import { readIssueStates, readKnownPipelineMembership, setIssueStatesReader, setPipelineMembershipReader } from '../issue-state-index.js';

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe('readIssueStates (PAN-7396)', () => {
  it('uses the reader of its own process, with each issue once', async () => {
    const reader = vi.fn(() => new Map([['PAN-1', 'open' as const]]));
    const release = setIssueStatesReader(reader);
    expect(await readIssueStates(['pan-1', 'PAN-1', ' '])).toEqual(new Map([['PAN-1', 'open']]));
    expect(reader).toHaveBeenCalledExactlyOnceWith(['PAN-1'], {});
    release();
    expect(await readIssueStates(['PAN-1'])).toBeNull();
  });

  it('asks the dashboard for 200 issues in a request, and knows nothing when one fails', async () => {
    vi.stubEnv('VITEST', '');
    vi.stubEnv('OVERDECK_INTERNAL_DASHBOARD_URL', 'http://127.0.0.1:1');
    const fetchMock = vi.fn(async (url: URL) => Response.json({ states: Object.fromEntries(url.searchParams.get('ids')!.split(',').map((id) => [id, 'closed'])) }));
    vi.stubGlobal('fetch', fetchMock);
    const ids = Array.from({ length: 450 }, (_, index) => `PAN-${index + 1}`);

    const states = await readIssueStates(ids);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(String(fetchMock.mock.calls[0]![0])).toMatch(/^http:\/\/127\.0\.0\.1:1\/api\/issues\/states\?ids=PAN-1%2C/);
    expect(states?.size).toBe(450);

    fetchMock.mockResolvedValueOnce(new Response('', { status: 503 }));
    expect(await readIssueStates(ids)).toBeNull();
  });
});

describe('readKnownPipelineMembership', () => {
  it('gives what the dashboard holds, and null when it does not know or does not answer', async () => {
    // Nobody registered a reader, and a test never asks the dashboard of this machine.
    expect(await readKnownPipelineMembership('PAN-1')).toBeNull();
    const reader = vi.fn((issueId: string): boolean | null => ({ 'PAN-1': true, 'PAN-2': false })[issueId] ?? null);
    const release = setPipelineMembershipReader(reader);
    expect([await readKnownPipelineMembership(' pan-1 '), await readKnownPipelineMembership('PAN-2'), await readKnownPipelineMembership('PAN-3')]).toEqual([true, false, null]);
    reader.mockImplementation(() => { throw new Error('down'); });
    expect(await readKnownPipelineMembership('PAN-1')).toBeNull();
    release();
  });

  it('asks the dashboard from another process, and knows nothing without its answer', async () => {
    vi.stubEnv('VITEST', '');
    vi.stubEnv('OVERDECK_INTERNAL_DASHBOARD_URL', 'http://127.0.0.1:1');
    const fetchMock = vi.fn(async (_url: URL) => Response.json({ states: {}, inPipeline: { 'PAN-1': true } }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await readKnownPipelineMembership('pan-1')).toBe(true);
    expect(String(fetchMock.mock.calls[0]![0])).toBe('http://127.0.0.1:1/api/issues/states?ids=PAN-1&pipeline=1');
    // The dashboard leaves out what it does not know; an older one does not answer the question at all.
    for (const answer of [Response.json({ states: {}, inPipeline: {} }), Response.json({ states: {} }), new Response('', { status: 503 })]) {
      fetchMock.mockResolvedValueOnce(answer);
      expect(await readKnownPipelineMembership('PAN-1')).toBeNull();
    }
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));
    expect(await readKnownPipelineMembership('PAN-1')).toBeNull();
  });
});
