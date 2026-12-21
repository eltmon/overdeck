/**
 * Linear OAuth and GraphQL client for the integration intake (PRD PAN-6140 WI-4). Web APIs only.
 *
 * Every call goes through the injected `fetch` with a 5 s timeout: an AbortController whose timer is
 * created with `setTimeout` (so fake timers drive it in tests) and cleared in `finally`.
 *
 * Failure kinds the callers act on:
 * - `LinearUnavailable`: a network error, a timeout, a 5xx (or any other unexpected status) or a
 *   malformed answer. Nothing about the install changes (D-6140-15 retries once, then answers
 *   `upstream_unavailable`).
 * - `{ error: 'invalid_grant' }` from `refreshTokens`: Linear refused the refresh token (400 or 401).
 * - `LinearOAuthError`: Linear refused an authorization code (a 4xx from the token endpoint).
 * - `LinearUnauthorized`: a GraphQL call answered 401, so the access token is dead.
 * - `LinearGraphqlError`: a GraphQL call answered 200 with `errors`, or a mutation reported no success.
 *
 * No error message carries a token, a code or a response body.
 */
import type { LinearConfig } from '../env.ts';

export const LINEAR_AUTHORIZE_URL = 'https://linear.app/oauth/authorize';
export const LINEAR_TOKEN_URL = 'https://api.linear.app/oauth/token';
export const LINEAR_REVOKE_URL = 'https://api.linear.app/oauth/revoke';
export const LINEAR_GRAPHQL_URL = 'https://api.linear.app/graphql';
/** The agent install scopes: delegation (`app:assignable`) and mentions (`app:mentionable`). */
export const LINEAR_APP_SCOPES = 'read,write,app:assignable,app:mentionable';

/** Linear's authorization URL: `scope=read` for the installer's identity, or the `actor=app` install with consent. */
export function linearAuthorizeUrl(config: LinearConfig, redirectUri: string, state: string, app: boolean): string {
  const params = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: app ? LINEAR_APP_SCOPES : 'read',
    state,
  });
  if (app) {
    params.set('actor', 'app');
    params.set('prompt', 'consent');
  }
  return `${LINEAR_AUTHORIZE_URL}?${params.toString()}`;
}
/** Every Linear request is aborted after this long. */
export const LINEAR_TIMEOUT_MS = 5_000;

export interface LinearApiContext {
  readonly fetch: typeof fetch;
  readonly config: LinearConfig;
}

export interface LinearTokens {
  readonly accessToken: string;
  readonly refreshToken: string;
  /** Seconds. */
  readonly expiresIn: number;
}

export interface LinearOrganization {
  readonly id: string;
  readonly name: string;
}

export interface LinearViewer {
  readonly id: string;
  readonly name: string;
  readonly organization: LinearOrganization;
}

export interface LinearAppIdentity {
  readonly appUserId: string;
  readonly organization: LinearOrganization;
}

/** The `content` of an `agentActivityCreate` input for the activity kinds the Worker posts. */
export interface LinearActivityContent {
  readonly type: 'thought' | 'elicitation' | 'response' | 'error';
  readonly body: string;
}

export class LinearUnavailable extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'LinearUnavailable';
  }
}

export class LinearUnauthorized extends Error {
  constructor() {
    super('Linear answered 401 Unauthorized');
    this.name = 'LinearUnauthorized';
  }
}

export class LinearOAuthError extends Error {
  constructor(
    readonly status: number,
    /** The OAuth `error` field (for instance `invalid_grant`), or null when the answer had none. */
    readonly code: string | null,
  ) {
    super(`Linear refused the authorization code (HTTP ${status}${code === null ? '' : `, ${code}`})`);
    this.name = 'LinearOAuthError';
  }
}

export class LinearGraphqlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LinearGraphqlError';
  }
}

/** Exchanges an authorization code; throws `LinearOAuthError` on a 4xx, `LinearUnavailable` otherwise. */
export async function exchangeCode(ctx: LinearApiContext, code: string, redirectUri: string): Promise<LinearTokens> {
  const res = await tokenRequest(ctx, { grant_type: 'authorization_code', code, redirect_uri: redirectUri });
  if (res.status >= 400 && res.status < 500) throw new LinearOAuthError(res.status, oauthErrorCode(res));
  return parseTokens(res);
}

/** Every refresh returns a new refresh token; the old one must not be used again. */
export async function refreshTokens(ctx: LinearApiContext, refreshToken: string): Promise<LinearTokens | { error: 'invalid_grant' }> {
  const res = await tokenRequest(ctx, { grant_type: 'refresh_token', refresh_token: refreshToken });
  if (res.status === 400 || res.status === 401) return { error: 'invalid_grant' };
  return parseTokens(res);
}

/** Best effort: never throws. */
export async function revokeToken(ctx: LinearApiContext, token: string): Promise<void> {
  try {
    await request(ctx, LINEAR_REVOKE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token, client_id: ctx.config.clientId, client_secret: ctx.config.clientSecret }).toString(),
    });
  } catch {
    // Revocation is a courtesy; the token expires on its own.
  }
}

