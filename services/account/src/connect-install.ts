/**
 * The owner check for connect.overdeck.ai integration install links (PAN-6957).
 *
 * GET /auth/connect-install is connect's owner-check start. It accepts only one of connect's four
 * `/i/<provider>/owner` URLs, the install link's state (`<accountDoId>.<nonce>`) and an S256 challenge, then runs the
 * GitHub leg with purpose 'connect-install' and the default scope.
 *
 * After GitHub the handler only looks the person up (D-3): it never calls resolveSignIn, so a stranger who opens
 * someone else's link gets no account and no pending attempt. An existing, allowed user gets a single-use, 5-minute
 * connect code (only its SHA-256 is stored) and the browser goes back to connect, which redeems the code over the
 * ACCOUNT service binding (AccountRpc.redeemConnectCode). This flow creates no device row, no device token and no session.
 */
import type { RedeemConnectCodeInput, RedeemConnectCodeResult } from './contract.ts';
import { randomHex, s256Challenge, sha256Hex } from './crypto.ts';
import type { Env, Handler, RequestContext } from './env.ts';
import type { GitHubIdentity } from './github.ts';
import { isAllowed } from './grants.ts';
import { redirect } from './http.ts';
import { errorPage } from './pages.ts';
import { CODE_CHALLENGE_RE, CODE_VERIFIER_RE } from './pkce.ts';
import { startGitHubLeg, type Payload } from './sign-in.ts';

export const CONNECT_CODE_TTL_MS = 300_000;
export const CONNECT_STATE_RE = /^[0-9a-f]{64}\.[0-9a-f]{32}$/;
export const CONNECT_OWNER_PROVIDERS = ['linear', 'slack', 'jira', 'google-chat'] as const;

export interface ConnectInstallConfig {
  /** The connect origin, e.g. https://connect.overdeck.ai. */
  baseUrl: string;
  /** `<baseUrl>/i/<provider>/owner` for each provider: the only redirects the start route accepts. */
  callbacks: string[];
}

/** D-12: an https origin with no path, query, fragment or credentials; else null. */
export function parseConnectInstallConfig(env: Env): ConnectInstallConfig | null {
  const rawBase = (env.CONNECT_BASE_URL ?? '').trim();
  if (rawBase === '') return null;
  let url: URL;
  try {
    url = new URL(rawBase);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.pathname !== '/' || url.search !== '' || url.hash !== '' || url.username !== '' || url.password !== '') return null;
  return { baseUrl: url.origin, callbacks: CONNECT_OWNER_PROVIDERS.map((p) => `${url.origin}/i/${p}/owner`) };
}

function notAvailable(): Response {
  return errorPage(503, 'Sign-in for integrations is not available right now. Try again later.', 'Not available');
}

function invalidParam(param: string): Response {
  return errorPage(400, `The sign-in request has an invalid or missing ${param} parameter. Start again from Overdeck.`, 'Invalid sign-in request');
}

function malformed(): Response {
  return errorPage(400, 'This sign-in link is malformed. Start again from Overdeck.', 'Invalid sign-in request');
}

/** GET /auth/connect-install */
export const start: Handler = async (req, rc) => {
  const config = parseConnectInstallConfig(rc.env);
  if (!config) return notAvailable();
  const params = new URL(req.url).searchParams;
  const redirectUri = params.get('redirect_uri') ?? '';
  if (!config.callbacks.includes(redirectUri)) return invalidParam('redirect_uri');
  const state = params.get('state') ?? '';
  if (!CONNECT_STATE_RE.test(state)) return invalidParam('state');
  const codeChallenge = params.get('code_challenge') ?? '';
  if (!CODE_CHALLENGE_RE.test(codeChallenge)) return invalidParam('code_challenge');
  if (params.get('code_challenge_method') !== 'S256') return invalidParam('code_challenge_method');
  return startGitHubLeg(rc, 'connect-install', { redirectUri, clientState: state, codeChallenge });
};

interface ConnectParams {
  redirectUri: string;
  clientState: string;
  codeChallenge: string;
}

function readPayload(payload: Payload, config: ConnectInstallConfig): ConnectParams | null {
  const { redirectUri, clientState, codeChallenge } = payload;
  if (typeof redirectUri !== 'string' || typeof clientState !== 'string' || typeof codeChallenge !== 'string') return null;
  if (!config.callbacks.includes(redirectUri) || !CONNECT_STATE_RE.test(clientState) || !CODE_CHALLENGE_RE.test(codeChallenge)) return null;
  return { redirectUri, clientState, codeChallenge };
}

