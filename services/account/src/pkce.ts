/**
 * PKCE loopback flow for the local dashboard (PRD PAN-4293 §7.6; D-7, D-11, D-13; RFC 7636, RFC 8252 §7.3)
 * the phone app's private-use scheme redirect (PRD PAN-4823 D-6; RFC 8252 §7.1) and the hosted share page's
 * callback (PRD PAN-4481 FR-1, FR-2), which pairs with platform=web.
 *
 * GET /auth/start validates everything before any redirect; the GitHub leg continuation issues a single-use
 * 5-minute authorization code only after resolveSignIn() allowed the identity; POST /oauth/token exchanges it
 * with the identical redirect_uri and a matching S256 verifier, re-checking the allowlist before minting (D-11).
 */
import type { RedeemResult, RedeemWebCodeInput } from './contract.ts';
import { randomHex, s256Challenge, sha256Hex } from './crypto.ts';
import { CLIENT_UPDATE_REQUIRED, CLIENT_UPDATE_REQUIRED_DESCRIPTION, currentTokenOf, defaultLabel, isValidEnvironmentId, isValidPlatform, mintDevice } from './devices.ts';
import { requestAge, requestPlace, sameOrigin, TOKEN_POWER_MESSAGE } from './device-flow.ts';
import type { Config, Handler, RequestContext } from './env.ts';
import type { GitHubIdentity } from './github.ts';
import { isAllowed } from './grants.ts';
import { html, json, readForm, redirect } from './http.ts';
import { errorPage, escapeHtml, layout } from './pages.ts';
import { resolveSignIn, startGitHubLeg, type Payload } from './sign-in.ts';

export const AUTH_CODE_TTL_MS = 300_000;
/** How long the Authorize step of a local sign-in stays valid before the person must start again (PAN-6231). */
export const SIGN_IN_CONFIRM_TTL_MS = 600_000;
export const CONFIRM_EXPIRED_MESSAGE = 'This sign-in expired or was already used. Start it again from Overdeck.';
export const SIGN_IN_REJECTED_MESSAGE = 'Request rejected.';
export const LOCAL_SIGN_IN_WARNING =
  'Authorize only if you just started this sign-in yourself on this computer or device. If you did not, close this tab.';
export const CODE_CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;
export const CODE_VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** D-7: http, loopback host, any port, no userinfo, no fragment. Returns the normalized string or null. */
export function validateLoopbackRedirect(raw: string | null): string | null {
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:') return null;
  if (!LOOPBACK_HOSTS.has(url.hostname)) return null;
  if (url.username !== '' || url.password !== '') return null;
  if (url.hash !== '' || raw.includes('#')) return null;
  return raw;
}

/** The phone app's private-use scheme redirect (RFC 8252 §7.1), allowed exactly. */
export const NATIVE_APP_REDIRECT = 'ai.overdeck.app:/oauth/callback';

/** The hosted share page's callback (PAN-4481), allowed exactly; null when SHARE_BASE_URL is unset. */
export function shareRedirectUri(config: Config): string | null {
  return config.shareBaseUrl === null ? null : `${config.shareBaseUrl}/auth/callback`;
}

export function validateShareRedirect(raw: string | null, config: Config): string | null {
  const expected = shareRedirectUri(config);
  return expected !== null && raw === expected ? raw : null;
}

export function validateClientRedirect(raw: string | null, config: Config): string | null {
  if (raw === NATIVE_APP_REDIRECT) return raw;
  return validateShareRedirect(raw, config) ?? validateLoopbackRedirect(raw);
}

interface StartParams {
  redirectUri: string;
  clientState: string;
  codeChallenge: string;
  platform: string;
  environmentId: string;
  /** Where the sign-in was started, from the /auth/start request's Cloudflare location; shown on the Authorize step (PAN-6231). */
  requestPlace?: string | null;
  /** When /auth/start ran, for the Authorize step's "N minutes ago" (PAN-6231). */
  startedAt?: number;
}

