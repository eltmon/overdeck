/**
 * GitHub OAuth App client (PRD PAN-4293 §7.5, D-8, D-9). Outbound HTTP goes through rc.deps.fetch.
 * The access token is used within the callback request to read the user's id and login (and, for the mcp-gateway
 * purpose, the email list) and is never written anywhere.
 */
import type { Config, Deps } from './env.ts';
import { fetchWithTimeout } from './http.ts';

export const GITHUB_AUTHORIZE_URL = 'https://github.com/login/oauth/authorize';
export const GITHUB_TOKEN_URL = 'https://github.com/login/oauth/access_token';
export const GITHUB_USER_URL = 'https://api.github.com/user';
export const GITHUB_USERS_URL = 'https://api.github.com/users/';
export const GITHUB_SCOPE = 'read:user';
export const GITHUB_EMAILS_URL = 'https://api.github.com/user/emails';
/** The mcp-gateway purpose also reads the primary verified email (PAN-6242). */
export const GITHUB_GATEWAY_SCOPE = 'read:user user:email';
export const GITHUB_EMAILS_TIMEOUT_MS = 10_000;
const USER_AGENT = 'overdeck-account';

export interface GitHubIdentity {
  githubId: number;
  login: string;
}

export type GitHubContext = { config: Config; deps: Deps };

export function callbackUrl(config: Config): string {
  return `${config.publicBaseUrl}/auth/github/callback`;
}

export function authorizeUrl(config: Config, state: string, scope: string = GITHUB_SCOPE): string {
  const url = new URL(GITHUB_AUTHORIZE_URL);
  url.searchParams.set('client_id', config.githubClientId);
  url.searchParams.set('redirect_uri', callbackUrl(config));
  url.searchParams.set('scope', scope);
  url.searchParams.set('state', state);
  url.searchParams.set('allow_signup', 'true');
  return url.toString();
}

/** Exchanges the callback code for an access token; null on any failure. */
export async function exchangeCode(rc: GitHubContext, code: string): Promise<string | null> {
  const body = new URLSearchParams({
    client_id: rc.config.githubClientId,
    client_secret: rc.config.githubClientSecret,
    code,
    redirect_uri: callbackUrl(rc.config),
  });
  try {
    const res = await rc.deps.fetch(GITHUB_TOKEN_URL, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': USER_AGENT },
      body: body.toString(),
    });
    if (res.status !== 200) return null;
    const data = (await res.json()) as { access_token?: unknown };
    return typeof data.access_token === 'string' && data.access_token !== '' ? data.access_token : null;
  } catch {
    return null;
  }
}

function parseIdentity(data: unknown): GitHubIdentity | null {
  if (typeof data !== 'object' || data === null) return null;
  const { id, login } = data as { id?: unknown; login?: unknown };
  if (typeof id !== 'number' || !Number.isInteger(id) || id <= 0) return null;
  if (typeof login !== 'string' || login === '') return null;
  return { githubId: id, login };
}

/** Reads the signed-in user's numeric id and login; null on any failure. */
export async function fetchUser(rc: GitHubContext, accessToken: string): Promise<GitHubIdentity | null> {
  try {
    const res = await rc.deps.fetch(GITHUB_USER_URL, {
      headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/vnd.github+json', 'User-Agent': USER_AGENT },
    });
    if (res.status !== 200) return null;
    return parseIdentity(await res.json());
  } catch {
    return null;
  }
}

export type EmailResult = { ok: true; email: string | null } | { ok: false };

// Whitespace and C0/C1 control characters; an address with any of them is not usable.
const EMAIL_FORBIDDEN_RE = /[\s\u0000-\u001f\u007f-\u009f]/;

/** 3 to 254 characters, one or more `@`, no whitespace or control character. */
export function isUsableEmail(value: string): boolean {
  return value.length >= 3 && value.length <= 254 && value.includes('@') && !EMAIL_FORBIDDEN_RE.test(value);
}

/** GitHub's private address: `<githubId>+<login>@users.noreply.github.com`. */
export function noreplyEmail(identity: GitHubIdentity): string {
  return `${identity.githubId}+${identity.login}@users.noreply.github.com`;
}

/** The primary verified address (null when none is usable); ok:false on any failure or after 10 s (PAN-6242). */
export async function fetchPrimaryVerifiedEmail(rc: GitHubContext, accessToken: string): Promise<EmailResult> {
  try {
    const res = await fetchWithTimeout(
      rc.deps.fetch,
      GITHUB_EMAILS_URL,
      { headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/vnd.github+json', 'User-Agent': USER_AGENT } },
      GITHUB_EMAILS_TIMEOUT_MS,
    );
    if (res.status !== 200) return { ok: false };
    const data: unknown = await res.json();
    if (!Array.isArray(data)) return { ok: false };
    for (const entry of data as unknown[]) {
      if (typeof entry !== 'object' || entry === null) continue;
      const { email, primary, verified } = entry as { email?: unknown; primary?: unknown; verified?: unknown };
      if (primary === true && verified === true && typeof email === 'string' && isUsableEmail(email)) return { ok: true, email };
    }
    return { ok: true, email: null };
  } catch {
    return { ok: false };
  }
}

export type LookupResult =
  | { ok: true; identity: GitHubIdentity }
  | { ok: false; error: 'not_found' | 'rate_limited' | 'upstream' };

/** D-9: unauthenticated lookup used by the admin add form to resolve a username to its numeric id. */
export async function lookupUserByLogin(rc: GitHubContext, login: string): Promise<LookupResult> {
  try {
    const res = await rc.deps.fetch(`${GITHUB_USERS_URL}${encodeURIComponent(login)}`, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': USER_AGENT },
    });
    if (res.status === 404) return { ok: false, error: 'not_found' };
    if (res.status === 403 || res.status === 429) return { ok: false, error: 'rate_limited' };
    if (res.status !== 200) return { ok: false, error: 'upstream' };
    const identity = parseIdentity(await res.json());
    return identity ? { ok: true, identity } : { ok: false, error: 'upstream' };
  } catch {
    return { ok: false, error: 'upstream' };
  }
}
