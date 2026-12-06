/**
 * Google Trust Services EAB keys for the MCP relay fallback CA (PAN-5495 W-1; PRD PAN-5058 D-13).
 *
 * The account service holds the only Google credential: a service-account JSON key with the Public CA
 * External Account Key Creator role (`GTS_SERVICE_ACCOUNT_JSON`). This module signs an RS256 assertion
 * with that key, exchanges it for an access token (cached per service account until 5 minutes before
 * it expires), and asks the Public CA API for one External Account Binding key (`keyId` + HMAC key).
 *
 * The RS256 helpers are written here again on purpose: the account Worker never imports connect code.
 * Never log the access token, the assertion, the private key or the HMAC key; failures carry a short
 * `detail` code only.
 */

/** Fixed; the service account's own `token_uri` is ignored (D-12). */
export const GTS_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const GTS_SCOPE = 'https://www.googleapis.com/auth/cloud-platform';
export const PUBLICCA_API_BASE = 'https://publicca.googleapis.com';
export const GTS_TOKEN_EARLY_REFRESH_MS = 300_000;
export const GTS_REQUEST_TIMEOUT_MS = 10_000;
const ASSERTION_LIFETIME_SECONDS = 3_600;
/** An EAB HMAC key shorter than this is not a usable key (D-11). */
const MIN_MAC_KEY_BYTES = 32;
const PROJECT_ID_RE = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const BASE64URL_TEXT_RE = /^[A-Za-z0-9_-]+={0,2}$/;

export interface GtsConfig {
  readonly clientEmail: string;
  readonly privateKey: string;
  readonly projectId: string;
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

/** The service account from `GTS_SERVICE_ACCOUNT_JSON`, or null when it is unset or unusable. */
export function parseGtsConfig(env: { readonly GTS_SERVICE_ACCOUNT_JSON?: string }): GtsConfig | null {
  const raw = env.GTS_SERVICE_ACCOUNT_JSON;
  if (!nonEmptyString(raw)) return null;
  let account: unknown;
  try {
    account = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof account !== 'object' || account === null) return null;
  const { client_email: clientEmail, private_key: privateKey, project_id: projectId } = account as Record<string, unknown>;
  if (!nonEmptyString(clientEmail) || !nonEmptyString(privateKey) || !nonEmptyString(projectId)) return null;
  if (!PROJECT_ID_RE.test(projectId.trim())) return null;
  // Secrets pasted on one line carry the PEM newlines as literal `\n`.
  return { clientEmail: clientEmail.trim(), privateKey: privateKey.replace(/\\n/g, '\n'), projectId: projectId.trim() };
}

/** Unpadded base64url (RFC 7515 §2). */
function base64UrlBytes(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlJson(value: unknown): string {
  return base64UrlBytes(new TextEncoder().encode(JSON.stringify(value)));
}

/** The DER bytes of a PEM block: the `-----…-----` lines and all whitespace dropped, then base64-decoded. */
function pemToDer(pem: string): Uint8Array {
  const body = pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const binary = atob(body);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/** `<base64url header>.<base64url claims>`, the bytes a JWS signature covers. */
function signingInput(header: object, claims: object): string {
  return `${base64UrlJson(header)}.${base64UrlJson(claims)}`;
}

/** Standard or url-safe base64, padded or not, to bytes; null when it is not base64. */
function decodeBase64(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(text)) return null;
  const b64 = text.replace(/=+$/, '').replace(/-/g, '+').replace(/_/g, '/');
  if (b64.length % 4 === 1) return null;
  let binary: string;
  try {
    binary = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
  } catch {
    return null;
  }
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/** The text is base64url key text whose key is long enough: returned without `=` padding, else null. */
function usableKeyText(text: string): string | null {
  if (!BASE64URL_TEXT_RE.test(text)) return null;
  const key = decodeBase64(text);
  if (key === null || key.length < MIN_MAC_KEY_BYTES) return null;
  return text.replace(/=+$/, '');
}

/**
 * The EAB HMAC key as base64url text (D-11). The REST field is `bytes` typed, so its JSON value may be
 * the standard base64 of the ASCII key text, or the base64url key text itself; both are accepted.
 * A value that decodes to base64url text is the wrapped shape: its inner key is used or refused, never
 * the wrapper itself (a wrapped short key would otherwise pass as a long raw one).
 */
export function normalizeMacKey(b64MacKey: string): string | null {
  const value = b64MacKey.trim();
  const outer = decodeBase64(value);
  if (outer !== null) {
    let text = '';
    for (const byte of outer) text += String.fromCharCode(byte);
    if (BASE64URL_TEXT_RE.test(text)) return usableKeyText(text);
  }
  return usableKeyText(value);
}

/** Resolves with the response, or rejects on a network error or after `ms` without one (never AbortSignal.timeout). */
async function fetchWithTimeout(fetchFn: typeof fetch, url: string, init: RequestInit, ms = GTS_REQUEST_TIMEOUT_MS): Promise<Response> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error('timeout'));
    }, ms);
  });
  const work = fetchFn(url, { ...init, signal: controller.signal });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    work.catch(() => undefined);
  }
}