function parseStart(url: URL, config: Config): { ok: true; params: StartParams } | { ok: false; param: string } {
  const redirectUri = validateClientRedirect(url.searchParams.get('redirect_uri'), config);
  if (!redirectUri) return { ok: false, param: 'redirect_uri' };
  const clientState = url.searchParams.get('state') ?? '';
  if (clientState.length < 1 || clientState.length > 256) return { ok: false, param: 'state' };
  const codeChallenge = url.searchParams.get('code_challenge') ?? '';
  if (!CODE_CHALLENGE_RE.test(codeChallenge)) return { ok: false, param: 'code_challenge' };
  if (url.searchParams.get('code_challenge_method') !== 'S256') return { ok: false, param: 'code_challenge_method' };
  const platform = url.searchParams.get('platform') ?? '';
  if (!isValidPlatform(platform)) return { ok: false, param: 'platform' };
  // The share redirect and platform=web come only as a pair (FR-2).
  const isShare = validateShareRedirect(redirectUri, config) !== null;
  if (isShare !== (platform === 'web')) return { ok: false, param: 'platform' };
  const environmentId = url.searchParams.get('environment_id') ?? '';
  if (!isValidEnvironmentId(environmentId)) return { ok: false, param: 'environment_id' };
  return { ok: true, params: { redirectUri, clientState, codeChallenge, platform, environmentId } };
}

/** GET /auth/start */
export const start: Handler = async (req, rc) => {
  const parsed = parseStart(new URL(req.url), rc.config);
  if (!parsed.ok) {
    return errorPage(400, `The sign-in request has an invalid or missing ${parsed.param} parameter. Start again from Overdeck.`, 'Invalid sign-in request');
  }
  // Capture where and when the sign-in started here, where the request still carries Cloudflare's location, so the
  // Authorize step can show it after the GitHub leg (PAN-6231); the callback request is the person's browser, not the client.
  return startGitHubLeg(rc, 'pkce', { ...parsed.params, requestPlace: requestPlace(req), startedAt: rc.deps.now() });
};

function readPayload(payload: Payload, config: Config): StartParams | null {
  const { redirectUri, clientState, codeChallenge, platform, environmentId } = payload;
  if ([redirectUri, clientState, codeChallenge, platform, environmentId].some((v) => typeof v !== 'string')) return null;
  if (!validateClientRedirect(redirectUri as string, config)) return null;
  const requestPlace = typeof payload.requestPlace === 'string' ? payload.requestPlace : null;
  const startedAt = typeof payload.startedAt === 'number' ? payload.startedAt : undefined;
  return { redirectUri, clientState, codeChallenge, platform, environmentId, requestPlace, startedAt } as StartParams;
}

function clientUrl(redirectUri: string, params: Record<string, string>): string {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return url.toString();
}

/** A 302 to the client. Used where the response is not a form submission: the share mint, a refusal, a GitHub cancel. */
function redirectToClient(redirectUri: string, params: Record<string, string>): Response {
  return redirect(clientUrl(redirectUri, params), 302);
}

/**
 * The page that ends the Authorize step. It is the response to the POST /auth/confirm form, so it must not be a
 * redirect: the CSP `form-action` would block a 302 to a loopback or private-use-scheme client. A meta refresh is
 * a top-level navigation, which `form-action` does not govern, and it reaches both a loopback port and the native
 * app scheme (PAN-6231). `url` carries the authorization code or the error, exactly as the 302 path would.
 */
function completionPage(url: string): Response {
  const safe = escapeHtml(url);
  return html(
    layout(
      'Signing in',
      `<h1>Signing you in…</h1>
<meta http-equiv="refresh" content="0; url=${safe}">
<p>Return to your app or terminal. If it does not continue on its own, <a href="${safe}">continue here</a>.</p>`,
    ),
  );
}

