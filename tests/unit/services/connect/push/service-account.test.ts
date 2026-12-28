/** PAN-7717 WI-1: the service account and the token cache that Firebase push and Google Chat share. */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { base64UrlToBytes } from '../../../../../services/connect/src/push/jwt.ts';
import type { ServiceAccount } from '../../../../../services/connect/src/push/service-account.ts';
import { GoogleTokenCache, parseServiceAccount, SERVICE_ACCOUNT_TOKEN_URL } from '../../../../../services/connect/src/push/service-account.ts';

const NOW = 1_800_000_000_000;
const MINUTE = 60_000;
const SCOPE = 'https://www.googleapis.com/auth/chat.bot';

let account: ServiceAccount;
let publicKey: CryptoKey;

beforeAll(async () => {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify'],
  );
  publicKey = pair.publicKey;
  account = { clientEmail: 'chat@test.iam.gserviceaccount.com', privateKey: Buffer.from(await crypto.subtle.exportKey('pkcs8', pair.privateKey)).toString('base64') };
});

afterEach(() => { vi.useRealTimers(); });

/** Google's token endpoint: a new token for every request. */
function tokenEndpoint() {
  const bodies: string[] = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    expect(url).toBe(SERVICE_ACCOUNT_TOKEN_URL);
    bodies.push(String(init.body));
    return Response.json({ access_token: `token-${bodies.length}`, expires_in: 3600 });
  }) as unknown as typeof fetch;
  return { fetchFn, bodies };
}

describe('GoogleTokenCache (PAN-7717 WI-1)', () => {
  it('signs an assertion for its scope that the public key verifies', async () => {
    const google = tokenEndpoint();
    expect(await new GoogleTokenCache(SCOPE, 'chat').get(account, google.fetchFn, NOW)).toEqual({ ok: true, token: 'token-1' });
    const [header, claims, signature] = (new URLSearchParams(google.bodies[0]).get('assertion') ?? '').split('.');
    const iat = NOW / 1000;
    expect(JSON.parse(new TextDecoder().decode(base64UrlToBytes(claims)))).toEqual({
      iss: account.clientEmail, scope: SCOPE, aud: 'https://oauth2.googleapis.com/token', iat, exp: iat + 3600,
    });
    expect(await crypto.subtle.verify('RSASSA-PKCS1-v1_5', publicKey, base64UrlToBytes(signature), new TextEncoder().encode(`${header}.${claims}`))).toBe(true);
  });

  it('returns the kept token until 5 minutes before its end, and asks again after that or after a drop', async () => {
    const google = tokenEndpoint();
    const tokens = new GoogleTokenCache(SCOPE, 'chat');
    const tokenAt = async (nowMs: number) => {
      const result = await tokens.get(account, google.fetchFn, nowMs);
      return result.ok ? result.token : result.detail;
    };
    expect([await tokenAt(NOW), await tokenAt(NOW + 55 * MINUTE - 1)]).toEqual(['token-1', 'token-1']);
    expect(google.bodies).toHaveLength(1);
    expect(await tokenAt(NOW + 55 * MINUTE)).toBe('token-2');
    tokens.drop('somebody@else');
    expect(await tokenAt(NOW + 56 * MINUTE)).toBe('token-2');
    tokens.drop(account.clientEmail);
    expect(await tokenAt(NOW + 56 * MINUTE)).toBe('token-3');
  });

  it('names its failures with the prefix, and a bad key without it', async () => {
    const get = (fetchFn: () => Promise<Response>, from = account) => new GoogleTokenCache(SCOPE, 'chat').get(from, fetchFn as unknown as typeof fetch, NOW);
    expect(await get(async () => { throw new TypeError('down'); })).toEqual({ ok: false, detail: 'chat_oauth_network' });
    expect(await get(async () => new Response(null, { status: 503 }))).toEqual({ ok: false, detail: 'chat_oauth_503' });
    expect(await get(async () => new Response('<html>'))).toEqual({ ok: false, detail: 'chat_oauth_bad_response' });
    expect(await get(async () => { throw new Error('no request expected'); }, { ...account, privateKey: 'AAAA' })).toEqual({ ok: false, detail: 'bad_key' });
  });

  it('gives up after 2 seconds, also when only the body does not arrive', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let arrived = (): void => undefined;
    const asked = new Promise<void>((resolve) => { arrived = resolve; });
    const stalled = async () => {
      arrived();
      return new Response(new ReadableStream({ start() { /* never sends */ } }));
    };
    const result = new GoogleTokenCache(SCOPE, 'chat').get(account, stalled as unknown as typeof fetch, NOW);
    await asked;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await result).toEqual({ ok: false, detail: 'chat_oauth_network' });
  });
});

describe('parseServiceAccount (PAN-7717 WI-1)', () => {
  it('reads the email and the key, trimmed', () => {
    expect(parseServiceAccount(JSON.stringify({ client_email: ' a@b ', private_key: ' key\n', token_uri: 'https://elsewhere.test' }))).toEqual({ clientEmail: 'a@b', privateKey: 'key' });
  });

  it.each([undefined, '', '  ', 'not json', 'null', '"text"', '{"client_email":"a@b"}', '{"private_key":"k"}', '{"client_email":" ","private_key":"k"}', '{"client_email":"a@b","private_key":7}'])('is null for %s', (raw) => {
    expect(parseServiceAccount(raw)).toBeNull();
  });
});
