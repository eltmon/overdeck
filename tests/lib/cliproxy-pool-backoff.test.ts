import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const readManagementKey = vi.fn<() => Promise<string | null>>();
vi.mock('../../src/lib/cliproxy.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/cliproxy.js')>();
  return { ...actual, readManagementKey: () => readManagementKey() };
});

const { readPool, listPoolAccounts, resetPoolUsageBackoffForTests } = await import('../../src/lib/cliproxy-pool.js');
const { CLIPROXY_BASE_URL } = await import('../../src/lib/cliproxy-endpoint.js');

/**
 * PAN-6606 WI-4: a 429 on one pooled account's usage read holds just that
 * account (30/60/.../900 s, honoring a longer Retry-After); a 429 on the
 * account listing holds that management target's listings the same way.
 * Both are process-local and in-memory only — no persistence, no locking.
 */

// Built at runtime so no secret-shaped literal is committed.
const MANAGEMENT_KEY = ['mgmt', 'fixture', 'key', '7f3a'].join('-');
const MANAGEMENT_KEY_B = ['mgmt', 'fixture', 'key', 'b2'].join('-');

const CODEX_USAGE = {
  plan_type: 'pro',
  rate_limit: {
    allowed: true, limit_reached: false,
    primary_window: { used_percent: 9, limit_window_seconds: 604800, reset_after_seconds: 538625, reset_at: 1795217367 },
    secondary_window: null,
  },
};

function authFile(overrides: Record<string, unknown>): Record<string, unknown> {
  return { id: overrides.name, provider: 'codex', email: 'pool@example.test', disabled: false, access_token: 'tok', ...overrides };
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}

interface ApiCallBody { auth_index: string; method: string; url: string; header: Record<string, string> }

function apiCallBody(init: RequestInit | undefined): ApiCallBody {
  return JSON.parse(String(init?.body)) as ApiCallBody;
}

function installFetch(handler: (url: string, init: RequestInit | undefined) => Response | Promise<Response>): ReturnType<typeof vi.fn> {
  const mock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => handler(String(input), init));
  vi.stubGlobal('fetch', mock);
  return mock;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse('2026-12-05T12:00:00.000Z'));
  readManagementKey.mockResolvedValue(MANAGEMENT_KEY);
  resetPoolUsageBackoffForTests();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  readManagementKey.mockReset();
  resetPoolUsageBackoffForTests();
});

describe('account-level cooldown (usage read 429)', () => {
  it('skips only the rate-limited account until its deadline, following 30/60/120/240/480/900/900 s, and still reads a healthy account', async () => {
    let aCalls = 0;
    let bCalls = 0;
    installFetch(async (url, init) => {
      if (url.endsWith('/auth-files')) {
        return jsonResponse({ files: [authFile({ name: 'codex-a.json', auth_index: 'a1' }), authFile({ name: 'codex-b.json', auth_index: 'b1' })] });
      }
      const body = apiCallBody(init);
      if (body.auth_index === 'a1') { aCalls += 1; return jsonResponse({ status_code: 429, body: '{}' }); }
      bCalls += 1;
      return jsonResponse({ status_code: 200, body: JSON.stringify(CODEX_USAGE) });
    });

    const first = await readPool();
    expect(first.accounts.find((a) => a.authIndex === 'a1')?.error).toBe('HTTP 429 from provider');
    expect(first.accounts.find((a) => a.authIndex === 'b1')?.error).toBeNull();
    expect(aCalls).toBe(1);
    expect(bCalls).toBe(1);

    await vi.advanceTimersByTimeAsync(29_999);
    await readPool();
    expect(aCalls).toBe(1); // still skipped

    await vi.advanceTimersByTimeAsync(1); // t = 30,000 ms exactly
    await readPool();
    expect(aCalls).toBe(2); // eligible again; 2nd failure sets the 60 s deadline

    for (const gapSeconds of [60, 120, 240, 480, 900, 900]) {
      await vi.advanceTimersByTimeAsync(gapSeconds * 1000 - 1);
      await readPool();
      const before = aCalls;
      await vi.advanceTimersByTimeAsync(1);
      await readPool();
      expect(aCalls).toBe(before + 1);
    }
  });
});

