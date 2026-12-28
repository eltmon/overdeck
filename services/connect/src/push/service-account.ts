/**
 * A Google service account and its access tokens (PAN-4830 WI-5, PAN-7717 WI-1). Web APIs only.
 *
 * Shared by Firebase push (fcm.ts) and the Google Chat app. A token comes from an RS256 assertion
 * signed with WebCrypto and is cached per service account until 5 minutes before it expires. Imports
 * only http.ts and jwt.ts, so env.ts can import it. Never log the token, the assertion or the key.
 */
import { fetchWithTimeout } from './http.ts';
import { base64UrlBytes, pemToDer, signingInput } from './jwt.ts';

/** Fixed; the service account's own `token_uri` is ignored (PAN-4830 D-11). */
export const SERVICE_ACCOUNT_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const TOKEN_EARLY_REFRESH_MS = 300_000;
const ASSERTION_LIFETIME_SECONDS = 3_600;

export interface ServiceAccount {
  readonly clientEmail: string;
  /** PEM text of the service account's PKCS#8 RSA key. */
  readonly privateKey: string;
}

export type GoogleTokenResult = { ok: true; token: string } | { ok: false; detail: string };

/** The account in a service-account JSON; null unless it is JSON with a non-blank `client_email` and `private_key`. */
export function parseServiceAccount(raw: string | undefined): ServiceAccount | null {
  if (raw === undefined) return null;
  let account: unknown;
  try {
    account = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof account !== 'object' || account === null) return null;
  const { client_email: clientEmail, private_key: privateKey } = account as Record<string, unknown>;
  if (typeof clientEmail !== 'string' || clientEmail.trim() === '') return null;
  if (typeof privateKey !== 'string' || privateKey.trim() === '') return null;
  return { clientEmail: clientEmail.trim(), privateKey: privateKey.trim() };
}

async function signAssertion(account: ServiceAccount, scope: string, nowMs: number): Promise<string> {
  const key = await crypto.subtle.importKey('pkcs8', pemToDer(account.privateKey), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const iat = Math.floor(nowMs / 1000);
  const input = signingInput(
    { alg: 'RS256', typ: 'JWT' },
    { iss: account.clientEmail, scope, aud: SERVICE_ACCOUNT_TOKEN_URL, iat, exp: iat + ASSERTION_LIFETIME_SECONDS },
  );
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(input));
  return `${input}.${base64UrlBytes(new Uint8Array(signature))}`;
}

/** Access tokens of one scope, per service account. `prefix` starts every failure detail but `bad_key`. */
export class GoogleTokenCache {
  private readonly tokens = new Map<string, { token: string; expiresAt: number }>();

  constructor(
    private readonly scope: string,
    private readonly prefix: string,
  ) {}

  async get(account: ServiceAccount, fetchFn: typeof fetch, nowMs: number): Promise<GoogleTokenResult> {
    const cached = this.tokens.get(account.clientEmail);
    if (cached && nowMs < cached.expiresAt - TOKEN_EARLY_REFRESH_MS) return { ok: true, token: cached.token };
    let assertion: string;
    try {
      assertion = await signAssertion(account, this.scope, nowMs);
    } catch {
      return { ok: false, detail: 'bad_key' };
    }
    let body: { access_token?: unknown; expires_in?: unknown } | null = null;
    // The body is read inside the timeout, so a stalled answer cannot hold the caller (PAN-7717 NFR-2).
    const readAll: typeof fetch = async (input, init) => {
      const answer = await fetchFn(input as string, init as RequestInit);
      if (answer.status === 200) body = (await answer.json().catch(() => null)) as typeof body;
      return answer;
    };
    let res: Response;
    try {
      res = await fetchWithTimeout(readAll, SERVICE_ACCOUNT_TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }).toString(),
      });
    } catch {
      return { ok: false, detail: `${this.prefix}_oauth_network` };
    }
    if (res.status !== 200) return { ok: false, detail: `${this.prefix}_oauth_${res.status}` };
    const { access_token: token, expires_in: expiresIn } = (body ?? {}) as { access_token?: unknown; expires_in?: unknown };
    if (typeof token !== 'string' || token === '' || typeof expiresIn !== 'number' || !(expiresIn > 0)) {
      return { ok: false, detail: `${this.prefix}_oauth_bad_response` };
    }
    this.tokens.set(account.clientEmail, { token, expiresAt: nowMs + expiresIn * 1000 });
    return { ok: true, token };
  }

  /** Forget a token Google refused (401), so the next call fetches a new one. */
  drop(clientEmail: string): void {
    this.tokens.delete(clientEmail);
  }
}
