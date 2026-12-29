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
/** Per attempt of the sign-in's two calls, body included (PAN-7872). */
export const GITHUB_EXCHANGE_TIMEOUT_MS = 8_000;
export const GITHUB_USER_TIMEOUT_MS = 5_000;
/** One pause per repeat (PAN-7872). */
export const EXCHANGE_RETRY_DELAYS_MS = [300];
export const USER_RETRY_DELAYS_MS = [300, 900];
/** A rate-limited answer: one pause per repeat, at least `retry-after` when that is this short (PAN-7903). */
export const LIMITED_RETRY_DELAYS_MS = [300, 600, 1_200];
export const LIMITED_MAX_RETRY_AFTER_S = 2;
const RETRY_AFTER_SECONDS_RE = /^\d{1,6}$/;
const GITHUB_ERROR_WORD_RE = /^[a-z_]{1,64}$/;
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

/** Why one call of a sign-in failed (PAN-7872). Holds nothing about the person, so it can be logged. */
export interface GitHubFailure {
  ok: false;
  step: 'exchange' | 'user' | 'email';
  reason: 'no_answer' | 'http' | 'limited' | 'refused' | 'unreadable';
  status: number | null;
  githubError: string | null;
  /** The seconds of `retry-after` on an answer other than 200; null for a date or anything else. */
  retryAfterS: number | null;
}

/** GitHub gave no usable answer, as opposed to saying no. */
export function isNoAnswer(failed: GitHubFailure): boolean {
  return failed.reason === 'no_answer' || (failed.reason === 'http' && (failed.status ?? 0) >= 500);
}

/** Called once per failed attempt; `attempt` starts at 1. */
export type OnFailedAttempt = (failure: GitHubFailure, attempt: number) => void;

function failure(
  step: GitHubFailure['step'],
  reason: GitHubFailure['reason'],
  status: number | null,
  githubError: string | null = null,
  retryAfterS: number | null = null,
): GitHubFailure {
  return { ok: false, step, reason, status, githubError, retryAfterS };
}

/** GitHub limits with 429, or with 403 and a header that says so; the body is not needed for this (PAN-7903). */
function isRateLimited({ status, headers }: Response): boolean {
  return status === 429 || (status === 403 && (headers.has('retry-after') || headers.get('x-ratelimit-remaining') === '0'));
}

function retryAfterSeconds(headers: Headers): number | null {
  const value = headers.get('retry-after');
  return value !== null && RETRY_AFTER_SECONDS_RE.test(value) ? Number(value) : null;
}

/**
 * One attempt: the body of a 200 as JSON, or why there is none. The time limit covers the body too. The body of
 * another status is never read, and the parse has its own `try`: a non-JSON answer is never `no_answer`.
 */
async function askGitHub(
  rc: GitHubContext,
  step: GitHubFailure['step'],
  url: string,
  init: RequestInit,
  ms: number,
): Promise<{ ok: true; data: unknown } | GitHubFailure> {
  let status: number | null = null;
  let text = '';
  let limited = false;
  let retryAfterS: number | null = null;
  const readAll: typeof fetch = async (input, reqInit) => {
    const res = await rc.deps.fetch(input, reqInit);
    status = res.status;
    if (res.status === 200) text = await res.text();
    else {
      limited = isRateLimited(res);
      retryAfterS = retryAfterSeconds(res.headers);
      res.body?.cancel().catch(() => undefined);
    }
    return res;
  };
  try {
    await fetchWithTimeout(readAll, url, init, ms);
  } catch {
    return failure(step, 'no_answer', status);
  }
  if (status !== 200) return failure(step, limited ? 'limited' : 'http', status, null, retryAfterS);
  try {
    return { ok: true, data: JSON.parse(text) as unknown };
  } catch {
    return failure(step, 'unreadable', status);
  }
}

/** The pause before repeat `n` (from 0) of a limited call; undefined when there is no further one. */
function limitedDelayMs(n: number, retryAfterS: number | null): number | undefined {
  const delayMs = LIMITED_RETRY_DELAYS_MS[n];
  if (delayMs === undefined || retryAfterS === null || retryAfterS > LIMITED_MAX_RETRY_AFTER_S) return delayMs;
  return Math.max(delayMs, retryAfterS * 1_000);
}