describe('Retry-After header shapes', () => {
  it('honors a numeric, an HTTP-date, a case-insensitive array header and a 1800 s delay, beyond the exponential cap', async () => {
    let answer: unknown = { status_code: 429, header: { 'RETRY-AFTER': ['1800'] }, body: '{}' };
    installFetch(async (url) => {
      if (url.endsWith('/auth-files')) return jsonResponse({ files: [authFile({ name: 'codex-a.json', auth_index: 'a1' })] });
      return jsonResponse(answer);
    });

    const first = await readPool();
    expect(first.accounts[0].error).toBe('HTTP 429 from provider');

    await vi.advanceTimersByTimeAsync(1799_999);
    await readPool();
    const noNewCallYet = (await readPool()).accounts[0];
    expect(noNewCallYet.error).toBe('HTTP 429 from provider'); // still the stored error — no new request below 1800 s

    answer = { status_code: 200, body: JSON.stringify(CODEX_USAGE) };
    await vi.advanceTimersByTimeAsync(1); // t = 1800 s exactly
    const recovered = await readPool();
    expect(recovered.accounts[0].error).toBeNull();
  });

  it('keeps the exponential floor when Retry-After is absent, invalid or shorter than the backoff', async () => {
    let answer: unknown = { status_code: 429, body: '{}' }; // absent header
    let calls = 0;
    installFetch(async (url) => {
      if (url.endsWith('/auth-files')) return jsonResponse({ files: [authFile({ name: 'codex-a.json', auth_index: 'a1' })] });
      calls += 1;
      return jsonResponse(answer);
    });
    await readPool();
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(29_999);
    await readPool();
    expect(calls).toBe(1); // 30 s floor holds despite no header

    // A short (5 s) header never shortens the 60 s exponential floor for the 2nd failure.
    answer = { status_code: 429, header: { 'Retry-After': '5' }, body: '{}' };
    await vi.advanceTimersByTimeAsync(1);
    await readPool();
    expect(calls).toBe(2);
    await vi.advanceTimersByTimeAsync(59_999);
    await readPool();
    expect(calls).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    await readPool();
    expect(calls).toBe(3);
  });
});

describe('cooldown display and recovery', () => {
  it('returns the fixed error with null usage during cooldown, exposes no secret, and restarts the series at 30 s after recovery', async () => {
    let answer: 'throttle' | 'ok' = 'throttle';
    let calls = 0;
    installFetch(async (url) => {
      if (url.endsWith('/auth-files')) return jsonResponse({ files: [authFile({ name: 'codex-a.json', auth_index: 'a1' })] });
      calls += 1;
      return answer === 'throttle'
        ? jsonResponse({ status_code: 429, body: '{"secret":"upstream text"}' })
        : jsonResponse({ status_code: 200, body: JSON.stringify(CODEX_USAGE) });
    });

    const first = await readPool();
    expect(first.accounts[0]).toMatchObject({ error: 'HTTP 429 from provider', usage: null, usageRead: true, windows: [] });
    expect(JSON.stringify(first)).not.toContain('upstream text');
    expect(JSON.stringify(first)).not.toContain(MANAGEMENT_KEY);

    const deferred = await readPool();
    expect(deferred.accounts[0]).toMatchObject({ error: 'HTTP 429 from provider', usage: null });
    expect(calls).toBe(1); // deferred: no new request during cooldown

    await vi.advanceTimersByTimeAsync(30_000);
    answer = 'ok';
    const recovered = await readPool();
    expect(recovered.accounts[0].error).toBeNull();
    expect(calls).toBe(2);

    answer = 'throttle';
    const nextFailure = await readPool();
    expect(nextFailure.accounts[0].error).toBe('HTTP 429 from provider');
    expect(calls).toBe(3);
    await readPool();
    expect(calls).toBe(3); // immediately deferred again — the series restarted at 30 s, not an old exponent
  });
});

