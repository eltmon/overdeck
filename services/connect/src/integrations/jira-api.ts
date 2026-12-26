/**
 * Atlassian OAuth 2.0 (3LO) client for the Jira sign-in (PRD PAN-6924 WI-2, D-4, D-11). Web APIs only.
 *
 * Every call goes through the injected `fetch` to a fixed host, follows no redirect and is aborted by
 * an AbortController whose timer is created with `setTimeout` (so fake timers drive it in tests): 5 s,
 * or 4 s for a refresh, because the machine gives up on the directory after 10 s.
 *
 * Nothing here throws for a failed call. The outcomes the callers act on:
 * - `invalid_grant`: the token endpoint answered a non-2xx whose JSON `error` is `invalid_grant`.
 *   Atlassian sends it with HTTP 403, so the body decides and never the status (D-4).
 * - `service_fault`: any other 4xx or 3xx (for instance `invalid_client`); the grant is untouched.
 * - `unavailable`: a timeout, a network error, a 5xx (`retry: true`) or a 429 (`retry: false`).
 * - `malformed`: a 2xx answer without what it must carry.
 *
 * No outcome carries a token, a code or provider text.
 */
import type { JiraConfig } from '../env.ts';

export const JIRA_AUTHORIZE_URL = 'https://auth.atlassian.com/authorize';
export const JIRA_TOKEN_URL = 'https://auth.atlassian.com/oauth/token';
export const JIRA_RESOURCES_URL = 'https://api.atlassian.com/oauth/token/accessible-resources';
export const JIRA_API_BASE = 'https://api.atlassian.com/ex/jira/';
/** What a usable site must grant; `offline_access` asks for the refresh token. No admin or webhook scope. */
export const JIRA_SITE_SCOPES = ['read:jira-work', 'write:jira-work', 'read:jira-user'] as const;
export const JIRA_SCOPES = [...JIRA_SITE_SCOPES, 'offline_access'] as const;
export const JIRA_PATHS = { install: '/i/jira/install', callback: '/i/jira/callback' } as const;
/** PAN-6924 D-5: the page text while new Jira sign-ins are paused; the routes and the owner check (PAN-6957) share it. */
export const JIRA_PAUSED_TEXT = 'New Jira sign-ins are paused for now. Jira sites that are already connected keep working.';
export const JIRA_TIMEOUT_MS = 5_000;
export const JIRA_REFRESH_TIMEOUT_MS = 4_000;

/** D-11: Atlassian account ids can contain `:`. */
export const JIRA_ACCOUNT_ID_RE = /^[0-9A-Za-z:_-]{1,128}$/;
export const JIRA_CLOUD_ID_RE = /^[0-9A-Za-z-]{1,64}$/;
/** D-11: up to 16,384 visible ASCII characters, so a token can always go into a header. */
export const JIRA_TOKEN_RE = /^[\x21-\x7e]{1,16384}$/;
const MAX_ORIGIN_CHARS = 128;

export interface JiraApiContext {
  readonly fetch: typeof fetch;
  readonly config: JiraConfig;
}

export type JiraFailure =
  | { readonly kind: 'invalid_grant' }
  | { readonly kind: 'service_fault'; readonly status: number }
  | { readonly kind: 'unavailable'; readonly retry: boolean }
  | { readonly kind: 'malformed' };
export type JiraOutcome<T> = { readonly kind: 'ok'; readonly value: T } | JiraFailure;

export interface JiraTokens {
  readonly accessToken: string;
  readonly refreshToken: string;
  /** Seconds. */
  readonly expiresIn: number;
}

export interface JiraSite {
  readonly cloudId: string;
  /** The canonical origin, for instance `https://acme.atlassian.net`. */
  readonly site: string;
  /** Whether the grant holds all of `JIRA_SITE_SCOPES` here. */
  readonly complete: boolean;
}

export interface JiraSites {
  readonly sites: readonly JiraSite[];
  /** Jira sites left out because their URL or cloudId is not usable; they still count as approved sites. */
  readonly rejected: number;
}

export interface JiraIdentity {
  readonly accountId: string;
  readonly displayName: string;
}

/** Atlassian's consent screen for one sign-in. */
export function jiraAuthorizeUrl(config: JiraConfig, redirectUri: string, state: string): string {
  const params = new URLSearchParams({
    audience: 'api.atlassian.com',
    client_id: config.clientId,
    scope: JIRA_SCOPES.join(' '),
    redirect_uri: redirectUri,
    state,
    response_type: 'code',
    prompt: 'consent',
  });
  return `${JIRA_AUTHORIZE_URL}?${params.toString()}`;
}

export function exchangeJiraCode(ctx: JiraApiContext, code: string, redirectUri: string): Promise<JiraOutcome<JiraTokens>> {
  return tokenCall(ctx, { grant_type: 'authorization_code', code, redirect_uri: redirectUri }, JIRA_TIMEOUT_MS);
}

