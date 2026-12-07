import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AccountClientError,
  claimMcpHostname,
  DEFAULT_ACCOUNT_BASE_URL,
  exchangeAuthorizationCode,
  getMcpRelayEab,
  getMcpRelayTicket,
  getMe,
  platformString,
  pollForToken,
  requestDeviceCode,
  releaseMcpHostname,
  resolveBaseUrl,
  revokeDevice,
  type DeviceCode,
} from '../../../../src/lib/account/client.js';

const BASE_URL = 'https://account.test';
const TOKEN = `odd_${'a'.repeat(64)}`;

function makeCode(overrides: Partial<DeviceCode> = {}): DeviceCode {
  return {
    deviceCode: 'oddc_code',
    userCode: 'ABCD-EFGH',
    verificationUri: `${BASE_URL}/activate`,
    verificationUriComplete: `${BASE_URL}/activate?user_code=ABCDEFGH`,
    expiresIn: 900,
    interval: 5,
    ...overrides,
  };
}

function errorResponse(error: string, extra: Record<string, unknown> = {}): Response {
  return new Response(JSON.stringify({ error, ...extra }), { status: 400 });
}

function rateLimitedResponse(retryAfterS: number): Response {
  return new Response(JSON.stringify({ error: 'rate_limited' }), { status: 429, headers: { 'Retry-After': String(retryAfterS) } });
}

function tokenResponse(): Response {
  return new Response(JSON.stringify({ access_token: 'odd_tok', token_type: 'Bearer', device_id: 'device-1', label: 'Linux device' }), { status: 200 });
}

