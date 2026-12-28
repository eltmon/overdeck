/**
 * PAN-7672 WI-2: Google's bearer token. The key pairs are made at run time: a private key or a token
 * written into a fixture would block the push (GitHub push protection).
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Deps } from '../../../../services/connect/src/env.ts';
import { GOOGLE_CERTS_URL, GOOGLE_TIMEOUT_MS, verifyGoogleBearer } from '../../../../services/connect/src/integrations/google-id-token.ts';
import { base64UrlBytes, signingInput } from '../../../../services/connect/src/push/jwt.ts';

const T0 = Date.UTC(2026, 11, 27, 12);
const SECOND = 1_000;
const EXPECTED = { audience: 'https://connect.test/i/google-chat/events', email: 'service-123@gcp-sa-gsuiteaddons.iam.gserviceaccount.com' };

let pair: CryptoKeyPair;
let otherPair: CryptoKeyPair;
let jwk: JsonWebKey;

beforeAll(async () => {
  const make = () =>
    crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']) as Promise<CryptoKeyPair>;
  [pair, otherPair] = await Promise.all([make(), make()]);
  jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
});
afterEach(() => {
  vi.useRealTimers();
});

function harness(answer?: () => Promise<Response>) {
  const state = { now: T0, kids: ['k1'], answer: answer ?? null as null | (() => Promise<Response>) };
  const urls: string[] = [];
  const deps: Deps = {
    now: () => state.now,
    fetch: (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      if (state.answer) return state.answer();
      return Response.json({ keys: state.kids.map((kid) => ({ ...jwk, kid, use: 'sig' })) }, { headers: { 'Cache-Control': 'public, max-age=3600, must-revalidate' } });
    }) as typeof fetch,
    randomBytes: (n) => new Uint8Array(n),
  };
  return { state, urls, deps, check: (token: string) => verifyGoogleBearer(request(`Bearer ${token}`), EXPECTED, deps) };
}

function request(authorization: string | null): Request {
  return new Request(EXPECTED.audience, { method: 'POST', headers: authorization === null ? {} : { Authorization: authorization } });
}

function claims(overrides: Record<string, unknown> = {}, now = T0): Record<string, unknown> {
  const seconds = Math.floor(now / 1000);
  return { iss: 'https://accounts.google.com', aud: EXPECTED.audience, email: EXPECTED.email, email_verified: true, iat: seconds, exp: seconds + 3600, ...overrides };
}
async function token(overrides: Record<string, unknown> = {}, header: Record<string, unknown> = {}, key = pair.privateKey, now = T0): Promise<string> {
  const input = signingInput({ alg: 'RS256', typ: 'JWT', kid: 'k1', ...header }, claims(overrides, now));
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(input));
  return `${input}.${base64UrlBytes(new Uint8Array(signature))}`;
}

describe('verifyGoogleBearer', () => {
  it('accepts a token Google signed for this app and address', async () => {
    const h = harness();
    expect(await h.check(await token())).toBe('ok');
    expect(await h.check(await token({ iss: 'accounts.google.com' }))).toBe('ok');
    const seconds = T0 / 1000;
    expect(await h.check(await token({ iat: seconds + 59, exp: seconds + 3600 }))).toBe('ok');
    expect(await h.check(await token({ iat: seconds - 3600, exp: seconds - 59 }))).toBe('ok');
    expect(h.urls).toEqual([GOOGLE_CERTS_URL]);
  });

  it('refuses every other token as bad_token', async () => {
    const seconds = T0 / 1000;
    const good = await token();
    const [head, body, signature] = good.split('.') as [string, string, string];
    const [, otherBody] = (await token({ sub: 'x' })).split('.') as [string, string, string];
    const bad: Record<string, string> = {
      'signed by another key': await token({}, {}, otherPair.privateKey),
      'changed claims': `${head}.${otherBody}.${signature}`,
      'an empty signature': `${head}.${body}.`,
      'a signature that is not base64': `${head}.${body}.a`,
      'alg none': await token({}, { alg: 'none' }),
      'alg HS256': await token({}, { alg: 'HS256' }),
      'no kid': await token({}, { kid: undefined }),
      'its own key': await token({}, { kid: undefined, jwk, jku: 'https://evil.test/keys' }, otherPair.privateKey),
      'another audience': await token({ aud: 'https://connect.test/' }),
      'a list of audiences': await token({ aud: [EXPECTED.audience] }),
      'another email': await token({ email: 'service-124@gcp-sa-gsuiteaddons.iam.gserviceaccount.com' }),
      'an unverified email': await token({ email_verified: false }),
      'email_verified as text': await token({ email_verified: 'true' }),
      'expired': await token({ exp: seconds - 60 }),
      'no exp': await token({ exp: undefined }),
      'from the future': await token({ iat: seconds + 60 }),
      'another issuer': await token({ iss: 'https://accounts.google.com.evil.test' }),
      'over 4,096 characters': await token({ pad: 'x'.repeat(4_096) }),
      'not a token': 'abc',
    };
    const h = harness();
    for (const [what, value] of Object.entries(bad)) expect(await h.check(value), what).toBe('bad_token');
    for (const header of [null, '', good, `Basic ${good}`]) expect(await verifyGoogleBearer(request(header), EXPECTED, h.deps)).toBe('bad_token');
    expect(h.urls.every((url) => url === GOOGLE_CERTS_URL)).toBe(true);
  });

  it('fetches the keys again for an unknown kid at most once in 60 seconds, and never for a known one inside max-age', async () => {
    const h = harness();
    const rotated = await token({}, { kid: 'k2' });
    expect(await h.check(await token())).toBe('ok');
    h.state.now += 59 * SECOND;
    for (let i = 0; i < 3; i++) expect(await h.check(rotated)).toBe('bad_token');
    expect(h.urls).toHaveLength(1);
    h.state.now += SECOND;
    h.state.kids = ['k1', 'k2'];
    expect(await h.check(rotated)).toBe('ok');
    expect(h.urls).toHaveLength(2);
    for (let i = 0; i < 3; i++) expect(await h.check(await token({}, { kid: `made-up-${i}` }))).toBe('bad_token');
    h.state.now += 3599 * SECOND;
    expect(await h.check(await token({}, {}, pair.privateKey, h.state.now))).toBe('ok');
    expect(h.urls).toHaveLength(2);
    h.state.now += SECOND;
    expect(await h.check(await token({}, {}, pair.privateKey, h.state.now))).toBe('ok');
    expect(h.urls).toHaveLength(3);
  });

  it('answers unavailable, not bad_token, when no key can be read', async () => {
    const answers: Array<() => Promise<Response>> = [
      () => Promise.reject(new Error('network')),
      async () => new Response('{}', { status: 503 }),
      async () => new Response('<html>', { status: 200 }),
      async () => Response.json({ keys: [] }),
    ];
    for (const answer of answers) expect(await harness(answer).check(await token())).toBe('unavailable');

    // A failed refresh for an unknown kid says nothing about that kid; the known key still works.
    const h = harness();
    expect(await h.check(await token())).toBe('ok');
    h.state.now += 60 * SECOND;
    h.state.answer = () => Promise.reject(new Error('network'));
    const rotated = await token({}, { kid: 'k2' });
    expect(await h.check(rotated)).toBe('unavailable');
    expect(await h.check(rotated)).toBe('unavailable');
    expect(h.urls).toHaveLength(2);
    expect(await h.check(await token())).toBe('ok');
  });

  it('gives up after 5 seconds, also when only the body hangs', async () => {
    const good = await token();
    vi.useFakeTimers();
    const hangs: Array<() => Promise<Response>> = [
      () => new Promise<Response>(() => undefined),
      async () => new Response(new ReadableStream({ start: () => undefined }), { status: 200 }),
    ];
    for (const hang of hangs) {
      let answer: string | null = null;
      const pending = harness(hang).check(good).then((value) => (answer = value));
      await vi.advanceTimersByTimeAsync(GOOGLE_TIMEOUT_MS - 1);
      expect(answer).toBeNull();
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(answer).toBe('unavailable');
    }
  });
});
