import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  GTS_SCOPE,
  GTS_TOKEN_URL,
  GtsTokenCache,
  mintExternalAccountKey,
  normalizeMacKey,
  parseGtsConfig,
  type GtsConfig,
} from '../../../../services/account/src/gts-eab.ts';

const NOW = 1_800_000_000_000;
const MINUTE = 60_000;
const PROJECT = 'overdeck-gts-test';
const MINT_URL = `https://publicca.googleapis.com/v1/projects/${PROJECT}/locations/global/externalAccountKeys`;
const ACCESS_TOKEN = 'ya29.gts-access-token';
const KEY_ID = 'f2bfd0c7b3a6c0e0a1b2c3d4e5f60718';
/** 32 bytes of key as unpadded base64url, the shape ACME clients take. */
const MAC_KEY = Buffer.alloc(32, 0xab).toString('base64url');

function toPem(der: ArrayBuffer): string {
  const lines = Buffer.from(der).toString('base64').match(/.{1,64}/g) ?? [];
  return ['-----BEGIN PRIVATE KEY-----', ...lines, '-----END PRIVATE KEY-----'].join('\n');
}

interface Captured {
  url: string;
  headers: Headers;
  body: string;
  method: string;
}

const tokenOk = () => Response.json({ access_token: ACCESS_TOKEN, expires_in: 3600 });
const mintOk = (b64MacKey: string = MAC_KEY) => Response.json({ name: `projects/${PROJECT}/locations/global/externalAccountKeys/x`, keyId: KEY_ID, b64MacKey });

/** Answers the token endpoint with `token()` and the Public CA endpoint with `mint()`. */
function stubFetch(mint: () => Response | Promise<Response> = () => mintOk(), token: () => Response = tokenOk) {
  const calls: Captured[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    const url = String(input);
    calls.push({ url, headers: new Headers(init?.headers), body: String(init?.body), method: init?.method ?? 'GET' });
    return url === GTS_TOKEN_URL ? token() : mint();
  };
  return { fetchFn, calls, tokenCalls: () => calls.filter((c) => c.url === GTS_TOKEN_URL), mintCalls: () => calls.filter((c) => c.url === MINT_URL) };
}

let config: GtsConfig;
let pem: string;
let publicKey: CryptoKey;

beforeAll(async () => {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  publicKey = pair.publicKey;
  pem = toPem(await crypto.subtle.exportKey('pkcs8', pair.privateKey));
  config = { clientEmail: 'eab@overdeck-gts-test.iam.gserviceaccount.com', privateKey: pem, projectId: PROJECT };
});

afterEach(() => {
  vi.useRealTimers();
});

describe('parseGtsConfig (PAN-5495 W-1)', () => {
  const keyFile = (overrides: Record<string, unknown> = {}) =>
    JSON.stringify({ type: 'service_account', client_email: config.clientEmail, private_key: pem, project_id: PROJECT, ...overrides });

  it('accepts a valid key file', () => {
    expect(parseGtsConfig({ GTS_SERVICE_ACCOUNT_JSON: keyFile() })).toEqual(config);
  });

  it('turns literal \\n in a one-line private key into newlines', () => {
    const oneLine = keyFile({ private_key: pem.replace(/\n/g, '\\n') });
    expect(parseGtsConfig({ GTS_SERVICE_ACCOUNT_JSON: oneLine })?.privateKey).toBe(pem);
  });

  it('rejects an unset secret, non-JSON, missing fields and a bad project_id', () => {
    expect(parseGtsConfig({})).toBeNull();
    expect(parseGtsConfig({ GTS_SERVICE_ACCOUNT_JSON: '  ' })).toBeNull();
    expect(parseGtsConfig({ GTS_SERVICE_ACCOUNT_JSON: 'not json' })).toBeNull();
    expect(parseGtsConfig({ GTS_SERVICE_ACCOUNT_JSON: '"a string"' })).toBeNull();
    expect(parseGtsConfig({ GTS_SERVICE_ACCOUNT_JSON: keyFile({ client_email: undefined }) })).toBeNull();
    expect(parseGtsConfig({ GTS_SERVICE_ACCOUNT_JSON: keyFile({ private_key: '' }) })).toBeNull();
    expect(parseGtsConfig({ GTS_SERVICE_ACCOUNT_JSON: keyFile({ project_id: undefined }) })).toBeNull();
    expect(parseGtsConfig({ GTS_SERVICE_ACCOUNT_JSON: keyFile({ project_id: 'Bad_Project' }) })).toBeNull();
    expect(parseGtsConfig({ GTS_SERVICE_ACCOUNT_JSON: keyFile({ project_id: '../x' }) })).toBeNull();
  });
});