describe('pollForToken (D-5)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('waits one interval before the first poll and resolves only after three intervals of fake time (ac1)', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(errorResponse('authorization_pending'))
      .mockResolvedValueOnce(errorResponse('authorization_pending'))
      .mockResolvedValueOnce(tokenResponse());
    const promise = pollForToken(BASE_URL, makeCode({ interval: 5 }), { fetch: fetchMock });

    expect(fetchMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(5000);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    await expect(promise).resolves.toEqual({ ok: true, accessToken: 'odd_tok', deviceId: 'device-1', label: 'Linux device' });
  });

  it('every poll carries current_token: the held token, or an empty value when there is none', async () => {
    for (const [currentToken, expected] of [
      ['odd_held', 'odd_held'],
      [null, ''],
      [undefined, ''],
    ] as const) {
      const fetchMock = vi.fn().mockResolvedValueOnce(tokenResponse());
      const promise = pollForToken(BASE_URL, makeCode({ interval: 5 }), { fetch: fetchMock, currentToken });
      await vi.advanceTimersByTimeAsync(5000);
      await promise;
      const body = new URLSearchParams((fetchMock.mock.calls[0] as [string, RequestInit])[1].body as string);
      expect(body.get('current_token'), String(currentToken)).toBe(expected);
      expect(body.get('device_code')).toBe('oddc_code');
    }
  });

  it('polls exactly <base>/oauth/token, refuses redirects, and redacts the held token from an unreachable detail', async () => {
    const held = `odd_${'4'.repeat(64)}`;
    const fetchMock = vi.fn().mockRejectedValue(new TypeError('fetch failed', { cause: { code: 'ECONNRESET', message: `sent ${held} and oddc_code` } }));
    const promise = pollForToken(BASE_URL, makeCode({ interval: 5 }), { fetch: fetchMock, currentToken: held });
    await vi.advanceTimersByTimeAsync(15_000);
    const result = await promise;
    expect(result).toMatchObject({ ok: false, reason: 'unreachable' });
    const detail = (result as { detail: string }).detail;
    expect(detail).toContain('ECONNRESET');
    expect(detail).not.toContain(held);
    expect(detail).not.toContain('oddc_code');
    for (const [url, init] of fetchMock.mock.calls as Array<[string, RequestInit]>) {
      expect(url).toBe(`${BASE_URL}/oauth/token`);
      expect(init.redirect).toBe('error');
    }
  });

  it('sends no poll before 10 seconds elapse after a slow_down with interval 10 (ac1)', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(errorResponse('slow_down', { interval: 10 }))
      .mockResolvedValueOnce(tokenResponse());
    const promise = pollForToken(BASE_URL, makeCode({ interval: 5 }), { fetch: fetchMock });

    await vi.advanceTimersByTimeAsync(5000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(9000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await expect(promise).resolves.toEqual({ ok: true, accessToken: 'odd_tok', deviceId: 'device-1', label: 'Linux device' });
  });

  it('waits the Retry-After seconds on a 429 before polling again (ac2)', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(rateLimitedResponse(7)).mockResolvedValueOnce(tokenResponse());
    const promise = pollForToken(BASE_URL, makeCode({ interval: 5 }), { fetch: fetchMock });

    await vi.advanceTimersByTimeAsync(5000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(6000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await expect(promise).resolves.toEqual({ ok: true, accessToken: 'odd_tok', deviceId: 'device-1', label: 'Linux device' });
  });

  it('maps access_denied and expired_token to their reasons (ac2)', async () => {
    const deniedFetch = vi.fn().mockResolvedValueOnce(errorResponse('access_denied'));
    const deniedPromise = pollForToken(BASE_URL, makeCode({ interval: 5 }), { fetch: deniedFetch });
    await vi.advanceTimersByTimeAsync(5000);
    await expect(deniedPromise).resolves.toEqual({ ok: false, reason: 'access_denied', detail: 'access_denied' });

    const expiredFetch = vi.fn().mockResolvedValueOnce(errorResponse('expired_token'));
    const expiredPromise = pollForToken(BASE_URL, makeCode({ interval: 5 }), { fetch: expiredFetch });
    await vi.advanceTimersByTimeAsync(5000);
    await expect(expiredPromise).resolves.toEqual({ ok: false, reason: 'expired_token', detail: 'expired_token' });
  });

  it('returns the bare error code, not a prefixed message, for an unmapped error', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(errorResponse('invalid_request'));
    const promise = pollForToken(BASE_URL, makeCode({ interval: 5 }), { fetch: fetchMock });
    await vi.advanceTimersByTimeAsync(5000);
    await expect(promise).resolves.toEqual({ ok: false, reason: 'failed', detail: 'invalid_request' });
  });

  it('returns unreachable after three consecutive thrown fetches (ac2)', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error('network down'));
    const promise = pollForToken(BASE_URL, makeCode({ interval: 5 }), { fetch: fetchMock });

    await vi.advanceTimersByTimeAsync(5000);
    await vi.advanceTimersByTimeAsync(5000);
    await vi.advanceTimersByTimeAsync(5000);

    await expect(promise).resolves.toEqual({ ok: false, reason: 'unreachable', detail: 'network down' });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('stops with expired_token once expiresIn seconds have elapsed locally', async () => {
    const fetchMock = vi.fn().mockResolvedValue(errorResponse('authorization_pending'));
    const promise = pollForToken(BASE_URL, makeCode({ interval: 5, expiresIn: 8 }), { fetch: fetchMock });

    await vi.advanceTimersByTimeAsync(5000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5000);

    await expect(promise).resolves.toEqual({ ok: false, reason: 'expired_token', detail: 'The sign-in code expired.' });
  });
});

describe('requestDeviceCode name fields (PAN-5069 FR-9)', () => {
  function deviceCodeResponse(): Response {
    return new Response(JSON.stringify({
      device_code: 'oddc_code', user_code: 'ABCDEFGH', verification_uri: `${BASE_URL}/activate`,
      verification_uri_complete: `${BASE_URL}/activate?user_code=ABCDEFGH`, expires_in: 900, interval: 5,
    }), { status: 200 });
  }

  async function postedForm(input: Parameters<typeof requestDeviceCode>[1]): Promise<URLSearchParams> {
    const fetchMock = vi.fn().mockResolvedValue(deviceCodeResponse());
    await requestDeviceCode(BASE_URL, input, { fetch: fetchMock });
    expect(fetchMock).toHaveBeenCalledWith(`${BASE_URL}/oauth/device/code`, expect.objectContaining({ method: 'POST' }));
    return new URLSearchParams((fetchMock.mock.calls[0]![1] as RequestInit).body as string);
  }

  it('sends client_name and target_name trimmed and cut to 64 characters', async () => {
    const form = await postedForm({ platform: 'node', environmentId: 'env-1', clientName: `  ${'b'.repeat(70)} `, targetName: ' desk mac ' });
    expect(form.get('client_name')).toBe('b'.repeat(64));
    expect(form.get('target_name')).toBe('desk mac');
    expect(form.get('platform')).toBe('node');
    expect(form.get('environment_id')).toBe('env-1');
  });

  it('sends neither field when they are absent or blank', async () => {
    for (const input of [{ platform: 'node', environmentId: 'env-1' }, { platform: 'node', environmentId: 'env-1', clientName: '  ', targetName: '' }]) {
      const form = await postedForm(input);
      expect([...form.keys()].sort()).toEqual(['environment_id', 'platform']);
    }
  });
});

