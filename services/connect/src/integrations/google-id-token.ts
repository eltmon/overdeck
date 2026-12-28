/**
 * Google's bearer token on a Google Chat event (PAN-7672 WI-2). Web APIs only.
 *
 * Google signs every request to a Workspace add-on's HTTPS address with an RS256 token whose audience
 * is that address and whose email is the add-on's own service account. A token is good only when a key
 * of Google's published set signed it: neither a key nor an address is ever taken from the token.
 *
 * Google does not document the issuer and the key set of add-on tokens; the constants below are what
 * its client library applies in Google's samples. If a live token differs, nothing gets in (PAN-7721).
 *
 * The keys are kept per `deps` (one object per isolate, a new one per test) for the answer's `max-age`.
 * A `kid` outside the kept set fetches it again, at most once a minute, because the token is still
 * unverified then and anybody can write a new `kid`. Requests never share a pending fetch: a Worker
 * must not await another request's I/O.
 */
import type { Deps } from '../env.ts';
import { fetchWithTimeout } from '../push/http.ts';
import { base64UrlToBytes } from '../push/jwt.ts';
import { isObject } from './install-base.ts';

export const GOOGLE_CERTS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
/** Every call to Google is given up after this long (NFR-2). */
export const GOOGLE_TIMEOUT_MS = 5_000;
const ISSUERS: readonly unknown[] = ['https://accounts.google.com', 'accounts.google.com'];
const TOKEN_MAX_CHARS = 4_096;
const SKEW_SECONDS = 60;
const KEYS_MIN_MS = 60_000;
const KEYS_MAX_MS = 86_400_000;
/** An unknown `kid` fetches the set again only when the last fetch is at least this old. */
const REFETCH_MS = 60_000;
const RS256 = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' } as const;
const BEARER_RE = /^Bearer ([\w-]+)\.([\w-]+)\.([\w-]+)$/i;

export type BearerCheck = 'ok' | 'bad_token' | 'unavailable';

interface KeyCache {
  keys: ReadonlyMap<string, CryptoKey>;
  expiresAt: number;
  /** When the last fetch started, and whether it brought a key set. */
  fetchedAt: number;
  fetched: boolean;
}

const caches = new WeakMap<Deps, KeyCache>();

/** One JSON call to Google, its body included in the 5 seconds. Rejects on a network error, a timeout or a body that is not JSON. */
export async function googleJson(deps: Deps, url: string, init: RequestInit = {}): Promise<{ status: number; body: unknown; headers: Headers }> {
  let body: unknown;
  const readAll: typeof fetch = async (input, options) => {
    const res = await deps.fetch(input as string, options as RequestInit);
    body = await res.json();
    return res;
  };
  const res = await fetchWithTimeout(readAll, url, init, GOOGLE_TIMEOUT_MS);
  return { status: res.status, body, headers: res.headers };
}

/** Checks `Authorization: Bearer <token>`. `unavailable` means the keys could not be read, so the token is neither good nor bad. */
export async function verifyGoogleBearer(req: Request, expected: { audience: string; email: string }, deps: Deps): Promise<BearerCheck> {
  const authorization = req.headers.get('Authorization') ?? '';
  const parts = authorization.length <= TOKEN_MAX_CHARS + 'Bearer '.length ? BEARER_RE.exec(authorization) : null;
  if (parts === null) return 'bad_token';
  const [, header64, claims64, signature64] = parts as unknown as [string, string, string, string];
  const header = jsonPart(header64);
  const claims = jsonPart(claims64);
  const kid = header?.['kid'];
  if (header?.['alg'] !== 'RS256' || typeof kid !== 'string' || kid === '' || claims === null) return 'bad_token';
  if (!claimsHold(claims, expected, deps.now())) return 'bad_token';
  const key = await keyFor(kid, deps);
  if (typeof key === 'string') return key;
  let signature: Uint8Array;
  try {
    signature = base64UrlToBytes(signature64);
  } catch {
    return 'bad_token';
  }
  const signed = new TextEncoder().encode(`${header64}.${claims64}`);
  return (await crypto.subtle.verify(RS256.name, key, signature, signed)) ? 'ok' : 'bad_token';
}

function jsonPart(part: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(base64UrlToBytes(part)));
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

function claimsHold(claims: Record<string, unknown>, expected: { audience: string; email: string }, nowMs: number): boolean {
  const { iss, aud, email, email_verified: emailVerified, exp, iat } = claims;
  const now = nowMs / 1000;
  return (
    ISSUERS.includes(iss) && aud === expected.audience && email === expected.email && emailVerified === true &&
    typeof exp === 'number' && exp > now - SKEW_SECONDS && typeof iat === 'number' && iat < now + SKEW_SECONDS
  );
}

async function keyFor(kid: string, deps: Deps): Promise<CryptoKey | 'bad_token' | 'unavailable'> {
  const now = deps.now();
  const cache = caches.get(deps);
  const usable = cache !== undefined && now < cache.expiresAt;
  if (usable) {
    const key = cache.keys.get(kid);
    if (key !== undefined) return key;
    // While the last fetch is running, or when it failed, nobody can say yet whether this kid is Google's.
    if (now - cache.fetchedAt < REFETCH_MS) return cache.fetched ? 'bad_token' : 'unavailable';
    cache.fetchedAt = now;
    cache.fetched = false;
  }
  const fresh = await fetchKeys(deps);
  if (fresh === null) return 'unavailable';
  caches.set(deps, { keys: fresh.keys, expiresAt: now + fresh.maxAgeMs, fetchedAt: now, fetched: true });
  return fresh.keys.get(kid) ?? 'bad_token';
}

async function fetchKeys(deps: Deps): Promise<{ keys: ReadonlyMap<string, CryptoKey>; maxAgeMs: number } | null> {
  try {
    const { status, body, headers } = await googleJson(deps, GOOGLE_CERTS_URL);
    if (status !== 200 || !isObject(body) || !Array.isArray(body['keys'])) return null;
    const keys = new Map<string, CryptoKey>();
    for (const jwk of body['keys'] as unknown[]) {
      if (!isObject(jwk) || typeof jwk['kid'] !== 'string' || jwk['kty'] !== 'RSA') continue;
      const { n, e } = jwk;
      if (typeof n !== 'string' || typeof e !== 'string') continue;
      keys.set(jwk['kid'], await crypto.subtle.importKey('jwk', { kty: 'RSA', n, e }, RS256, false, ['verify']));
    }
    if (keys.size === 0) return null;
    const seconds = Number(/(?:^|[\s,])max-age=(\d+)/i.exec(headers.get('Cache-Control') ?? '')?.[1] ?? 0);
    return { keys, maxAgeMs: Math.min(Math.max(seconds * 1000, KEYS_MIN_MS), KEYS_MAX_MS) };
  } catch {
    return null;
  }
}