async function signAssertion(config: GtsConfig, nowMs: number): Promise<string> {
  const key = await crypto.subtle.importKey('pkcs8', pemToDer(config.privateKey), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const iat = Math.floor(nowMs / 1000);
  const input = signingInput(
    { alg: 'RS256', typ: 'JWT' },
    { iss: config.clientEmail, scope: GTS_SCOPE, aud: GTS_TOKEN_URL, iat, exp: iat + ASSERTION_LIFETIME_SECONDS },
  );
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(input));
  return `${input}.${base64UrlBytes(new Uint8Array(signature))}`;
}

export type GtsTokenResult = { ok: true; token: string } | { ok: false; detail: string };

/** Access tokens per service account. Tests pass a fresh instance; production shares one per isolate. */
export class GtsTokenCache {
  private readonly tokens = new Map<string, { token: string; expiresAt: number }>();

  async get(config: GtsConfig, fetchFn: typeof fetch, nowMs: number): Promise<GtsTokenResult> {
    const cached = this.tokens.get(config.clientEmail);
    if (cached && nowMs < cached.expiresAt - GTS_TOKEN_EARLY_REFRESH_MS) return { ok: true, token: cached.token };
    let assertion: string;
    try {
      assertion = await signAssertion(config, nowMs);
    } catch {
      return { ok: false, detail: 'bad_key' };
    }
    let res: Response;
    try {
      res = await fetchWithTimeout(fetchFn, GTS_TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }).toString(),
        redirect: 'error',
      });
    } catch {
      return { ok: false, detail: 'oauth_network' };
    }
    if (res.status !== 200) return { ok: false, detail: `oauth_${res.status}` };
    const body = (await res.json().catch(() => null)) as { access_token?: unknown; expires_in?: unknown } | null;
    const token = body?.access_token;
    const expiresIn = body?.expires_in;
    if (typeof token !== 'string' || token === '' || typeof expiresIn !== 'number' || !(expiresIn > 0)) {
      return { ok: false, detail: 'oauth_bad_response' };
    }
    this.tokens.set(config.clientEmail, { token, expiresAt: nowMs + expiresIn * 1000 });
    return { ok: true, token };
  }

  /** Forget a token the Public CA API refused (401), so the next request fetches a new one. */
  drop(clientEmail: string): void {
    this.tokens.delete(clientEmail);
  }
}

export const sharedGtsTokens = new GtsTokenCache();

export type MintResult = { ok: true; keyId: string; hmacKey: string } | { ok: false; detail: string };

/** One new Google Trust Services EAB key from the Public CA API (D-12). Never log the result. */
export async function mintExternalAccountKey(config: GtsConfig, fetchFn: typeof fetch, nowMs: number, tokens: GtsTokenCache = sharedGtsTokens): Promise<MintResult> {
  const access = await tokens.get(config, fetchFn, nowMs);
  if (!access.ok) return access;
  let res: Response;
  try {
    res = await fetchWithTimeout(fetchFn, `${PUBLICCA_API_BASE}/v1/projects/${encodeURIComponent(config.projectId)}/locations/global/externalAccountKeys`, {
      method: 'POST',
      headers: { authorization: `Bearer ${access.token}`, 'content-type': 'application/json' },
      body: '{}',
      redirect: 'error',
    });
  } catch {
    return { ok: false, detail: 'publicca_network' };
  }
  if (res.status === 401) {
    tokens.drop(config.clientEmail);
    return { ok: false, detail: 'publicca_401' };
  }
  if (res.status !== 200) return { ok: false, detail: `publicca_${res.status}` };
  const body = (await res.json().catch(() => null)) as { keyId?: unknown; b64MacKey?: unknown } | null;
  const keyId = body?.keyId;
  const b64MacKey = body?.b64MacKey;
  if (typeof keyId !== 'string' || keyId.trim() === '' || typeof b64MacKey !== 'string') return { ok: false, detail: 'bad_response' };
  const hmacKey = normalizeMacKey(b64MacKey);
  if (hmacKey === null) return { ok: false, detail: 'bad_response' };
  return { ok: true, keyId, hmacKey };
}
