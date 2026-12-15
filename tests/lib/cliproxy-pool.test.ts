import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const readManagementKey = vi.fn<() => Promise<string | null>>();
vi.mock('../../src/lib/cliproxy.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/cliproxy.js')>();
  return { ...actual, readManagementKey: () => readManagementKey() };
});

const { readPool, listPoolAccounts, setAccountPriority, POOL_REQUEST_TIMEOUT_MS, resetPoolUsageBackoffForTests } =
  await import('../../src/lib/cliproxy-pool.js');

// Built at runtime so no secret-shaped literal is committed.
const MANAGEMENT_KEY = ['mgmt', 'fixture', 'key', '7f3a'].join('-');
const ACCESS_TOKEN = ['access', 'fixture', 'token', '91bc'].join('-');

const CODEX_USAGE = {
  plan_type: 'pro',
  rate_limit: {
    allowed: true,
    limit_reached: false,
    primary_window: {
      used_percent: 9,
      limit_window_seconds: 604800,
      reset_after_seconds: 538625,
      reset_at: 1795217367,
    },
    secondary_window: null,
  },
  rate_limit_reset_credits: 'opaque',
  credits: 'opaque',
  additional_rate_limits: 'opaque',
};

const CLAUDE_USAGE = {
  five_hour: { utilization: 40, resets_at: '2026-11-14T22:00:00.000Z' },
  seven_day: { utilization: 70, resets_at: '2026-11-18T09:00:00.000Z' },
};

interface ApiCallBody {
  auth_index: string;
  method: string;
  url: string;
  header: Record<string, string>;
}

type UsageAnswer = { status_code: number; body: string } | 'hang';