function redirectWith(redirectUri: string, params: Record<string, string>): Response {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return redirect(url.toString(), 302);
}

/** D-3: an existing users row, not mid-deletion, whose GitHub id is allowed; else null. Writes nothing. */
async function lookUpUser(rc: RequestContext, identity: GitHubIdentity): Promise<string | null> {
  const row = await rc.env.DB.prepare('SELECT user_id, deleted_at FROM users WHERE github_id = ?')
    .bind(identity.githubId)
    .first<{ user_id: string; deleted_at: number | null }>();
  if (!row || row.deleted_at !== null) return null;
  if (!(await isAllowed(rc, identity.githubId))) return null;
  return row.user_id;
}

/** GitHub leg continuation for purpose 'connect-install'. A lookup only: never resolveSignIn (D-3). */
export async function onGitHubIdentity(rc: RequestContext, payload: Payload, identity: GitHubIdentity): Promise<Response> {
  const config = parseConnectInstallConfig(rc.env);
  if (!config) return notAvailable();
  const params = readPayload(payload, config);
  if (!params) return malformed();

  const userId = await lookUpUser(rc, identity);
  if (userId === null) {
    return redirectWith(params.redirectUri, { error: 'access_denied', error_description: 'no_account', state: params.clientState });
  }

  const code = `odci_${randomHex(32)}`;
  await rc.env.DB.prepare(
    'INSERT INTO connect_codes (code_hash, user_id, github_login, client_state, code_challenge, redirect_uri, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  )
    .bind(await sha256Hex(code), userId, identity.login, params.clientState, params.codeChallenge, params.redirectUri, rc.deps.now() + CONNECT_CODE_TTL_MS)
    .run();
  return redirectWith(params.redirectUri, { code, state: params.clientState });
}

/** The person cancelled on GitHub. */
export async function onGitHubDenied(rc: RequestContext, payload: Payload): Promise<Response> {
  const config = parseConnectInstallConfig(rc.env);
  if (!config) return notAvailable();
  const params = readPayload(payload, config);
  if (!params) return malformed();
  return redirectWith(params.redirectUri, { error: 'access_denied', error_description: 'github_denied', state: params.clientState });
}

interface ConnectCodeRow {
  code_hash: string;
  user_id: string;
  github_login: string;
  client_state: string;
  code_challenge: string;
  redirect_uri: string;
  expires_at: number;
}

/**
 * AccountRpc.redeemConnectCode (FR-4). The row is deleted before any check, so a code is single use even when the
 * redeem fails. The user is checked again, so a grant revoked after GitHub still refuses.
 */
export async function redeemConnectCode(rc: RequestContext, input: RedeemConnectCodeInput): Promise<RedeemConnectCodeResult> {
  const config = parseConnectInstallConfig(rc.env);
  const { code, codeVerifier, redirectUri, state } = input;
  if (!config || typeof code !== 'string' || typeof codeVerifier !== 'string' || typeof state !== 'string') return { ok: false, error: 'invalid_request' };
  if (typeof redirectUri !== 'string' || !config.callbacks.includes(redirectUri) || code === '') return { ok: false, error: 'invalid_request' };

  const row = await rc.env.DB.prepare('DELETE FROM connect_codes WHERE code_hash = ? RETURNING *').bind(await sha256Hex(code)).first<ConnectCodeRow>();
  if (!row || row.expires_at <= rc.deps.now() || row.redirect_uri !== redirectUri || row.client_state !== state) return { ok: false, error: 'invalid_grant' };
  if (!CODE_VERIFIER_RE.test(codeVerifier) || (await s256Challenge(codeVerifier)) !== row.code_challenge) return { ok: false, error: 'invalid_grant' };

  const user = await rc.env.DB.prepare('SELECT github_id, deleted_at FROM users WHERE user_id = ?').bind(row.user_id).first<{ github_id: number; deleted_at: number | null }>();
  if (!user || user.deleted_at !== null || !(await isAllowed(rc, user.github_id))) return { ok: false, error: 'access_denied' };
  return { ok: true, userId: row.user_id, githubLogin: row.github_login };
}
