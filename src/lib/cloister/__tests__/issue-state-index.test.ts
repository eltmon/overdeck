import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../dashboard-client/agent-credential.js', () => ({ dashboardAuthHeaders: () => ({ 'x-test': 'token' }) }));

import { readIssueStates, setIssueStatesReader } from '../issue-state-index.js';

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe('readIssueStates (PAN-7396)', () => {
  it('uses the reader of its own process, with each issue once', async () => {
    const reader = vi.fn(() => new Map([['PAN-1', 'open' as const]]));
    const release = setIssueStatesReader(reader);
    expect(await readIssueStates(['pan-1', 'PAN-1', ' '])).toEqual(new Map([['PAN-1', 'open']]));
    expect(reader).toHaveBeenCalledExactlyOnceWith(['PAN-1']);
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