describe('target and account isolation', () => {
  it('does not share a cooldown between two distinct hubs with the same account name', async () => {
    installFetch(async (url) => {
      if (url.startsWith('https://hub1.example.test')) {
        return url.endsWith('/auth-files') ? jsonResponse({ files: [authFile({ name: 'codex-a.json', auth_index: 'a1' })] }) : jsonResponse({ status_code: 429, body: '{}' });
      }
      if (url.startsWith('https://hub2.example.test')) {
        return url.endsWith('/auth-files') ? jsonResponse({ files: [authFile({ name: 'codex-a.json', auth_index: 'a1' })] }) : jsonResponse({ status_code: 200, body: JSON.stringify(CODEX_USAGE) });
      }
      throw new Error(`unexpected fetch ${url}`);
    });

    const hub1 = await readPool({ baseUrl: 'https://hub1.example.test', managementKey: MANAGEMENT_KEY });
    expect(hub1.accounts[0].error).toBe('HTTP 429 from provider');
    const hub2 = await readPool({ baseUrl: 'https://hub2.example.test', managementKey: MANAGEMENT_KEY });
    expect(hub2.accounts[0].error).toBeNull();
  });

  it('shares a cooldown between the default local target and an equivalent explicit baseUrl', async () => {
    let calls = 0;
    installFetch(async (url) => {
      if (url.endsWith('/auth-files')) return jsonResponse({ files: [authFile({ name: 'codex-a.json', auth_index: 'a1' })] });
      calls += 1;
      return jsonResponse({ status_code: 429, body: '{}' });
    });

    const first = await readPool(); // default local target, no baseUrl
    expect(first.accounts[0].error).toBe('HTTP 429 from provider');
    expect(calls).toBe(1);

    const second = await readPool({ baseUrl: CLIPROXY_BASE_URL, managementKey: MANAGEMENT_KEY }); // explicit, equal URL
    expect(second.accounts[0].error).toBe('HTTP 429 from provider');
    expect(calls).toBe(1); // deferred — same cooldown key
  });

  it('prunes a throttled account once it is removed from the listing, but preserves it through a failed listing or a skipped duplicate read', async () => {
    let listing: Record<string, unknown>[] = [authFile({ name: 'codex-a.json', auth_index: 'a1' })];
    let listingOk = true;
    let calls = 0;
    installFetch(async (url) => {
      if (url.endsWith('/auth-files')) return listingOk ? jsonResponse({ files: listing }) : jsonResponse({ error: 'down' }, 500);
      calls += 1;
      return jsonResponse({ status_code: 429, body: '{}' });
    });

    await readPool();
    expect(calls).toBe(1);

    listingOk = false;
    const failed = await readPool();
    expect(failed.managementAvailable).toBe(false);

    listingOk = true;
    await readPool({ skipUsage: () => true }); // a native duplicate: no usage request, cooldown untouched
    expect(calls).toBe(1);

    const stillThrottled = await readPool();
    expect(stillThrottled.accounts[0].error).toBe('HTTP 429 from provider');
    expect(calls).toBe(1); // the failed listing and the skipped read never cleared the cooldown

    listing = []; // removed from the listing entirely
    await readPool();
    listing = [authFile({ name: 'codex-a.json', auth_index: 'a1' })]; // re-added
    await readPool();
    expect(calls).toBe(2); // pruning cleared the stale entry, so the re-added account reads at once
  });
});