describe('requestDeviceCode pick_machine (PAN-5799 WI-1)', () => {
  function deviceCodeResponse(): Response {
    return new Response(JSON.stringify({
      device_code: 'oddc_code', user_code: 'ABCDEFGH', verification_uri: `${BASE_URL}/activate`,
      verification_uri_complete: `${BASE_URL}/activate?user_code=ABCDEFGH`, expires_in: 900, interval: 5,
    }), { status: 200 });
  }

  async function postedForm(input: Parameters<typeof requestDeviceCode>[1]): Promise<URLSearchParams> {
    const fetchMock = vi.fn().mockResolvedValue(deviceCodeResponse());
    await requestDeviceCode(BASE_URL, input, { fetch: fetchMock });
    return new URLSearchParams((fetchMock.mock.calls[0]![1] as RequestInit).body as string);
  }

  it('sends pick_machine=1 when pickMachine is true', async () => {
    const form = await postedForm({ platform: 'node', environmentId: 'env-1', pickMachine: true });
    expect(form.get('pick_machine')).toBe('1');
  });

  it('sends no pick_machine field when pickMachine is omitted', async () => {
    const form = await postedForm({ platform: 'node', environmentId: 'env-1' });
    expect(form.has('pick_machine')).toBe(false);
  });
});

describe('pollForToken target (PAN-5799 WI-1)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function pollWith(extra: Record<string, unknown>) {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      access_token: 'odd_tok', token_type: 'Bearer', device_id: 'device-1', label: 'Linux device', ...extra,
    }), { status: 200 }));
    const promise = pollForToken(BASE_URL, makeCode({ interval: 5 }), { fetch: fetchMock });
    await vi.advanceTimersByTimeAsync(5000);
    return promise;
  }

  it('returns the target when the token response names one', async () => {
    const outcome = await pollWith({ target_environment_id: 'env-1', target_label: 'studio' });
    expect(outcome).toEqual({
      ok: true, accessToken: 'odd_tok', deviceId: 'device-1', label: 'Linux device',
      target: { environmentId: 'env-1', label: 'studio' },
    });
  });

  it('labels the target with its environment id when target_label is absent', async () => {
    const outcome = await pollWith({ target_environment_id: 'env-1' });
    expect(outcome.ok && outcome.target).toEqual({ environmentId: 'env-1', label: 'env-1' });
  });

  it('has no target key when the token response names no target', async () => {
    const outcome = await pollWith({});
    expect(outcome.ok).toBe(true);
    expect(outcome).not.toHaveProperty('target');
  });
});