describe('normalizeMacKey (D-11)', () => {
  it('returns the inner base64url text for a base64-of-text value', () => {
    const wrapped = Buffer.from(MAC_KEY, 'ascii').toString('base64');
    expect(normalizeMacKey(wrapped)).toBe(MAC_KEY);
  });

  it('returns the value itself for a raw base64url value, without padding', () => {
    expect(normalizeMacKey(MAC_KEY)).toBe(MAC_KEY);
    const padded = Buffer.alloc(34, 0x5c).toString('base64');
    expect(normalizeMacKey(padded.replace(/\+/g, '-').replace(/\//g, '_'))).toBe(Buffer.alloc(34, 0x5c).toString('base64url'));
  });

  it('returns null for garbage and for keys under 32 bytes', () => {
    expect(normalizeMacKey('')).toBeNull();
    expect(normalizeMacKey('not a key!')).toBeNull();
    expect(normalizeMacKey('a')).toBeNull();
    const short = Buffer.alloc(31, 0xab).toString('base64url');
    expect(normalizeMacKey(short)).toBeNull();
    expect(normalizeMacKey(Buffer.from(short, 'ascii').toString('base64'))).toBeNull();
  });
});

describe('Google access token (D-12)', () => {
  it('exchanges an RS256 jwt-bearer assertion with the cloud-platform scope that verifies with the public key', async () => {
    const stub = stubFetch();
    await mintExternalAccountKey(config, stub.fetchFn, NOW, new GtsTokenCache());
    const [request] = stub.tokenCalls();
    expect(request.method).toBe('POST');
    expect(request.headers.get('content-type')).toBe('application/x-www-form-urlencoded');
    const form = new URLSearchParams(request.body);
    expect(form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
    const [header, claims, signature] = (form.get('assertion') ?? '').split('.');
    const decode = (part: string) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as unknown;
    expect(decode(header)).toEqual({ alg: 'RS256', typ: 'JWT' });
    const iat = NOW / 1000;
    expect(decode(claims)).toEqual({ iss: config.clientEmail, scope: GTS_SCOPE, aud: GTS_TOKEN_URL, iat, exp: iat + 3600 });
    expect(GTS_SCOPE).toBe('https://www.googleapis.com/auth/cloud-platform');
    expect(GTS_TOKEN_URL).toBe('https://oauth2.googleapis.com/token');
    const valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', publicKey, Buffer.from(signature, 'base64url'), new TextEncoder().encode(`${header}.${claims}`));
    expect(valid).toBe(true);
  });

  it('reuses the access token until 5 minutes before it expires', async () => {
    const tokens = new GtsTokenCache();
    const stub = stubFetch();
    await mintExternalAccountKey(config, stub.fetchFn, NOW, tokens);
    await mintExternalAccountKey(config, stub.fetchFn, NOW + 54 * MINUTE, tokens);
    expect(stub.tokenCalls()).toHaveLength(1);
    expect(stub.mintCalls()[1].headers.get('authorization')).toBe(`Bearer ${ACCESS_TOKEN}`);
    await mintExternalAccountKey(config, stub.fetchFn, NOW + 56 * MINUTE, tokens);
    expect(stub.tokenCalls()).toHaveLength(2);
  });

  it('reports token failures with a code only', async () => {
    const refused = stubFetch(undefined, () => new Response('denied', { status: 400 }));
    expect(await mintExternalAccountKey(config, refused.fetchFn, NOW, new GtsTokenCache())).toEqual({ ok: false, detail: 'oauth_400' });
    const bad = stubFetch(undefined, () => Response.json({ access_token: '' }));
    expect(await mintExternalAccountKey(config, bad.fetchFn, NOW, new GtsTokenCache())).toEqual({ ok: false, detail: 'oauth_bad_response' });
    const badKey = { ...config, privateKey: '-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----' };
    const unused = stubFetch();
    expect(await mintExternalAccountKey(badKey, unused.fetchFn, NOW, new GtsTokenCache())).toEqual({ ok: false, detail: 'bad_key' });
    expect(unused.calls).toHaveLength(0);
    expect(bad.mintCalls()).toHaveLength(0);
  });
});

describe('mintExternalAccountKey (FR-1)', () => {
  it('posts to the key file project with the Bearer token and returns the key id and HMAC key', async () => {
    const stub = stubFetch();
    const result = await mintExternalAccountKey(config, stub.fetchFn, NOW, new GtsTokenCache());
    expect(result).toEqual({ ok: true, keyId: KEY_ID, hmacKey: MAC_KEY });
    const [request] = stub.mintCalls();
    expect(request.url).toContain(`/projects/${PROJECT}/`);
    expect(request.method).toBe('POST');
    expect(request.headers.get('authorization')).toBe(`Bearer ${ACCESS_TOKEN}`);
    expect(request.headers.get('content-type')).toBe('application/json');
    expect(JSON.parse(request.body)).toEqual({});
  });

  it('accepts the base64-of-text b64MacKey shape', async () => {
    const stub = stubFetch(() => mintOk(Buffer.from(MAC_KEY, 'ascii').toString('base64')));
    expect(await mintExternalAccountKey(config, stub.fetchFn, NOW, new GtsTokenCache())).toEqual({ ok: true, keyId: KEY_ID, hmacKey: MAC_KEY });
  });

  it('drops the cached token on a Public CA 401, so the next call fetches a new one', async () => {
    const tokens = new GtsTokenCache();
    let status = 401;
    const stub = stubFetch(() => (status === 401 ? new Response(null, { status: 401 }) : mintOk()));
    expect(await mintExternalAccountKey(config, stub.fetchFn, NOW, tokens)).toEqual({ ok: false, detail: 'publicca_401' });
    status = 200;
    expect((await mintExternalAccountKey(config, stub.fetchFn, NOW + MINUTE, tokens)).ok).toBe(true);
    expect(stub.tokenCalls()).toHaveLength(2);
  });

  it('fails publicca_network after 10 s when the Public CA call never settles', async () => {
    vi.useFakeTimers();
    let markCalled: () => void = () => undefined;
    const called = new Promise<void>((resolve) => {
      markCalled = resolve;
    });
    const stub = stubFetch(() => {
      markCalled();
      return new Promise<Response>(() => undefined);
    });
    const pending = mintExternalAccountKey(config, stub.fetchFn, NOW, new GtsTokenCache());
    await called;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await pending).toEqual({ ok: false, detail: 'publicca_network' });
  });

  it('maps other answers to codes', async () => {
    const cases: Array<[() => Response, string]> = [
      [() => new Response('boom', { status: 500 }), 'publicca_500'],
      [() => new Response('nope', { status: 403 }), 'publicca_403'],
      [() => new Response('not json', { status: 200 }), 'bad_response'],
      [() => Response.json({ keyId: '', b64MacKey: MAC_KEY }), 'bad_response'],
      [() => Response.json({ keyId: KEY_ID, b64MacKey: 'short' }), 'bad_response'],
      [() => Response.json({ keyId: KEY_ID }), 'bad_response'],
    ];
    for (const [answer, detail] of cases) {
      const stub = stubFetch(answer);
      expect(await mintExternalAccountKey(config, stub.fetchFn, NOW, new GtsTokenCache())).toEqual({ ok: false, detail });
    }
    const thrown = stubFetch(() => {
      throw new TypeError('network down');
    });
    expect(await mintExternalAccountKey(config, thrown.fetchFn, NOW, new GtsTokenCache())).toEqual({ ok: false, detail: 'publicca_network' });
  });

  it('never puts the access token or the HMAC key in a failure detail', async () => {
    const answers: Array<() => Response> = [
      () => new Response(`${ACCESS_TOKEN} ${MAC_KEY}`, { status: 500 }),
      () => new Response(null, { status: 401 }),
      () => Response.json({ keyId: '', b64MacKey: MAC_KEY }),
      () => Response.json({ keyId: KEY_ID, b64MacKey: `${MAC_KEY}!` }),
    ];
    for (const answer of answers) {
      const result = await mintExternalAccountKey(config, stubFetch(answer).fetchFn, NOW, new GtsTokenCache());
      expect(result.ok).toBe(false);
      const text = JSON.stringify(result);
      expect(text).not.toContain(ACCESS_TOKEN);
      expect(text).not.toContain(MAC_KEY);
    }
    const tokenFailure = await mintExternalAccountKey(config, stubFetch(undefined, () => new Response(ACCESS_TOKEN, { status: 500 })).fetchFn, NOW, new GtsTokenCache());
    expect(JSON.stringify(tokenFailure)).not.toContain(ACCESS_TOKEN);
  });
});