/** Limited answers and other failures have their own repeats, so one kind never uses up the other's (PAN-7903). */
async function withRepeats<T extends { ok: true }>(
  attemptOnce: () => Promise<T | GitHubFailure>,
  delaysMs: number[],
  mayRepeat: (failed: GitHubFailure) => boolean,
  onFailed: OnFailedAttempt,
): Promise<T | GitHubFailure> {
  let limited = 0;
  let others = 0;
  for (let attempt = 1; ; attempt++) {
    const result = await attemptOnce();
    if (result.ok) return result;
    onFailed(result, attempt);
    let delayMs: number | undefined;
    if (result.reason === 'limited') delayMs = limitedDelayMs(limited++, result.retryAfterS);
    else if (mayRepeat(result)) delayMs = delaysMs[others++];
    if (delayMs === undefined) return result;
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
}

/** Exchanges the callback code for an access token. */
export function exchangeCode(
  rc: GitHubContext,
  code: string,
  onFailed: OnFailedAttempt,
): Promise<{ ok: true; token: string } | GitHubFailure> {
  const body = new URLSearchParams({
    client_id: rc.config.githubClientId,
    client_secret: rc.config.githubClientSecret,
    code,
    redirect_uri: callbackUrl(rc.config),
  });
  const attemptOnce = async (): Promise<{ ok: true; token: string } | GitHubFailure> => {
    const answer = await askGitHub(
      rc,
      'exchange',
      GITHUB_TOKEN_URL,
      {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': USER_AGENT },
        body: body.toString(),
      },
      GITHUB_EXCHANGE_TIMEOUT_MS,
    );
    if (!answer.ok) return answer;
    const { error, access_token: token } = (answer.data ?? {}) as { error?: unknown; access_token?: unknown };
    if (error !== undefined && error !== null) {
      const word = typeof error === 'string' && GITHUB_ERROR_WORD_RE.test(error) ? error : 'other';
      return failure('exchange', 'refused', 200, word);
    }
    return typeof token === 'string' && token !== '' ? { ok: true, token } : failure('exchange', 'unreadable', 200);
  };
  // The code works once. A limited call is still safe to repeat: a used-up code only answers `bad_verification_code`,
  // and nothing is stored before both calls have succeeded (PAN-7903).
  return withRepeats(attemptOnce, EXCHANGE_RETRY_DELAYS_MS, (f) => f.reason === 'no_answer' && f.status === null, onFailed);
}

function parseIdentity(data: unknown): GitHubIdentity | null {
  if (typeof data !== 'object' || data === null) return null;
  const { id, login } = data as { id?: unknown; login?: unknown };
  if (typeof id !== 'number' || !Number.isInteger(id) || id <= 0) return null;
  if (typeof login !== 'string' || login === '') return null;
  return { githubId: id, login };
}

/** Reads the signed-in user's numeric id and login. */
export function fetchUser(
  rc: GitHubContext,
  accessToken: string,
  onFailed: OnFailedAttempt,
): Promise<{ ok: true; identity: GitHubIdentity } | GitHubFailure> {
  const attemptOnce = async (): Promise<{ ok: true; identity: GitHubIdentity } | GitHubFailure> => {
    const answer = await askGitHub(
      rc,
      'user',
      GITHUB_USER_URL,
      { headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/vnd.github+json', 'User-Agent': USER_AGENT } },
      GITHUB_USER_TIMEOUT_MS,
    );
    if (!answer.ok) return answer;
    const identity = parseIdentity(answer.data);
    return identity ? { ok: true, identity } : failure('user', 'unreadable', 200);
  };
  return withRepeats(attemptOnce, USER_RETRY_DELAYS_MS, isNoAnswer, onFailed);
}

export type EmailResult = { ok: true; email: string | null } | GitHubFailure;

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

function primaryVerifiedAddress(entries: unknown[]): string | null {
  for (const entry of entries) {
    if (typeof entry !== 'object' || entry === null) continue;
    const { email, primary, verified } = entry as { email?: unknown; primary?: unknown; verified?: unknown };
    if (primary === true && verified === true && typeof email === 'string' && isUsableEmail(email)) return email;
  }
  return null;
}

/**
 * The primary verified address (null when none is usable), with 10 s per attempt (PAN-6242). Only a limited answer is
 * repeated: one attempt may already take 10 s (PAN-7903).
 */
export function fetchPrimaryVerifiedEmail(rc: GitHubContext, accessToken: string, onFailed: OnFailedAttempt): Promise<EmailResult> {
  const attemptOnce = async (): Promise<{ ok: true; email: string | null } | GitHubFailure> => {
    const answer = await askGitHub(
      rc,
      'email',
      GITHUB_EMAILS_URL,
      { headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/vnd.github+json', 'User-Agent': USER_AGENT } },
      GITHUB_EMAILS_TIMEOUT_MS,
    );
    if (!answer.ok) return answer;
    if (!Array.isArray(answer.data)) return failure('email', 'unreadable', 200);
    return { ok: true, email: primaryVerifiedAddress(answer.data) };
  };
  return withRepeats(attemptOnce, [], () => false, onFailed);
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