function authFile(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    id: overrides.name,
    provider: 'codex',
    email: 'pool@example.test',
    disabled: false,
    access_token: ACCESS_TOKEN,
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/** A fetch stub that answers the management API by URL and api-call body. */
function stubFetch(files: Record<string, unknown>[], usage: Record<string, UsageAnswer>) {
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/v0/management/auth-files')) return jsonResponse({ files });
    if (url.endsWith('/v0/management/api-call')) {
      const body = JSON.parse(String(init?.body)) as ApiCallBody;
      const answer = usage[body.auth_index];
      if (answer === 'hang') {
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        });
      }
      if (!answer) return jsonResponse({ error: 'unknown' }, 404);
      return jsonResponse(answer);
    }
    if (url.endsWith('/v0/management/auth-files/fields')) return jsonResponse({ status: 'ok' });
    throw new Error(`unexpected fetch ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function apiCallBodies(fetchMock: ReturnType<typeof stubFetch>): ApiCallBody[] {
  return fetchMock.mock.calls
    .filter(([input]) => String(input).endsWith('/api-call'))
    .map(([, init]) => JSON.parse(String(init?.body)) as ApiCallBody);
}

beforeEach(() => {
  readManagementKey.mockResolvedValue(MANAGEMENT_KEY);
  resetPoolUsageBackoffForTests();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  readManagementKey.mockReset();
  resetPoolUsageBackoffForTests();
});

describe('readPool', () => {
  it('returns managementAvailable false when the management key is missing', async () => {
    readManagementKey.mockResolvedValue(null);
    const fetchMock = stubFetch([], {});

    const snapshot = await readPool();

    expect(snapshot.managementAvailable).toBe(false);
    expect(snapshot.accounts).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns managementAvailable false when auth-files answers non-2xx', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ error: 'unauthorized' }, 401)));

    const snapshot = await readPool();

    expect(snapshot).toMatchObject({ managementAvailable: false, accounts: [] });
  });

  it('reads a codex account: weekly window, plan, exhausted false', async () => {
    const fetchMock = stubFetch(
      [authFile({ name: 'codex-primary.json', auth_index: 'a1', priority: 20, id_token: { chatgpt_account_id: 'acct-1' } })],
      { a1: { status_code: 200, body: JSON.stringify(CODEX_USAGE) } },
    );

    const snapshot = await readPool();

    expect(snapshot.managementAvailable).toBe(true);
    const [account] = snapshot.accounts;
    expect(account).toMatchObject({
      name: 'codex-primary.json',
      authIndex: 'a1',
      provider: 'codex',
      plan: 'pro',
      priority: 20,
      exhausted: false,
      error: null,
      usageRead: true,
      weeklyResetsAt: new Date(1795217367 * 1000).toISOString(),
    });
    expect(account.windows).toEqual([{
      label: 'weekly',
      usedPercent: 9,
      resetsAt: new Date(1795217367 * 1000).toISOString(),
      windowSeconds: 604800,
    }]);

    const [call] = apiCallBodies(fetchMock);
    expect(call).toMatchObject({
      auth_index: 'a1',
      method: 'GET',
      url: 'https://chatgpt.com/backend-api/wham/usage',
    });
    expect(call.header).toEqual({
      Authorization: 'Bearer $TOKEN$',
      'OpenAI-Beta': 'codex-1',
      Originator: 'Codex Desktop',
      'Chatgpt-Account-Id': 'acct-1',
    });
  });

  it('labels a short codex window 5-hour and picks the longest window as weekly', async () => {
    const usage = {
      rate_limit: {
        primary_window: { used_percent: 50, limit_window_seconds: 18000, reset_at: 1795000000 },
        secondary_window: { used_percent: 20, limit_window_seconds: 604800, reset_at: 1795500000 },
      },
    };
    stubFetch(
      [authFile({ name: 'codex-a.json', auth_index: 'a1' })],
      { a1: { status_code: 200, body: JSON.stringify(usage) } },
    );

    const [account] = (await readPool()).accounts;

    expect(account.windows.map((window) => window.label)).toEqual(['5-hour', 'weekly']);
    expect(account.weeklyResetsAt).toBe(new Date(1795500000 * 1000).toISOString());
  });

  it('marks codex exhausted when limit_reached is true', async () => {
    const usage = {
      ...CODEX_USAGE,
      rate_limit: { ...CODEX_USAGE.rate_limit, limit_reached: true },
    };
    stubFetch(
      [authFile({ name: 'codex-a.json', auth_index: 'a1' })],
      { a1: { status_code: 200, body: JSON.stringify(usage) } },
    );

    const [account] = (await readPool()).accounts;

    expect(account.exhausted).toBe(true);
  });

  it('marks codex exhausted when a window is at 100 percent', async () => {
    const usage = {
      rate_limit: {
        allowed: true,
        limit_reached: false,
        primary_window: { used_percent: 100, limit_window_seconds: 604800, reset_at: 1795217367 },
      },
    };
    stubFetch(
      [authFile({ name: 'codex-a.json', auth_index: 'a1' })],
      { a1: { status_code: 200, body: JSON.stringify(usage) } },
    );

    expect((await readPool()).accounts[0].exhausted).toBe(true);
  });

  it('reads a claude account with five_hour and seven_day windows', async () => {
    const fetchMock = stubFetch(
      [authFile({ name: 'claude-a.json', auth_index: 'c1', provider: 'claude' })],
      { c1: { status_code: 200, body: JSON.stringify(CLAUDE_USAGE) } },
    );

    const [account] = (await readPool()).accounts;

    expect(account).toMatchObject({
      provider: 'claude',
      plan: null,
      exhausted: false,
      weeklyResetsAt: '2026-11-18T09:00:00.000Z',
    });
    expect(account.windows).toEqual([
      { label: '5-hour', usedPercent: 40, resetsAt: '2026-11-14T22:00:00.000Z', windowSeconds: 18000 },
      { label: 'weekly', usedPercent: 70, resetsAt: '2026-11-18T09:00:00.000Z', windowSeconds: 604800 },
    ]);
    const [call] = apiCallBodies(fetchMock);
    expect(call.url).toBe('https://api.anthropic.com/api/oauth/usage?cedar_ember=1');
    expect(call.header).toEqual({
      Authorization: 'Bearer $TOKEN$',
      'anthropic-beta': 'oauth-2025-04-20',
      'User-Agent': 'claude-code/2.1.273',
    });
  });

  it('keeps a scoped claude window in usage while windows still has weekly (PAN-6054)', async () => {
    const usage = {
      five_hour: null,
      limits: [
        { kind: 'weekly_all', percent: 20, percent_precise: 19.9, severity: 'normal', resets_at: '2026-12-08T18:59:59.786098+00:00' },
        {
          kind: 'weekly_scoped', percent: 1, percent_precise: 0.8, severity: 'normal',
          resets_at: '2026-12-08T18:59:59.786227+00:00', scope: { model: { id: null, display_name: 'Fable' } },
        },
      ],
    };
    stubFetch(
      [authFile({ name: 'claude-a.json', auth_index: 'c1', provider: 'claude' })],
      { c1: { status_code: 200, body: JSON.stringify(usage) } },
    );

    const [account] = (await readPool()).accounts;

    expect(account.usage?.windows.map((window) => window.id)).toEqual(['weekly', 'scoped:fable']);
    expect(account.windows.map((window) => window.label)).toContain('weekly');
    expect(account.weeklyResetsAt).toBe('2026-12-08T18:59:59.786098+00:00');
    expect(account.exhausted).toBe(false);
  });

  it('carries Claude banked reset credits from cedar_ember into usage (PAN-6058)', async () => {
    const usage = {
      limits: [{ kind: 'weekly_all', percent: 20, severity: 'normal', resets_at: '2026-12-08T18:59:59+00:00' }],
      cedar_ember: {
        eligible: true,
        grants: [
          { id: 'g1', resets_left: 1, type: 'full', ends_at: '2099-01-01T00:00:00.000Z', usable_now: true },
          { id: 'g2', resets_left: 2, gives_back_weekly: true, usable_now: true },
        ],
      },
    };
    stubFetch(
      [authFile({ name: 'claude-a.json', auth_index: 'c1', provider: 'claude' })],
      { c1: { status_code: 200, body: JSON.stringify(usage) } },
    );

    const [account] = (await readPool()).accounts;

    expect(account.usage?.resetCredits).toMatchObject({ availableCount: 3, redeemable: false });
  });

  it('does not mark a claude account exhausted when only a model-scoped window is full (PAN-6054)', async () => {
    const usage = {
      limits: [
        { kind: 'weekly_all', percent: 40, severity: 'normal', resets_at: '2026-12-08T18:59:59+00:00' },
        {
          kind: 'weekly_scoped', percent: 100, severity: 'critical',
          resets_at: '2026-12-08T18:59:59+00:00', scope: { model: { id: null, display_name: 'Fable' } },
        },
      ],
    };
    stubFetch(
      [authFile({ name: 'claude-a.json', auth_index: 'c1', provider: 'claude' })],
      { c1: { status_code: 200, body: JSON.stringify(usage) } },
    );

    const [account] = (await readPool()).accounts;

    expect(account.usage?.windows.find((window) => window.id === 'scoped:fable')?.limitReached).toBe(true);
    expect(account.exhausted).toBe(false);
  });

  it('skips the usage read for accounts the caller marks as duplicates (PAN-6054)', async () => {
    const fetchMock = stubFetch(
      [authFile({ name: 'codex-primary.json', auth_index: 'p1' }), authFile({ name: 'codex-b.json', auth_index: 'b1' })],
      { b1: { status_code: 200, body: JSON.stringify(CODEX_USAGE) } },
    );

    const snapshot = await readPool({ skipUsage: (account) => account.name === 'codex-primary.json' });

    expect(apiCallBodies(fetchMock).map((call) => call.auth_index)).toEqual(['b1']);
    expect(snapshot.accounts.map((account) => [account.name, account.usageRead])).toEqual([['codex-primary.json', false], ['codex-b.json', true]]);
  });

  it('skips usage reads for disabled and gemini accounts', async () => {
    const fetchMock = stubFetch(
      [
        authFile({ name: 'codex-off.json', auth_index: 'd1', disabled: true }),
        authFile({ name: 'gemini-primary.json', auth_index: 'g1', provider: 'gemini' }),
      ],
      {},
    );

    const snapshot = await readPool();

    expect(apiCallBodies(fetchMock)).toEqual([]);
    expect(snapshot.accounts.map((account) => [account.name, account.usageRead, account.disabled]))
      .toEqual([['codex-off.json', false, true], ['gemini-primary.json', false, false]]);
  });

  it('a provider 429 marks only that account with an error', async () => {
    stubFetch(
      [
        authFile({ name: 'codex-a.json', auth_index: 'a1' }),
        authFile({ name: 'codex-b.json', auth_index: 'b1' }),
      ],
      {
        a1: { status_code: 429, body: '{"detail":"slow down","secret":"upstream text"}' },
        b1: { status_code: 200, body: JSON.stringify(CODEX_USAGE) },
      },
    );

    const snapshot = await readPool();

    const [a, b] = snapshot.accounts;
    expect(a.error).toBe('HTTP 429 from provider');
    expect(a.windows).toEqual([]);
    expect(b.error).toBeNull();
    expect(b.windows).toHaveLength(1);
    expect(JSON.stringify(snapshot)).not.toContain('upstream text');
  });

  it('reports an unreadable usage body without its text', async () => {
    stubFetch(
      [authFile({ name: 'codex-a.json', auth_index: 'a1' })],
      { a1: { status_code: 200, body: '<html>not json</html>' } },
    );

    const snapshot = await readPool();

    expect(snapshot.accounts[0].error).toBe('unreadable usage response');
    expect(JSON.stringify(snapshot)).not.toContain('not json');
  });

  it('the management key never appears in returned data', async () => {
    stubFetch(
      [
        authFile({ name: 'codex-a.json', auth_index: 'a1', id_token: { chatgpt_account_id: 'acct-1' } }),
        authFile({ name: 'claude-a.json', auth_index: 'c1', provider: 'claude' }),
      ],
      {
        a1: { status_code: 200, body: JSON.stringify(CODEX_USAGE) },
        c1: { status_code: 200, body: JSON.stringify(CLAUDE_USAGE) },
      },
    );

    const serialized = JSON.stringify(await readPool());

    expect(serialized).not.toContain(MANAGEMENT_KEY);
    expect(serialized).not.toContain(ACCESS_TOKEN);
  });

  it('times out a hung api-call after 15 seconds', async () => {
    vi.useFakeTimers();
    stubFetch(
      [
        authFile({ name: 'codex-a.json', auth_index: 'a1' }),
        authFile({ name: 'codex-b.json', auth_index: 'b1' }),
      ],
      {
        a1: 'hang',
        b1: { status_code: 200, body: JSON.stringify(CODEX_USAGE) },
      },
    );

    const pending = readPool();
    let settled = false;
    void pending.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(POOL_REQUEST_TIMEOUT_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const snapshot = await pending;

    expect(snapshot.accounts[0].error).toBe('usage request failed or timed out');
    expect(snapshot.accounts[1].error).toBeNull();
  });
});

describe('listPoolAccounts', () => {
  it('lists accounts without any upstream usage read', async () => {
    const fetchMock = stubFetch(
      [authFile({ name: 'codex-a.json', auth_index: 'a1', priority: 10 })],
      {},
    );

    const list = await listPoolAccounts();

    expect(list.managementAvailable).toBe(true);
    expect(list.accounts).toMatchObject([{ name: 'codex-a.json', priority: 10, usageRead: false }]);
    expect(apiCallBodies(fetchMock)).toEqual([]);
  });
});

describe('setAccountPriority', () => {
  it('sends PATCH auth-files/fields with name and priority', async () => {
    const fetchMock = stubFetch([], {});

    await setAccountPriority('codex-a.json', 20);

    const [input, init] = fetchMock.mock.calls[0];
    expect(String(input)).toMatch(/\/v0\/management\/auth-files\/fields$/);
    expect(init?.method).toBe('PATCH');
    expect(JSON.parse(String(init?.body))).toEqual({ name: 'codex-a.json', priority: 20 });
    expect((init?.headers as Record<string, string>).Authorization).toBe(`Bearer ${MANAGEMENT_KEY}`);
  });

  it('throws a CliproxyError without the key on a non-2xx answer', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ error: 'nope' }, 500)));

    const error = await setAccountPriority('codex-a.json', 20).catch((err: unknown) => err);

    expect(error).toMatchObject({ _tag: 'CliproxyError', operation: 'set-priority' });
    expect(String((error as Error).message)).toContain('HTTP 500');
    expect(JSON.stringify(error)).not.toContain(MANAGEMENT_KEY);
  });
});

describe('readPool against an external hub (PAN-6055)', () => {
  const HUB = 'https://hub.example.ts.net:8318';
  const HUB_KEY = ['hub', 'fixture', 'key', '2c4e'].join('-');

  it('sends every request to the hub with its key, refusing redirects, and never reads the local key', async () => {
    const fetchMock = stubFetch(
      [authFile({ name: 'codex-a.json', auth_index: 'a1' })],
      { a1: { status_code: 200, body: JSON.stringify(CODEX_USAGE) } },
    );

    const snapshot = await readPool({ baseUrl: HUB, managementKey: HUB_KEY, readGrok: true });

    expect(snapshot.managementAvailable).toBe(true);
    expect(readManagementKey).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls.map(([input]) => String(input))).toEqual([
      `${HUB}/v0/management/auth-files`,
      `${HUB}/v0/management/api-call`,
    ]);
    for (const [, init] of fetchMock.mock.calls) {
      expect(init?.redirect).toBe('error');
      expect((init?.headers as Record<string, string>)['Authorization']).toBe(`Bearer ${HUB_KEY}`);
    }
  });

  it('reads a Grok account through api-call with the billing URL', async () => {
    const fetchMock = stubFetch(
      [authFile({ name: 'xai-a.json', auth_index: 'g1', provider: 'xai' })],
      { g1: { status_code: 200, body: JSON.stringify({ credits: { used: 300, limit: 1000, period: 'weekly' } }) } },
    );

    const [account] = (await readPool({ baseUrl: HUB, managementKey: HUB_KEY, readGrok: true })).accounts;

    const [call] = apiCallBodies(fetchMock);
    expect(call).toMatchObject({ auth_index: 'g1', url: 'https://cli-chat-proxy.grok.com/v1/billing?format=credits' });
    expect(call.header).toEqual({ Authorization: 'Bearer $TOKEN$' });
    expect(account.usage?.windows).toEqual([expect.objectContaining({ id: 'weekly', label: 'Weekly credits', usedPercent: 30 })]);
  });

  it('does not read Grok accounts in the local pool', async () => {
    const fetchMock = stubFetch([authFile({ name: 'xai-a.json', auth_index: 'g1', provider: 'xai' })], {});
    await readPool();
    expect(apiCallBodies(fetchMock)).toEqual([]);
  });

  it('reports a rejected key and an unreachable hub', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ error: 'unauthorized' }, 401)));
    expect(await readPool({ baseUrl: HUB, managementKey: HUB_KEY })).toMatchObject({ managementAvailable: false, managementError: 'rejected' });

    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('fetch failed: redirect mode is set to error'); }));
    expect(await readPool({ baseUrl: HUB, managementKey: HUB_KEY })).toMatchObject({ managementAvailable: false, managementError: 'unreachable' });
  });

  it('stops a hub read when its signal aborts', async () => {
    const fetchMock = stubFetch([authFile({ name: 'codex-a.json', auth_index: 'a1' })], { a1: 'hang' });
    const controller = new AbortController();
    const reading = readPool({ baseUrl: HUB, managementKey: HUB_KEY, signal: controller.signal });
    await vi.waitFor(() => expect(apiCallBodies(fetchMock)).toHaveLength(1));
    controller.abort();
    const snapshot = await reading;
    expect(snapshot.accounts[0]).toMatchObject({ error: 'usage request failed or timed out' });
    expect(await readPool({ baseUrl: HUB, managementKey: HUB_KEY, signal: controller.signal })).toMatchObject({
      managementAvailable: false, managementError: 'unreachable',
    });
  });

  it('never follows a 302 from a real hub to its target', async () => {
    vi.unstubAllGlobals();
    const { createServer } = await import('node:http');
    let targetHits = 0;
    const target = createServer((_req, res) => { targetHits += 1; res.end('{"files":[]}'); });
    await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
    const targetPort = (target.address() as { port: number }).port;
    const hub = createServer((_req, res) => {
      res.writeHead(302, { Location: `http://127.0.0.1:${targetPort}/v0/management/auth-files` });
      res.end();
    });
    await new Promise<void>((resolve) => hub.listen(0, '127.0.0.1', resolve));
    const hubPort = (hub.address() as { port: number }).port;
    try {
      const snapshot = await readPool({ baseUrl: `http://127.0.0.1:${hubPort}`, managementKey: HUB_KEY });
      expect(snapshot).toMatchObject({ managementAvailable: false, managementError: 'unreachable' });
      expect(targetHits).toBe(0);
    } finally {
      await new Promise((resolve) => hub.close(resolve));
      await new Promise((resolve) => target.close(resolve));
    }
  });
});
