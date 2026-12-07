import { createHash, randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createIdentityClient, s256 } from '../../../../../services/mcp-relay/src/gateway/identity.ts';

const ORIGIN = 'https://mcp.overdeck.ai';
const ACCOUNT = 'https://account.example.test';

interface Captured {
  url: string;
  init: RequestInit;
}

function client(respond: (captured: Captured) => Promise<Response> | Response) {
  const calls: Captured[] = [];
  const secret = randomBytes(32).toString('base64');
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const captured = { url: String(input), init: init ?? {} };
    calls.push(captured);
    return respond(captured);
  }) as typeof fetch;
  return { calls, secret, identity: createIdentityClient({ accountUrl: ACCOUNT, secret, origin: ORIGIN, fetch: fetchFn }) };
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const GOOD = { userId: 'user-1', githubLogin: 'tester', email: 'tester@example.test', emailVerified: true };

afterEach(() => {
  vi.useRealTimers();
});

describe('account identity client (PAN-6243 WI-11)', () => {
  it('builds the start URL with the callback, state and S256 challenge', () => {
    const { identity } = client(() => json(500, {}));
    const url = new URL(identity.startUrl('0'.repeat(32), 'challenge-abc'));
    expect(url.origin + url.pathname).toBe(`${ACCOUNT}/auth/mcp-gateway`);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      redirect_uri: `${ORIGIN}/oauth/account-callback`,
      state: '0'.repeat(32),
      code_challenge: 'challenge-abc',
      code_challenge_method: 'S256',
    });
  });

  it('redeems with the bearer secret, the form fields and the exact redirect_uri', async () => {
    const { identity, calls, secret } = client(() => json(200, GOOD));
    await expect(identity.redeem('code-1', 'verifier-1')).resolves.toEqual({
      ok: true,
      identity: { userId: 'user-1', githubLogin: 'tester', email: 'tester@example.test' },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`${ACCOUNT}/v1/mcp-gateway/identity`);
    expect(calls[0]!.init.method).toBe('POST');
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers.authorization).toBe(`Bearer ${secret}`);
    expect(headers['content-type']).toBe('application/x-www-form-urlencoded');
    expect(Object.fromEntries(new URLSearchParams(String(calls[0]!.init.body)))).toEqual({
      code: 'code-1',
      code_verifier: 'verifier-1',
      redirect_uri: 'https://mcp.overdeck.ai/oauth/account-callback',
    });
  });

  it('maps each answer to a result', async () => {
    const cases: Array<[Response | (() => never), string]> = [
      [json(400, { error: 'access_denied' }), 'access_denied'],
      [json(400, { error: 'invalid_grant' }), 'invalid_grant'],
      [json(400, { error: 'something_else' }), 'invalid_grant'],
      [json(401, { error: 'unauthorized' }), 'unavailable'],
      [json(503, {}), 'unavailable'],
      [json(200, { ...GOOD, emailVerified: false }), 'unavailable'],
      [json(200, { ...GOOD, userId: undefined }), 'unavailable'],
      [json(200, { ...GOOD, email: 'no-at-sign' }), 'unavailable'],
      [new Response('not json', { status: 200 }), 'unavailable'],
      [
        () => {
          throw new TypeError('network down');
        },
        'unavailable',
      ],
    ];
    for (const [answer, reason] of cases) {
      const { identity } = client(() => (typeof answer === 'function' ? answer() : answer));
      await expect(identity.redeem('c', 'v')).resolves.toEqual({ ok: false, reason });
    }
  });

  it('resolves unavailable when the account service hangs for 10 s', async () => {
    vi.useFakeTimers();
    let aborted = false;
    const { identity } = client(
      ({ init }) =>
        new Promise<Response>(() => {
          init.signal?.addEventListener('abort', () => {
            aborted = true;
          });
        }),
    );
    const result = identity.redeem('c', 'v');
    await vi.advanceTimersByTimeAsync(9_999);
    let settled = false;
    void result.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toEqual({ ok: false, reason: 'unavailable' });
    expect(aborted).toBe(true);
  });

  it('computes PKCE S256', () => {
    const verifier = 'a'.repeat(64);
    expect(s256(verifier)).toBe(createHash('sha256').update(verifier).digest('base64url'));
  });
});