describe('resolveBaseUrl (D-2, ac3)', () => {
  it('prefers the flag, then OVERDECK_ACCOUNT_URL, then the default', () => {
    expect(resolveBaseUrl('https://flag.example', { OVERDECK_ACCOUNT_URL: 'https://env.example' } as NodeJS.ProcessEnv)).toBe('https://flag.example');
    expect(resolveBaseUrl(undefined, { OVERDECK_ACCOUNT_URL: 'https://env.example' } as NodeJS.ProcessEnv)).toBe('https://env.example');
    expect(resolveBaseUrl(undefined, {} as NodeJS.ProcessEnv)).toBe(DEFAULT_ACCOUNT_BASE_URL);
  });

  it('accepts http://127.0.0.1:8787 for local dev', () => {
    expect(resolveBaseUrl('http://127.0.0.1:8787', {} as NodeJS.ProcessEnv)).toBe('http://127.0.0.1:8787');
  });

  it('accepts http://localhost:8787 and http://[::1]:8787 for local dev', () => {
    expect(resolveBaseUrl('http://localhost:8787', {} as NodeJS.ProcessEnv)).toBe('http://localhost:8787');
    expect(resolveBaseUrl('http://[::1]:8787', {} as NodeJS.ProcessEnv)).toBe('http://[::1]:8787');
  });

  it('rejects a non-loopback http URL, a URL with a path, and a URL with a query', () => {
    expect(() => resolveBaseUrl('http://example.com', {} as NodeJS.ProcessEnv)).toThrow(AccountClientError);
    expect(() => resolveBaseUrl('https://account.overdeck.ai/foo', {} as NodeJS.ProcessEnv)).toThrow(AccountClientError);
    expect(() => resolveBaseUrl('https://account.overdeck.ai/?x=1', {} as NodeJS.ProcessEnv)).toThrow(AccountClientError);
  });
});

describe('platformString (D-3, ac4)', () => {
  it('returns null for an unsupported platform', () => {
    expect(platformString('freebsd', 'x64')).toBeNull();
  });

  it('returns the joined string for a supported platform/arch', () => {
    expect(platformString('linux', 'x64')).toBe('linux-x64');
  });
});

describe('getMe (ac4)', () => {
  it('maps a 401 { error: "device_revoked" } to an unauthorized result', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ error: 'device_revoked' }), { status: 401 }));
    const result = await getMe(BASE_URL, TOKEN, { fetch: fetchMock });
    expect(result).toEqual({ ok: false, kind: 'unauthorized', error: 'device_revoked' });
  });

  it('returns the parsed Me on 200', async () => {
    const me = { userId: 'u1', githubId: 100, githubLogin: 'octocat', deviceId: 'device-1', access: { status: 'active', expiresAt: null } };
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify(me), { status: 200 }));
    const result = await getMe(BASE_URL, TOKEN, { fetch: fetchMock });
    expect(result).toEqual({ ok: true, me });
  });

  it('surfaces the entitlement from the /v1/me body (PAN-4960 WI-1)', async () => {
    const me = {
      userId: 'u1',
      githubId: 100,
      githubLogin: 'octocat',
      deviceId: 'device-1',
      entitlement: { plan: 'free', storageBytesCap: 5368709120, maxDevices: 3 },
      access: { status: 'active', expiresAt: null },
    };
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify(me), { status: 200 }));
    const result = await getMe(BASE_URL, TOKEN, { fetch: fetchMock });
    expect(result.ok && result.me.entitlement.plan).toBe('free');
  });
});

describe('exchangeAuthorizationCode (PAN-4960 WI-2)', () => {
  const input = { code: 'odc_code', codeVerifier: 'v'.repeat(43), redirectUri: 'http://127.0.0.1:3011/oauth/account/callback' };

  it('posts the authorization_code form to /oauth/token and maps a 200', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(tokenResponse());
    const result = await exchangeAuthorizationCode(BASE_URL, input, { fetch: fetchMock });
    expect(result).toEqual({ ok: true, accessToken: 'odd_tok', deviceId: 'device-1', label: 'Linux device' });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${BASE_URL}/oauth/token`);
    expect(init.method).toBe('POST');
    expect(Object.fromEntries(new URLSearchParams(init.body as string))).toEqual({
      grant_type: 'authorization_code',
      code: 'odc_code',
      code_verifier: input.codeVerifier,
      redirect_uri: input.redirectUri,
      current_token: '',
    });
  });

  it('sends the token this client holds as current_token, in the body only', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(tokenResponse());
    await exchangeAuthorizationCode(BASE_URL, { ...input, currentToken: 'odd_held' }, { fetch: fetchMock });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${BASE_URL}/oauth/token`);
    expect(new URLSearchParams(init.body as string).get('current_token')).toBe('odd_held');
  });

  it('maps 400 access_denied to access_denied', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(errorResponse('access_denied'));
    expect(await exchangeAuthorizationCode(BASE_URL, input, { fetch: fetchMock })).toEqual({ ok: false, reason: 'access_denied', detail: 'access_denied' });
  });

  it('maps 400 invalid_grant to refused with the error code', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(errorResponse('invalid_grant'));
    expect(await exchangeAuthorizationCode(BASE_URL, input, { fetch: fetchMock })).toEqual({ ok: false, reason: 'refused', detail: 'invalid_grant' });
  });

  it('maps a 503 and a thrown fetch to unreachable without leaking the code or verifier', async () => {
    const down = await exchangeAuthorizationCode(BASE_URL, input, { fetch: vi.fn().mockResolvedValueOnce(new Response('', { status: 503 })) });
    expect(down).toEqual({ ok: false, reason: 'unreachable', detail: 'HTTP 503' });
    const thrown = await exchangeAuthorizationCode(BASE_URL, input, { fetch: vi.fn().mockRejectedValueOnce(new Error('ECONNREFUSED')) });
    expect(thrown).toEqual({ ok: false, reason: 'unreachable', detail: 'ECONNREFUSED' });
    for (const result of [down, thrown]) {
      expect(JSON.stringify(result)).not.toContain(input.codeVerifier);
      expect(JSON.stringify(result)).not.toContain(input.code);
    }
  });
});