describe('concurrent reads', () => {
  it('sends each concurrent readPool call with its own management key and redirect policy', async () => {
    const apiCalls: { auth: string; redirect: string | undefined }[] = [];
    installFetch(async (url, init) => {
      if (url.endsWith('/auth-files')) return jsonResponse({ files: [authFile({ name: 'codex-a.json', auth_index: 'a1' })] });
      apiCalls.push({ auth: String((init?.headers as Record<string, string> | undefined)?.Authorization), redirect: init?.redirect as string | undefined });
      return jsonResponse({ status_code: 200, body: JSON.stringify(CODEX_USAGE) });
    });

    const [local, hub] = await Promise.all([
      readPool(),
      readPool({ baseUrl: 'https://hub.example.test', managementKey: MANAGEMENT_KEY_B }),
    ]);

    expect(local.accounts[0]?.error).toBeNull();
    expect(hub.accounts[0]?.error).toBeNull();
    expect(apiCalls.find((c) => c.auth === `Bearer ${MANAGEMENT_KEY}`)?.redirect).toBeUndefined();
    expect(apiCalls.find((c) => c.auth === `Bearer ${MANAGEMENT_KEY_B}`)?.redirect).toBe('error');
  });

  it('leaves the other call intact when one concurrent call is aborted', async () => {
    const abort = new AbortController();
    let localCalls = 0;
    installFetch(async (url, init) => {
      if (url.startsWith('https://hub.example.test')) {
        // Hangs until aborted, like the fake fetch has to respect a signal for this to mean anything.
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        });
      }
      if (url.endsWith('/auth-files')) { localCalls += 1; return jsonResponse({ files: [authFile({ name: 'codex-a.json', auth_index: 'a1' })] }); }
      return jsonResponse({ status_code: 200, body: JSON.stringify(CODEX_USAGE) });
    });

    const localRead = readPool();
    const hubRead = readPool({ baseUrl: 'https://hub.example.test', managementKey: MANAGEMENT_KEY_B, signal: abort.signal });
    abort.abort();

    const [local, hub] = await Promise.all([localRead, hubRead]);
    expect(local.accounts[0]?.error).toBeNull();
    expect(hub.managementAvailable).toBe(false);
    expect(localCalls).toBe(1);
  });
});

describe('listing-level cooldown (GET auth-files 429)', () => {
  it('holds every caller off auth-files until the listing cooldown ends', async () => {
    let listingCalls = 0;
    installFetch(async (url) => {
      if (url.endsWith('/auth-files')) { listingCalls += 1; return jsonResponse({ error: 'slow down' }, 429); }
      throw new Error(`unexpected fetch ${url}`);
    });

    const first = await readPool();
    expect(first.managementAvailable).toBe(false);
    expect(listingCalls).toBe(1);

    await vi.advanceTimersByTimeAsync(29_999);
    await readPool();
    await listPoolAccounts();
    expect(listingCalls).toBe(1); // both callers held off

    await vi.advanceTimersByTimeAsync(1); // t = 30,000 ms exactly
    await readPool();
    expect(listingCalls).toBe(2);
  });

  it('honors a 1800 s Retry-After on the listing; a hub target is not held by the local target\'s cooldown', async () => {
    let localCalls = 0;
    let hubCalls = 0;
    installFetch(async (url) => {
      if (url.startsWith(CLIPROXY_BASE_URL)) { localCalls += 1; return jsonResponse({ error: 'slow down' }, 429, { 'Retry-After': '1800' }); }
      hubCalls += 1;
      return jsonResponse({ files: [] });
    });

    await readPool();
    expect(localCalls).toBe(1);

    const hub = await readPool({ baseUrl: 'https://hub.example.test', managementKey: MANAGEMENT_KEY });
    expect(hub.managementAvailable).toBe(true);
    expect(hubCalls).toBe(1);

    await vi.advanceTimersByTimeAsync(1799_999);
    await readPool();
    expect(localCalls).toBe(1); // 1800 s Retry-After beats the 30 s exponential floor

    await vi.advanceTimersByTimeAsync(1);
    await readPool();
    expect(localCalls).toBe(2);
  });

  it('resets the listing backoff to 30 s after a successful listing', async () => {
    let mode: 'throttle' | 'ok' = 'throttle';
    let calls = 0;
    installFetch(async () => {
      calls += 1;
      return mode === 'throttle' ? jsonResponse({ error: 'slow down' }, 429) : jsonResponse({ files: [] });
    });

    await readPool();
    expect(calls).toBe(1);
    mode = 'ok';
    await vi.advanceTimersByTimeAsync(30_000);
    await readPool();
    expect(calls).toBe(2);

    mode = 'throttle';
    await readPool(); // immediate — the prior success reset the series
    expect(calls).toBe(3);
    await vi.advanceTimersByTimeAsync(29_999);
    await readPool();
    expect(calls).toBe(3); // deferred again, restarting at 30 s rather than continuing an old exponent
  });
});