export async function graphql<T>(ctx: LinearApiContext, accessToken: string, query: string, variables: Record<string, unknown> = {}): Promise<T> {
  const res = await request(ctx, LINEAR_GRAPHQL_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
    body: JSON.stringify({ query, variables }),
  });
  if (res.status === 401) throw new LinearUnauthorized();
  if (res.status !== 200) throw new LinearUnavailable(`Linear GraphQL answered HTTP ${res.status}`);
  const body = readJson(res);
  if (!isRecord(body)) throw new LinearUnavailable('Linear GraphQL answered a malformed body');
  if (Array.isArray(body['errors']) && body['errors'].length > 0) {
    const first: unknown = body['errors'][0];
    const message = isRecord(first) && typeof first['message'] === 'string' ? first['message'] : 'unknown error';
    throw new LinearGraphqlError(`Linear GraphQL error: ${message.slice(0, 200)}`);
  }
  if (!isRecord(body['data'])) throw new LinearUnavailable('Linear GraphQL answered no data');
  return body['data'] as T;
}

/** The user behind a token, with their organization (the identify step, D-6140-3). */
export async function viewerIdentity(ctx: LinearApiContext, token: string): Promise<LinearViewer> {
  const data = await graphql<unknown>(ctx, token, 'query { viewer { id name organization { id name } } }');
  const viewer = isRecord(data) ? data['viewer'] : undefined;
  if (!isRecord(viewer) || !nonEmpty(viewer['id']) || typeof viewer['name'] !== 'string') {
    throw new LinearUnavailable('Linear answered a malformed viewer');
  }
  return { id: viewer['id'], name: viewer['name'], organization: organizationOf(viewer['organization']) };
}

/** The app user an `actor=app` token acts as, with its organization. */
export async function appIdentity(ctx: LinearApiContext, token: string): Promise<LinearAppIdentity> {
  const data = await graphql<unknown>(ctx, token, 'query { viewer { id organization { id name } } }');
  const viewer = isRecord(data) ? data['viewer'] : undefined;
  if (!isRecord(viewer) || !nonEmpty(viewer['id'])) throw new LinearUnavailable('Linear answered a malformed viewer');
  return { appUserId: viewer['id'], organization: organizationOf(viewer['organization']) };
}

const AGENT_ACTIVITY_CREATE = 'mutation AgentActivityCreate($input: AgentActivityCreateInput!) { agentActivityCreate(input: $input) { success } }';

export async function createActivity(
  ctx: LinearApiContext,
  token: string,
  sessionId: string,
  content: LinearActivityContent,
  ephemeral?: boolean,
): Promise<void> {
  const input: Record<string, unknown> = { agentSessionId: sessionId, content: { type: content.type, body: content.body } };
  if (ephemeral !== undefined) input['ephemeral'] = ephemeral;
  const data = await graphql<unknown>(ctx, token, AGENT_ACTIVITY_CREATE, { input });
  const result = isRecord(data) ? data['agentActivityCreate'] : undefined;
  if (!isRecord(result) || result['success'] !== true) throw new LinearGraphqlError('agentActivityCreate reported no success');
}

/** A Linear answer, read whole inside the timeout. */
interface LinearResponse {
  readonly status: number;
  readonly text: string;
}

/** One request with the 5 s timeout; a network error or an abort becomes `LinearUnavailable`. */
async function request(ctx: LinearApiContext, url: string, init: RequestInit): Promise<LinearResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('Linear request timed out')), LINEAR_TIMEOUT_MS);
  try {
    const res = await ctx.fetch(url, { ...init, signal: controller.signal });
    // Read the body inside the timeout too, so a stalled body cannot hang the caller.
    return { status: res.status, text: await res.text() };
  } catch (err) {
    throw new LinearUnavailable(controller.signal.aborted ? 'Linear request timed out' : 'Linear request failed', { cause: err });
  } finally {
    clearTimeout(timer);
  }
}

function tokenRequest(ctx: LinearApiContext, fields: Record<string, string>): Promise<LinearResponse> {
  return request(ctx, LINEAR_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ ...fields, client_id: ctx.config.clientId, client_secret: ctx.config.clientSecret }).toString(),
  });
}

function parseTokens(res: LinearResponse): LinearTokens {
  if (res.status !== 200) {
    throw new LinearUnavailable(`Linear token endpoint answered HTTP ${res.status}`);
  }
  const body = readJson(res);
  if (!isRecord(body) || !nonEmpty(body['access_token']) || !nonEmpty(body['refresh_token'])) {
    throw new LinearUnavailable('Linear token endpoint answered a malformed body');
  }
  const expiresIn = body['expires_in'];
  if (typeof expiresIn !== 'number' || !Number.isFinite(expiresIn) || expiresIn <= 0) {
    throw new LinearUnavailable('Linear token endpoint answered no expires_in');
  }
  return { accessToken: body['access_token'], refreshToken: body['refresh_token'], expiresIn };
}

function oauthErrorCode(res: LinearResponse): string | null {
  const body = readJson(res);
  return isRecord(body) && typeof body['error'] === 'string' ? body['error'].slice(0, 64) : null;
}

function organizationOf(value: unknown): LinearOrganization {
  if (!isRecord(value) || !nonEmpty(value['id']) || typeof value['name'] !== 'string') {
    throw new LinearUnavailable('Linear answered a malformed organization');
  }
  return { id: value['id'], name: value['name'] };
}

function readJson(res: LinearResponse): unknown {
  try {
    return JSON.parse(res.text) as unknown;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}
