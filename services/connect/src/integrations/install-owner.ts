/**
 * The owner check for integration install links (PAN-6957), shared by the Linear, Slack, Jira and Google Chat routes.
 *
 * An install link (`/i/<provider>/install?state=<doId>.<nonce>`) must be finished by the overdeck.ai account
 * that asked for it, in the browser that opened it. connect cannot read the account.overdeck.ai session, so
 * `/install` sends the browser there instead of to the provider:
 *
 * 1. `startOwnerCheck`: a fresh verifier (64 hex) becomes the owner cookie `__Host-od_install_<provider>` and,
 *    as its SHA-256 (the browser hash), the state's owner row (`owner-begin`). The browser goes to
 *    `<ACCOUNT_BASE_URL>/auth/connect-install` with the state and the verifier's S256 challenge.
 * 2. account.overdeck.ai signs the person in with GitHub, looks the account up and returns a single-use
 *    `odci_` code to `/i/<provider>/owner`.
 * 3. `ownerReturn` redeems the code over the ACCOUNT binding with the cookie as PKCE verifier, checks that the
 *    account's DO is the one the state names, marks the owner verified (`owner-verify`) and only then sends
 *    the browser to the provider's consent screen, exactly as `/install` did before.
 *
 * Every later state op carries the browser hash, and the account DO refuses (and spends) a state whose owner
 * row is missing, unverified or another browser's (account-store.ts). The provider callbacks use
 * `ownerBrowserHash`, `refuseOtherBrowser` and `clearOwnerCookie`.
 *
 * The raw state travels to account.overdeck.ai. No page or log line carries a code, the verifier, the state,
 * a user id or a token; pages are `htmlPage` (escaped, `default-src 'none'`). This module imports no
 * `*-routes.ts` file.
 */
import { jiraInstallsOpen, parseGoogleChatConfig, parseJiraConfig, parseLinearConfig, parseOwnerCheckConfig, parseSlackConfig } from '../env.ts';
import { bytesToHex } from '../fingerprint.ts';
import { json } from '../http.ts';
import { sha256Hex } from '../inbox.ts';
import { logFrame } from '../log.ts';
import type { Handler, RequestContext } from '../routes.ts';
import { GOOGLE_CHAT_PATHS, googleAuthorizeUrl } from './google-chat-api.ts';
import type { InstallState } from './install-state.ts';
import { integrationStateOp, redirect, stateOf } from './install-state.ts';
import { JIRA_PATHS, JIRA_PAUSED_TEXT, jiraAuthorizeUrl } from './jira-api.ts';
import { linearAuthorizeUrl } from './linear-api.ts';
import { htmlPage } from './pages.ts';
import { SLACK_PATHS, slackAuthorizeUrl } from './slack-api.ts';

export type OwnerProvider = 'linear' | 'slack' | 'jira' | 'google-chat';

export const OWNER_PATHS: Record<OwnerProvider, string> = {
  linear: '/i/linear/owner',
  slack: '/i/slack/owner',
  jira: '/i/jira/owner',
  'google-chat': '/i/google-chat/owner',
};

/** How long the owner cookie lives: the state's own 15 minutes. */
const OWNER_COOKIE_MAX_AGE_S = 900;
const VERIFIER_RE = /^[0-9a-f]{64}$/;

export function ownerCookieName(provider: OwnerProvider): string {
  return `__Host-od_install_${provider}`;
}

export const OWNER_PAGE_TEXT = {
  wrongAccount: (login: string | null) =>
    'This sign-in link belongs to a different overdeck.ai account, so nothing was connected.' +
    (login === null ? '' : ` GitHub signed you in as ${login}.`) +
    ' Start again from Overdeck on a machine signed in to your own account.',
  otherBrowser: 'Finish this sign-in in the browser where you opened the link. Nothing was connected. Start again from Overdeck.',
  cancelled: 'Sign-in cancelled. Nothing was connected.',
  unavailable: 'overdeck.ai did not answer, so nothing was connected. Open the link again in a minute.',
  notAvailable: 'Sign-in is not available right now. Try again later.',
  expired: 'This sign-in link has expired or was already used. Start again from Overdeck.',
} as const;