async function mintAuthCode(rc: RequestContext, params: StartParams, userId: string): Promise<string> {
  const code = `odc_${randomHex(32)}`;
  await rc.env.DB.prepare(
    'INSERT INTO auth_codes (code_hash, user_id, code_challenge, redirect_uri, platform, environment_id, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  )
    .bind(await sha256Hex(code), userId, params.codeChallenge, params.redirectUri, params.platform, params.environmentId, rc.deps.now() + AUTH_CODE_TTL_MS)
    .run();
  return code;
}

/** The Authorize page for a local sign-in: who is connecting, from where and when, what the token can do, and the warning. */
function confirmPage(confirmToken: string, platform: string, place: string | null, startedAt: number, now: number): string {
  const device = escapeHtml(defaultLabel(platform));
  const where = place === null ? 'an unknown location' : `<strong>${escapeHtml(place)}</strong>`;
  return layout(
    'Confirm sign-in',
    `<h1>Finish signing in</h1>
<p>A <strong>${device}</strong> is signing in to your Overdeck account.</p>
<p>Requested from ${where} ${escapeHtml(requestAge(startedAt, now))}.</p>
<p>${escapeHtml(TOKEN_POWER_MESSAGE)}</p>
<p class="warn">${escapeHtml(LOCAL_SIGN_IN_WARNING)}</p>
<form method="post" action="/auth/confirm">
  <input type="hidden" name="confirm_token" value="${escapeHtml(confirmToken)}">
  <button type="submit">Authorize</button>
</form>`,
  );
}

/** Holds the resolved sign-in until the person confirms, then renders the Authorize page (PAN-6231). */
async function startConfirmation(rc: RequestContext, params: StartParams, userId: string): Promise<Response> {
  const confirmToken = randomHex(32);
  const now = rc.deps.now();
  const startedAt = params.startedAt ?? now;
  await rc.env.DB.prepare(
    'INSERT INTO sign_in_confirmations (confirm_token_hash, user_id, redirect_uri, client_state, code_challenge, platform, environment_id, request_place, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  )
    .bind(await sha256Hex(confirmToken), userId, params.redirectUri, params.clientState, params.codeChallenge, params.platform, params.environmentId, params.requestPlace ?? null, startedAt, now + SIGN_IN_CONFIRM_TTL_MS)
    .run();
  return html(confirmPage(confirmToken, params.platform, params.requestPlace ?? null, startedAt, now));
}

/**
 * GitHub leg continuation for purpose 'pkce' (§7.6 step 2). The hosted share page (platform=web) redirects to a
 * fixed overdeck.ai https origin, so no bystander can point it at a listener they control, and it mints at once.
 * Every local client — a loopback port or the native app scheme — first gets an explicit Authorize step, so a
 * sign-in the person did not start cannot mint a token on its own (PAN-6231).
 */
export async function onGitHubIdentity(rc: RequestContext, payload: Payload, identity: GitHubIdentity): Promise<Response> {
  const params = readPayload(payload, rc.config);
  if (!params) return errorPage(400, 'This sign-in link is malformed. Start again from Overdeck.', 'Invalid sign-in request');

  const resolution = await resolveSignIn(rc, identity, 'pkce');
  if (!resolution.allowed) {
    return redirectToClient(params.redirectUri, { error: 'access_denied', error_description: resolution.reason, state: params.clientState });
  }

  if (validateShareRedirect(params.redirectUri, rc.config) !== null) {
    const code = await mintAuthCode(rc, params, resolution.userId);
    return redirectToClient(params.redirectUri, { code, state: params.clientState });
  }
  return startConfirmation(rc, params, resolution.userId);
}

interface ConfirmationRow {
  user_id: string;
  redirect_uri: string;
  client_state: string;
  code_challenge: string;
  platform: string;
  environment_id: string;
  expires_at: number;
}

/**
 * POST /auth/confirm: the Authorize button of a local sign-in. Same-origin only, so a cross-site form cannot drive a
 * victim's browser through it (as /activate/confirm is protected). The confirmation is single-use, the allowlist is
 * re-checked before minting (D-11), and the authorization code is delivered to the client with a meta refresh.
 */
export const confirmSignIn: Handler = async (req, rc) => {
  if (!sameOrigin(req, rc)) return errorPage(403, SIGN_IN_REJECTED_MESSAGE, 'Request rejected');
  const form = await readForm(req);
  const token = form?.get('confirm_token') ?? '';
  if (!/^[0-9a-f]{64}$/.test(token)) return errorPage(400, CONFIRM_EXPIRED_MESSAGE, 'Sign-in expired');

  const row = await rc.env.DB.prepare('DELETE FROM sign_in_confirmations WHERE confirm_token_hash = ? RETURNING *').bind(await sha256Hex(token)).first<ConfirmationRow>();
  if (!row || row.expires_at <= rc.deps.now()) return errorPage(400, CONFIRM_EXPIRED_MESSAGE, 'Sign-in expired');

  const params: StartParams = {
    redirectUri: row.redirect_uri,
    clientState: row.client_state,
    codeChallenge: row.code_challenge,
    platform: row.platform,
    environmentId: row.environment_id,
  };

  // D-11: the identity was allowed when the GitHub leg ran; re-check before issuing the code in case it was revoked since.
  const user = await rc.env.DB.prepare('SELECT github_id, deleted_at FROM users WHERE user_id = ?').bind(row.user_id).first<{ github_id: number; deleted_at: number | null }>();
  if (!user || user.deleted_at !== null || !(await isAllowed(rc, user.github_id))) {
    return completionPage(clientUrl(params.redirectUri, { error: 'access_denied', error_description: 'access_denied', state: params.clientState }));
  }

  const code = await mintAuthCode(rc, params, row.user_id);
  return completionPage(clientUrl(params.redirectUri, { code, state: params.clientState }));
};

/** The user cancelled on github.com. */
export async function onGitHubDenied(rc: RequestContext, payload: Payload): Promise<Response> {
  const params = readPayload(payload, rc.config);
  if (!params) return errorPage(400, 'This sign-in link is malformed. Start again from Overdeck.', 'Invalid sign-in request');
  return redirectToClient(params.redirectUri, { error: 'access_denied', error_description: 'github_denied', state: params.clientState });
}

interface AuthCodeRow {
  code_hash: string;
  user_id: string;
  code_challenge: string;
  redirect_uri: string;
  platform: string;
  environment_id: string;
  expires_at: number;
}

/**
 * Redeems a PKCE authorization code (§7.6 step 3): single use, 5-minute expiry, identical redirect_uri,
 * S256 verifier, and an allowlist re-check before minting (D-11).
 */
export async function redeemAuthorizationCode(
  rc: RequestContext,
  input: RedeemWebCodeInput,
  /** The `current_token` field: undefined when absent (an older client), '' for a client with no token. */
  currentToken: string | undefined,
): Promise<RedeemResult | { ok: false; error: typeof CLIENT_UPDATE_REQUIRED }> {
  const { code, codeVerifier, redirectUri } = input;
  if (code === '' || redirectUri === '' || !CODE_VERIFIER_RE.test(codeVerifier)) return { ok: false, error: 'invalid_request' };

  // Single use even when the exchange then fails: the row is gone before any check runs.
  const row = await rc.env.DB.prepare('DELETE FROM auth_codes WHERE code_hash = ? RETURNING *').bind(await sha256Hex(code)).first<AuthCodeRow>();
  if (!row || row.expires_at <= rc.deps.now() || row.redirect_uri !== redirectUri) return { ok: false, error: 'invalid_grant' };
  if ((await s256Challenge(codeVerifier)) !== row.code_challenge) return { ok: false, error: 'invalid_grant' };

  const user = await rc.env.DB.prepare('SELECT github_id, deleted_at FROM users WHERE user_id = ?').bind(row.user_id).first<{ github_id: number; deleted_at: number | null }>();
  if (!user || user.deleted_at !== null || !(await isAllowed(rc, user.github_id))) return { ok: false, error: 'access_denied' };

  const minted = await mintDevice(rc, row.user_id, row.platform, row.environment_id, currentToken);
  if (!minted.ok) return { ok: false, error: minted.error };
  return { ok: true, accessToken: minted.token, deviceId: minted.deviceId, label: minted.label };
}

/** POST /oauth/token with grant_type=authorization_code (§7.6 step 3). */
export async function exchangeAuthorizationCode(rc: RequestContext, form: URLSearchParams): Promise<Response> {
  const result = await redeemAuthorizationCode(
    rc,
    { code: form.get('code') ?? '', codeVerifier: form.get('code_verifier') ?? '', redirectUri: form.get('redirect_uri') ?? '' },
    currentTokenOf(form),
  );
  if (!result.ok) return json(result.error === CLIENT_UPDATE_REQUIRED ? { error: result.error, error_description: CLIENT_UPDATE_REQUIRED_DESCRIPTION } : { error: result.error }, 400);
  return json({ access_token: result.accessToken, token_type: 'Bearer', device_id: result.deviceId, label: result.label });
}

/** AccountRpc.redeemWebCode (PAN-4481 FR-3): only codes issued to the share redirect. */
export async function redeemWebCode(rc: RequestContext, input: RedeemWebCodeInput): Promise<RedeemResult> {
  if (validateShareRedirect(input.redirectUri, rc.config) === null) return { ok: false, error: 'invalid_request' };
  // The share page sends no proof, so it never rotates; a browser is never refused (that is desktop-only).
  const result = await redeemAuthorizationCode(rc, input, '');
  return result.ok || result.error !== CLIENT_UPDATE_REQUIRED ? result : { ok: false, error: 'access_denied' };
}