describe('revokeDevice', () => {
  it('treats 204, 401 and 404 as the device being gone or already invalid', async () => {
    for (const status of [204, 401, 404] as const) {
      const fetchMock = vi.fn().mockResolvedValueOnce(new Response(null, { status }));
      expect(await revokeDevice(BASE_URL, TOKEN, 'device-1', { fetch: fetchMock })).toEqual({ ok: true, status });
    }
  });

  it('reports a network failure as not ok', async () => {
    const fetchMock = vi.fn().mockRejectedValueOnce(new Error('offline'));
    expect(await revokeDevice(BASE_URL, TOKEN, 'device-1', { fetch: fetchMock })).toEqual({ ok: false, detail: 'offline' });
  });
});

describe('describeError via revokeDevice (PAN-5068)', () => {
  it('appends the cause code and message', async () => {
    const fetchMock = vi.fn().mockRejectedValueOnce(new TypeError('fetch failed', { cause: { code: 'ECONNRESET', message: 'socket hang up' } }));
    expect(await revokeDevice(BASE_URL, TOKEN, 'device-1', { fetch: fetchMock })).toEqual({
      ok: false,
      detail: 'fetch failed (ECONNRESET: socket hang up)',
    });
  });

  it('appends only the code when the cause has no message', async () => {
    const fetchMock = vi.fn().mockRejectedValueOnce(new TypeError('fetch failed', { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } }));
    expect(await revokeDevice(BASE_URL, TOKEN, 'device-1', { fetch: fetchMock })).toEqual({
      ok: false,
      detail: 'fetch failed (UND_ERR_CONNECT_TIMEOUT)',
    });
  });

  it('appends only the message when the cause has no code', async () => {
    const fetchMock = vi.fn().mockRejectedValueOnce(new TypeError('fetch failed', { cause: { message: 'socket hang up' } }));
    expect(await revokeDevice(BASE_URL, TOKEN, 'device-1', { fetch: fetchMock })).toEqual({
      ok: false,
      detail: 'fetch failed (socket hang up)',
    });
  });

  it('drops an unusable cause (no string code, empty message)', async () => {
    const fetchMock = vi.fn().mockRejectedValueOnce(new TypeError('fetch failed', { cause: { code: 42, message: '' } }));
    expect(await revokeDevice(BASE_URL, TOKEN, 'device-1', { fetch: fetchMock })).toEqual({ ok: false, detail: 'fetch failed' });
  });

  it('leaves the message bare when there is no cause', async () => {
    const fetchMock = vi.fn().mockRejectedValueOnce(new TypeError('fetch failed'));
    expect(await revokeDevice(BASE_URL, TOKEN, 'device-1', { fetch: fetchMock })).toEqual({ ok: false, detail: 'fetch failed' });
  });

  it('redacts the authorization code and PKCE verifier in exchangeAuthorizationCode, and the device token in revokeDevice', async () => {
    const input = { code: 'odc_code', codeVerifier: 'v'.repeat(43), redirectUri: 'http://127.0.0.1:3011/oauth/account/callback' };
    const codeFetch = vi.fn().mockRejectedValueOnce(
      new TypeError('fetch failed', {
        cause: { code: 'ECONNRESET', message: `request for ${input.code} with ${input.codeVerifier}` },
      }),
    );
    const codeResult = await exchangeAuthorizationCode(BASE_URL, input, { fetch: codeFetch });
    expect(codeResult.ok).toBe(false);
    expect((codeResult as { detail: string }).detail).toContain('ECONNRESET');
    expect((codeResult as { detail: string }).detail).toContain('[redacted]');
    expect((codeResult as { detail: string }).detail).not.toContain(input.code);
    expect((codeResult as { detail: string }).detail).not.toContain(input.codeVerifier);

    const held = `odd_${'5'.repeat(64)}`;
    const heldFetch = vi.fn().mockRejectedValueOnce(new TypeError('fetch failed', { cause: { message: `sent ${held}` } }));
    const heldResult = await exchangeAuthorizationCode(BASE_URL, { ...input, currentToken: held }, { fetch: heldFetch });
    expect((heldResult as { detail: string }).detail).toContain('[redacted]');
    expect((heldResult as { detail: string }).detail).not.toContain(held);
    expect((heldFetch.mock.calls[0] as [string, RequestInit])[1].redirect).toBe('error');

    const tokenFetch = vi.fn().mockRejectedValueOnce(new TypeError('fetch failed', { cause: { message: `rejected TOKEN ${TOKEN}` } }));
    const tokenResult = await revokeDevice(BASE_URL, TOKEN, 'device-1', { fetch: tokenFetch });
    expect(tokenResult).toEqual({ ok: false, detail: expect.stringContaining('[redacted]') });
    expect((tokenResult as { detail: string }).detail).not.toContain(TOKEN);
  });
});