const wrongAccountPage = (login: string | null): Response => htmlPage(403, 'Different overdeck.ai account', OWNER_PAGE_TEXT.wrongAccount(login));
const otherBrowserPage = (): Response => htmlPage(403, 'Finish in the same browser', OWNER_PAGE_TEXT.otherBrowser);
const cancelledPage = (): Response => htmlPage(200, 'Sign-in cancelled', OWNER_PAGE_TEXT.cancelled);
const unavailablePage = (): Response => htmlPage(502, 'overdeck.ai did not answer', OWNER_PAGE_TEXT.unavailable);
const notAvailablePage = (): Response => htmlPage(503, 'Sign-in is not available', OWNER_PAGE_TEXT.notAvailable);
const expiredPage = (): Response => htmlPage(400, 'Sign-in link expired', OWNER_PAGE_TEXT.expired);

/** RFC 7636 S256: base64url (no padding) of SHA-256 over the verifier's ASCII bytes, as account's s256Challenge. */
async function s256Challenge(verifier: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  let binary = '';
  for (const byte of digest) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** The owner cookie's verifier; null when absent or not 64 lowercase hex. */
function ownerVerifier(req: Request, provider: OwnerProvider): string | null {
  const name = ownerCookieName(provider);
  for (const part of (req.headers.get('Cookie') ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0 || part.slice(0, eq).trim() !== name) continue;
    const value = part.slice(eq + 1).trim();
    return VERIFIER_RE.test(value) ? value : null;
  }
  return null;
}

/** The SHA-256 of the owner cookie, which every state op after `/install` must carry; null without the cookie. */
export async function ownerBrowserHash(req: Request, provider: OwnerProvider): Promise<string | null> {
  const verifier = ownerVerifier(req, provider);
  return verifier === null ? null : sha256Hex(verifier);
}

/**
 * D-9: drops the owner cookie. Call it only after a state op carrying this request's browser hash answered
 * 200: the cookie is one per provider, so on any other page it may belong to a newer install (PAN-6972).
 */
export function clearOwnerCookie(res: Response, provider: OwnerProvider): Response {
  res.headers.append('Set-Cookie', `${ownerCookieName(provider)}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`);
  return res;
}

/** D-9: a request without the owner cookie spends the state, before any provider call. */
export async function refuseOtherBrowser(state: InstallState, provider: OwnerProvider): Promise<Response> {
  await integrationStateOp(state, provider, { op: 'spend' });
  return otherBrowserPage();
}

/** The "other browser" page, for a state op that answered 403 not_owner (the DO has already spent the state). */
export function otherBrowser(): Response {
  return otherBrowserPage();
}

/**
 * FR-1: binds the state to this browser and sends it to account.overdeck.ai's owner check. A 503 page without
 * ACCOUNT_BASE_URL; null when the state is unknown, so the caller shows its own expired page.
 */
export async function startOwnerCheck(rc: RequestContext, state: InstallState, provider: OwnerProvider): Promise<Response | null> {
  const ownerConfig = parseOwnerCheckConfig(rc.env);
  if (ownerConfig === null) {
    logFrame(`${provider}-install`, null, 'not_available');
    return notAvailablePage();
  }
  const verifier = bytesToHex(rc.deps.randomBytes(32));
  const begun = await integrationStateOp(state, provider, { op: 'owner-begin', browserHash: await sha256Hex(verifier) });
  if (begun.status !== 200) return null;
  const params = new URLSearchParams({
    redirect_uri: `${rc.config.publicBaseUrl}${OWNER_PATHS[provider]}`,
    state: state.raw,
    code_challenge: await s256Challenge(verifier),
    code_challenge_method: 'S256',
  });
  const res = redirect(`${ownerConfig.accountBaseUrl}/auth/connect-install?${params.toString()}`);
  res.headers.append('Set-Cookie', `${ownerCookieName(provider)}=${verifier}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${OWNER_COOKIE_MAX_AGE_S}`);
  return res;
}

/** Each provider's configuration gate and the authorize URL `/install` used to redirect to. */
const PROVIDERS: Record<OwnerProvider, { gate(rc: RequestContext): Response | null; authorizeUrl(rc: RequestContext, state: string): string | null }> = {
  linear: {
    gate: (rc) => (parseLinearConfig(rc.env) === null ? json({ error: 'linear_not_configured' }, 503) : null),
    authorizeUrl: (rc, state) => {
      const config = parseLinearConfig(rc.env);
      return config === null ? null : linearAuthorizeUrl(config, `${rc.config.publicBaseUrl}/i/linear/identify`, state, false);
    },
  },
  slack: {
    gate: (rc) => (parseSlackConfig(rc.env) === null ? json({ error: 'slack_not_configured' }, 503) : null),
    authorizeUrl: (rc, state) => {
      const config = parseSlackConfig(rc.env);
      return config === null ? null : slackAuthorizeUrl(config, `${rc.config.publicBaseUrl}${SLACK_PATHS.callback}`, state);
    },
  },
  jira: {
    gate: (rc) => {
      if (parseJiraConfig(rc.env) === null) return json({ error: 'jira_not_configured' }, 503);
      return jiraInstallsOpen(rc.env) ? null : htmlPage(503, 'Jira sign-in is paused', JIRA_PAUSED_TEXT);
    },
    authorizeUrl: (rc, state) => {
      const config = parseJiraConfig(rc.env);
      return config === null ? null : jiraAuthorizeUrl(config, `${rc.config.publicBaseUrl}${JIRA_PATHS.callback}`, state);
    },
  },
  'google-chat': {
    gate: (rc) => (parseGoogleChatConfig(rc.env) === null ? json({ error: 'google_chat_not_configured' }, 503) : null),
    authorizeUrl: (rc, state) => {
      const config = parseGoogleChatConfig(rc.env);
      return config === null ? null : googleAuthorizeUrl(config, `${rc.config.publicBaseUrl}${GOOGLE_CHAT_PATHS.callback}`, state);
    },
  },
};

/** GET /i/<provider>/owner?code=…&state=…: the owner check's return from account.overdeck.ai (D-8). */
export function ownerReturn(provider: OwnerProvider): Handler {
  const frame = `${provider}-owner`;
  /** Spends the state and answers `page`, or the expired page when there was no such state (D-8). */
  const spent = async (state: InstallState, outcome: string, page: () => Response): Promise<Response> => {
    const unknown = (await integrationStateOp(state, provider, { op: 'spend' })).status === 404;
    logFrame(frame, null, unknown ? 'expired' : outcome);
    return unknown ? expiredPage() : page();
  };
  return async (req, rc) => {
    const gated = PROVIDERS[provider].gate(rc);
    if (gated !== null) return gated;
    if (parseOwnerCheckConfig(rc.env) === null) {
      logFrame(frame, null, 'not_available');
      return notAvailablePage();
    }
    const url = new URL(req.url);
    const state = await stateOf(rc, url);
    if (state === null) {
      logFrame(frame, null, 'expired');
      return expiredPage();
    }
    const verifier = ownerVerifier(req, provider);
    if (verifier === null) return spent(state, 'other_browser', otherBrowserPage);
    if (url.searchParams.has('error')) {
      return url.searchParams.get('error_description') === 'github_denied'
        ? spent(state, 'cancelled', cancelledPage)
        : spent(state, 'wrong_account', () => wrongAccountPage(null));
    }
    const codes = url.searchParams.getAll('code');
    const code = codes[0];
    if (codes.length !== 1 || !code) return spent(state, 'expired', expiredPage);

    // A failed call keeps the state, so the person can open the link again (D-10).
    let redeemed: Awaited<ReturnType<NonNullable<typeof rc.env.ACCOUNT.redeemConnectCode>>>;
    try {
      if (typeof rc.env.ACCOUNT.redeemConnectCode !== 'function') throw new Error('no redeemConnectCode');
      redeemed = await rc.env.ACCOUNT.redeemConnectCode({ code, codeVerifier: verifier, redirectUri: `${rc.config.publicBaseUrl}${OWNER_PATHS[provider]}`, state: state.raw });
    } catch {
      logFrame(frame, null, 'unavailable');
      return unavailablePage();
    }
    if (!redeemed.ok) {
      return redeemed.error === 'access_denied' ? spent(state, 'wrong_account', () => wrongAccountPage(null)) : spent(state, 'expired', expiredPage);
    }
    // D-4: the comparison happens here; account.overdeck.ai never learns which account DO a link names.
    if (rc.env.DIRECTORY.idFromName(redeemed.userId).toString() !== state.accountDoId) {
      const login = redeemed.githubLogin;
      return spent(state, 'wrong_account', () => wrongAccountPage(login));
    }
    const verified = await integrationStateOp(state, provider, { op: 'owner-verify', browserHash: await sha256Hex(verifier) });
    const location = verified.status === 200 ? PROVIDERS[provider].authorizeUrl(rc, state.raw) : null;
    if (verified.status === 403) {
      logFrame(frame, null, 'other_browser');
      return otherBrowserPage();
    }
    if (location === null) {
      logFrame(frame, null, 'expired');
      return expiredPage();
    }
    logFrame(frame, null, 'verified');
    return redirect(location);
  };
}