/** Every refresh returns a new refresh token that replaces the one sent. */
export function refreshJiraTokens(ctx: JiraApiContext, refreshToken: string): Promise<JiraOutcome<JiraTokens>> {
  return tokenCall(ctx, { grant_type: 'refresh_token', refresh_token: refreshToken }, JIRA_REFRESH_TIMEOUT_MS);
}

/** The Jira sites this grant reaches. The caller requires exactly one, counting `rejected`. */
export async function listJiraSites(ctx: JiraApiContext, accessToken: string): Promise<JiraOutcome<JiraSites>> {
  const answer = await call(ctx, JIRA_RESOURCES_URL, bearer(accessToken), JIRA_TIMEOUT_MS);
  if (answer.kind !== 'ok') return answer;
  if (!Array.isArray(answer.value)) return { kind: 'malformed' };
  const sites: JiraSite[] = [];
  let rejected = 0;
  for (const entry of answer.value as unknown[]) {
    if (!isRecord(entry)) return { kind: 'malformed' };
    const scopes: readonly unknown[] = Array.isArray(entry['scopes']) ? entry['scopes'] : [];
    const held = JIRA_SITE_SCOPES.filter((scope) => scopes.includes(scope));
    if (held.length === 0) continue;
    const site = canonicalJiraOrigin(entry['url']);
    const cloudId = entry['id'];
    if (site === null || typeof cloudId !== 'string' || !JIRA_CLOUD_ID_RE.test(cloudId)) {
      rejected += 1;
      continue;
    }
    sites.push({ cloudId, site, complete: held.length === JIRA_SITE_SCOPES.length });
  }
  return { kind: 'ok', value: { sites, rejected } };
}

/** Who the grant acts as on that site; also proves that the token works there. */
export async function readJiraIdentity(ctx: JiraApiContext, accessToken: string, cloudId: string): Promise<JiraOutcome<JiraIdentity>> {
  const answer = await call(ctx, `${JIRA_API_BASE}${encodeURIComponent(cloudId)}/rest/api/3/myself`, bearer(accessToken), JIRA_TIMEOUT_MS);
  if (answer.kind !== 'ok') return answer;
  const body = answer.value;
  if (!isRecord(body)) return { kind: 'malformed' };
  const accountId = body['accountId'];
  if (typeof accountId !== 'string' || !JIRA_ACCOUNT_ID_RE.test(accountId)) return { kind: 'malformed' };
  return { kind: 'ok', value: { accountId, displayName: typeof body['displayName'] === 'string' ? body['displayName'] : '' } };
}

async function tokenCall(ctx: JiraApiContext, grant: Record<string, string>, timeoutMs: number): Promise<JiraOutcome<JiraTokens>> {
  const answer = await call(ctx, JIRA_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ ...grant, client_id: ctx.config.clientId, client_secret: ctx.config.clientSecret }),
  }, timeoutMs);
  if (answer.kind !== 'ok') return answer;
  const body = answer.value;
  if (!isRecord(body)) return { kind: 'malformed' };
  const accessToken = body['access_token'];
  const refreshToken = body['refresh_token'];
  const expiresIn = body['expires_in'];
  if (!isToken(accessToken) || !isToken(refreshToken)) return { kind: 'malformed' };
  if (typeof expiresIn !== 'number' || !Number.isFinite(expiresIn) || expiresIn <= 0) return { kind: 'malformed' };
  return { kind: 'ok', value: { accessToken, refreshToken, expiresIn } };
}

/** One request; the timer also covers reading the body. */
async function call(ctx: JiraApiContext, url: string, init: RequestInit, timeoutMs: number): Promise<JiraOutcome<unknown>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let status: number;
  let text: string;
  try {
    const res = await ctx.fetch(url, { ...init, redirect: 'manual', signal: controller.signal });
    status = res.status;
    text = await res.text();
  } catch {
    return { kind: 'unavailable', retry: true };
  } finally {
    clearTimeout(timer);
  }
  const body = parse(text);
  if (status >= 200 && status < 300) return body === undefined ? { kind: 'malformed' } : { kind: 'ok', value: body };
  if (url === JIRA_TOKEN_URL && isRecord(body) && body['error'] === 'invalid_grant') return { kind: 'invalid_grant' };
  if (status === 429) return { kind: 'unavailable', retry: false };
  if (status >= 500) return { kind: 'unavailable', retry: true };
  return { kind: 'service_fault', status };
}

function bearer(accessToken: string): RequestInit {
  return { method: 'GET', headers: { Accept: 'application/json', Authorization: `Bearer ${accessToken}` } };
}

/** The https origin, only when `value` is that origin (a trailing slash is allowed) and nothing else. */
export function canonicalJiraOrigin(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  const { origin } = url;
  if (url.protocol !== 'https:' || origin.length > MAX_ORIGIN_CHARS) return null;
  const given = value.toLowerCase();
  return given === origin || given === `${origin}/` ? origin : null;
}

function isToken(value: unknown): value is string {
  return typeof value === 'string' && JIRA_TOKEN_RE.test(value);
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