describe('requestDeviceCode retry (PAN-5068)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function deviceCodeResponse(): Response {
    return new Response(
      JSON.stringify({
        device_code: 'oddc_code',
        user_code: 'ABCD-EFGH',
        verification_uri: `${BASE_URL}/activate`,
        verification_uri_complete: `${BASE_URL}/activate?user_code=ABCDEFGH`,
        expires_in: 900,
        interval: 5,
      }),
      { status: 200 },
    );
  }

  function fetchFailed(code: string): TypeError {
    return new TypeError('fetch failed', { cause: { code, message: 'socket hang up' } });
  }

  it('recovers after one failure', async () => {
    const fetchMock = vi.fn().mockRejectedValueOnce(fetchFailed('ECONNRESET')).mockResolvedValueOnce(deviceCodeResponse());
    const promise = requestDeviceCode(BASE_URL, { platform: 'linux-x64', environmentId: 'env-1' }, { fetch: fetchMock });

    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await expect(promise).resolves.toEqual({
      deviceCode: 'oddc_code',
      userCode: 'ABCD-EFGH',
      verificationUri: `${BASE_URL}/activate`,
      verificationUriComplete: `${BASE_URL}/activate?user_code=ABCDEFGH`,
      expiresIn: 900,
      interval: 5,
    });
  });

  it('backs off 1 s then 2 s', async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(fetchFailed('ECONNRESET'))
      .mockRejectedValueOnce(fetchFailed('ECONNRESET'))
      .mockResolvedValueOnce(deviceCodeResponse());
    const promise = requestDeviceCode(BASE_URL, { platform: 'linux-x64', environmentId: 'env-1' }, { fetch: fetchMock });

    await vi.advanceTimersByTimeAsync(1000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1999);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    await expect(promise).resolves.toBeDefined();
  });

  it('throws with the last cause after three failures', async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(fetchFailed('ENOTFOUND'))
      .mockRejectedValueOnce(fetchFailed('ENOTFOUND'))
      .mockRejectedValueOnce(fetchFailed('ECONNRESET'));
    const promise = requestDeviceCode(BASE_URL, { platform: 'linux-x64', environmentId: 'env-1' }, { fetch: fetchMock });

    const settled = expect(promise).rejects.toThrow(AccountClientError);
    await vi.advanceTimersByTimeAsync(3000);
    await settled;

    expect(fetchMock).toHaveBeenCalledTimes(3);
    const error = await promise.catch((err: unknown) => err as Error);
    expect(error.message).toBe('Cannot reach https://account.test: fetch failed (ECONNRESET: socket hang up)');
    expect(error.message).not.toContain('ENOTFOUND');
  });

  it('does not retry an HTTP 503', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response('', { status: 503 }));
    const promise = requestDeviceCode(BASE_URL, { platform: 'linux-x64', environmentId: 'env-1' }, { fetch: fetchMock });

    const settled = expect(promise).rejects.toThrow('Cannot start sign-in at https://account.test: HTTP 503');
    await vi.advanceTimersByTimeAsync(5000);
    await settled;

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('MCP relay client (PAN-5490 W-8)', () => {
  const HOSTNAME = 'abcdefghijk2.mcp.overdeck.ai';
  const ADDON_MESSAGE = 'Public MCP through overdeck.ai needs the relay add-on.';

  function jsonResponse(status: number, body: unknown): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  }

  function fakeFetch(response: Response) {
    return vi.fn<typeof fetch>(async () => response);
  }

  it('claimMcpHostname returns the hostname for 201 and 200', async () => {
    for (const status of [201, 200]) {
      const doFetch = fakeFetch(jsonResponse(status, { hostname: HOSTNAME }));
      expect(await claimMcpHostname(BASE_URL, TOKEN, { fetch: doFetch })).toEqual({ ok: true, hostname: HOSTNAME });
    }
  });

  it('getMcpRelayTicket returns the ticket, hostname and expiry for 200', async () => {
    const doFetch = fakeFetch(jsonResponse(200, { ticket: 'payload.sig', hostname: HOSTNAME, expiresAt: 1_800_000_600_000 }));
    expect(await getMcpRelayTicket(BASE_URL, TOKEN, { fetch: doFetch })).toEqual({
      ok: true,
      ticket: 'payload.sig',
      hostname: HOSTNAME,
      expiresAt: 1_800_000_600_000,
    });
  });

  it('releaseMcpHostname returns ok for 204', async () => {
    const doFetch = fakeFetch(new Response(null, { status: 204 }));
    expect(await releaseMcpHostname(BASE_URL, TOKEN, { fetch: doFetch })).toEqual({ ok: true });
  });

  it('passes relay_addon_required through with the service message', async () => {
    const doFetch = fakeFetch(jsonResponse(403, { error: 'relay_addon_required', message: ADDON_MESSAGE }));
    expect(await claimMcpHostname(BASE_URL, TOKEN, { fetch: doFetch })).toEqual({ ok: false, kind: 'relay_addon_required', message: ADDON_MESSAGE });
  });

  it('maps other service errors to refused with status, error and message', async () => {
    const limit = fakeFetch(jsonResponse(409, { error: 'hostname_limit', message: 'limit message' }));
    expect(await claimMcpHostname(BASE_URL, TOKEN, { fetch: limit })).toEqual({
      ok: false,
      kind: 'refused',
      status: 409,
      error: 'hostname_limit',
      message: 'limit message',
    });
    const noHostname = fakeFetch(jsonResponse(404, { error: 'no_hostname' }));
    expect(await getMcpRelayTicket(BASE_URL, TOKEN, { fetch: noHostname })).toEqual({
      ok: false,
      kind: 'refused',
      status: 404,
      error: 'no_hostname',
      message: null,
    });
    const notConfigured = fakeFetch(jsonResponse(503, { error: 'relay_not_configured' }));
    expect(await getMcpRelayTicket(BASE_URL, TOKEN, { fetch: notConfigured })).toEqual({
      ok: false,
      kind: 'refused',
      status: 503,
      error: 'relay_not_configured',
      message: null,
    });
  });

  it('maps 401 to unauthorized and a non-JSON error to unreachable', async () => {
    const unauthorized = fakeFetch(jsonResponse(401, { error: 'invalid_token' }));
    expect(await releaseMcpHostname(BASE_URL, TOKEN, { fetch: unauthorized })).toEqual({ ok: false, kind: 'unauthorized', error: 'invalid_token' });
    const badGateway = fakeFetch(new Response('<html>Bad gateway</html>', { status: 502 }));
    expect(await claimMcpHostname(BASE_URL, TOKEN, { fetch: badGateway })).toEqual({ ok: false, kind: 'unreachable', detail: 'HTTP 502' });
  });

  it('answers unreachable for a 2xx body of the wrong shape', async () => {
    const doFetch = fakeFetch(jsonResponse(200, { hostname: 7 }));
    expect(await claimMcpHostname(BASE_URL, TOKEN, { fetch: doFetch })).toEqual({ ok: false, kind: 'unreachable', detail: 'invalid response' });
  });

  it('never puts the token into an unreachable detail', async () => {
    const doFetch = vi.fn<typeof fetch>(async () => {
      throw new Error(`connect failed for Bearer ${TOKEN}`);
    });
    const result = await getMcpRelayTicket(BASE_URL, TOKEN, { fetch: doFetch });
    expect(result).toMatchObject({ ok: false, kind: 'unreachable' });
    expect(JSON.stringify(result)).not.toContain(TOKEN);
  });

  it('sends each request with its method, path, Bearer header and redirect: error', async () => {
    const cases = [
      { run: (f: typeof fetch) => claimMcpHostname(BASE_URL, TOKEN, { fetch: f }), method: 'POST', path: '/v1/mcp-hostname' },
      { run: (f: typeof fetch) => releaseMcpHostname(BASE_URL, TOKEN, { fetch: f }), method: 'DELETE', path: '/v1/mcp-hostname' },
      { run: (f: typeof fetch) => getMcpRelayTicket(BASE_URL, TOKEN, { fetch: f }), method: 'POST', path: '/v1/mcp-relay/ticket' },
    ];
    for (const { run, method, path } of cases) {
      const doFetch = fakeFetch(new Response(null, { status: 204 }));
      await run(doFetch);
      expect(doFetch).toHaveBeenCalledWith(`${BASE_URL}${path}`, {
        method,
        headers: { Authorization: `Bearer ${TOKEN}` },
        redirect: 'error',
      });
    }
  });

  describe('getMcpRelayEab (PAN-5495 W-3)', () => {
    it('returns the key id and HMAC key from a 200 answer to POST /v1/mcp-relay/eab with the Bearer token', async () => {
      const doFetch = fakeFetch(jsonResponse(200, { keyId: 'kid-1', hmacKey: 'mac-key' }));
      expect(await getMcpRelayEab(BASE_URL, TOKEN, { fetch: doFetch })).toEqual({ ok: true, keyId: 'kid-1', hmacKey: 'mac-key' });
      expect(doFetch).toHaveBeenCalledWith(`${BASE_URL}/v1/mcp-relay/eab`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${TOKEN}` },
        redirect: 'error',
      });
    });

    it('carries the service message for relay_addon_required', async () => {
      const doFetch = fakeFetch(jsonResponse(403, { error: 'relay_addon_required', message: 'add-on message' }));
      expect(await getMcpRelayEab(BASE_URL, TOKEN, { fetch: doFetch })).toEqual({ ok: false, kind: 'relay_addon_required', message: 'add-on message' });
    });

    it('maps 503 gts_not_configured to refused and a 200 without hmacKey to invalid response', async () => {
      const notConfigured = fakeFetch(jsonResponse(503, { error: 'gts_not_configured' }));
      expect(await getMcpRelayEab(BASE_URL, TOKEN, { fetch: notConfigured })).toEqual({
        ok: false,
        kind: 'refused',
        status: 503,
        error: 'gts_not_configured',
        message: null,
      });
      const noKey = fakeFetch(jsonResponse(200, { keyId: 'kid-1' }));
      expect(await getMcpRelayEab(BASE_URL, TOKEN, { fetch: noKey })).toEqual({ ok: false, kind: 'unreachable', detail: 'invalid response' });
      const emptyId = fakeFetch(jsonResponse(200, { keyId: '', hmacKey: 'mac-key' }));
      expect(await getMcpRelayEab(BASE_URL, TOKEN, { fetch: emptyId })).toEqual({ ok: false, kind: 'unreachable', detail: 'invalid response' });
    });
  });
});
