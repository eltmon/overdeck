/**
 * GET /auth/github/callback (PRD PAN-4293 §7.5 step 2, D-8, D-21).
 *
 * Validates the browser-bound state, consumes the continuation row (single use), exchanges the code,
 * reads the identity and dispatches to the purpose's handler. The GitHub access token never leaves this request;
 * a handler reaches GitHub again only through `GitHubSession`.
 */
import * as accountSession from './account-page/session.ts';
import * as adminSession from './admin/session.ts';
import * as connectInstall from './connect-install.ts';
import { sha256Hex } from './crypto.ts';
import * as deviceFlow from './device-flow.ts';
import type { Handler, RequestContext } from './env.ts';
import {
  exchangeCode,
  fetchPrimaryVerifiedEmail,
  fetchUser,
  isNoAnswer,
  type EmailResult,
  type GitHubFailure,
  type GitHubIdentity,
} from './github.ts';
import { clearCookie, parseCookies } from './http.ts';
import * as mcpGateway from './mcp-gateway.ts';
import { errorPage, githubFailedPage } from './pages.ts';
import * as pkce from './pkce.ts';
import { createGitHubLeg, STATE_COOKIE, type AuthRequestRow, type Payload, type Purpose } from './sign-in.ts';

/** What a purpose handler may ask GitHub after the identity is known; the access token stays inside (PAN-6242). */
export interface GitHubSession {
  primaryEmail(): Promise<EmailResult>;
  /** The page for a failed call, with the leg that continues this sign-in (PAN-7903). */
  failedPage(failure: GitHubFailure): Promise<Response>;
}

export interface PurposeHandler {
  onIdentity(rc: RequestContext, payload: Payload, identity: GitHubIdentity, github: GitHubSession): Promise<Response>;
  onDenied(rc: RequestContext, payload: Payload): Promise<Response>;
}

export type PurposeHandlers = Record<Purpose, PurposeHandler>;

export const defaultHandlers: PurposeHandlers = {
  pkce: { onIdentity: pkce.onGitHubIdentity, onDenied: pkce.onGitHubDenied },
  device: { onIdentity: deviceFlow.onGitHubIdentity, onDenied: deviceFlow.onGitHubDenied },
  admin: { onIdentity: adminSession.onGitHubIdentity, onDenied: adminSession.onGitHubDenied },
  account: { onIdentity: accountSession.onGitHubIdentity, onDenied: accountSession.onGitHubDenied },
  'mcp-gateway': { onIdentity: mcpGateway.onGitHubIdentity, onDenied: mcpGateway.onGitHubDenied },
  'connect-install': { onIdentity: connectInstall.onGitHubIdentity, onDenied: connectInstall.onGitHubDenied },
};

export const EXPIRED_LINK_MESSAGE = 'This sign-in link expired or was already used. Start again.';
/** Reserved payload key: this sign-in already had its page that continues by itself (PAN-7903). */
const AUTO_RETRY_KEY = 'githubAutoRetry';

function withClearedState(res: Response): Response {
  res.headers.append('Set-Cookie', clearCookie(STATE_COOKIE));
  return res;
}

function parsePayload(raw: string): Payload {
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null ? (parsed as Payload) : {};
  } catch {
    return {};
  }
}

/** One line per failed attempt, with these eight fields only (docs/ACCOUNT-SERVICE.md "Sign-in log"). */
function logFailedAttempt(purpose: Purpose, failed: GitHubFailure, attempt: number): void {
  const { step, reason, status, retryAfterS, githubError } = failed;
  console.log(JSON.stringify({ frame: 'github-callback', purpose, step, reason, status, retryAfterS, githubError, attempt }));
}

/** A callback with neither `code` nor `error`: nothing to ask GitHub. */
const NO_CODE: GitHubFailure = { ok: false, step: 'exchange', reason: 'refused', status: null, githubError: null, retryAfterS: null };

export async function handleCallback(req: Request, rc: RequestContext, handlers: PurposeHandlers): Promise<Response> {
  const url = new URL(req.url);
  const state = url.searchParams.get('state');
  const cookieState = parseCookies(req)[STATE_COOKIE];
  if (!state || !cookieState || cookieState !== state) {
    return withClearedState(errorPage(400, EXPIRED_LINK_MESSAGE, 'Sign-in link expired'));
  }

  const row = await rc.env.DB.prepare('DELETE FROM auth_requests WHERE state_hash = ? RETURNING *')
    .bind(await sha256Hex(state))
    .first<AuthRequestRow>();
  if (!row || row.expires_at <= rc.deps.now()) {
    return withClearedState(errorPage(400, EXPIRED_LINK_MESSAGE, 'Sign-in link expired'));
  }
  const handler = handlers[row.purpose];
  // The mark is this dispatcher's own; no handler sees it.
  const { [AUTO_RETRY_KEY]: autoRetried, ...payload } = parsePayload(row.payload);

  if (url.searchParams.get('error') !== null) {
    return withClearedState(await handler.onDenied(rc, payload));
  }

  // Not through withClearedState: a second Set-Cookie would delete the new state the button needs.
  let hasNewState = false;
  const failed = async (failure: GitHubFailure) => {
    const limited = failure.reason === 'limited';
    const autoContinue = limited && autoRetried !== true;
    // Once set, the mark stays for every later leg, so the pages can never loop.
    const next = autoRetried === true || autoContinue ? { ...payload, [AUTO_RETRY_KEY]: true } : payload;
    const retry = await createGitHubLeg(rc, row.purpose, next);
    hasNewState = true;
    const kind = limited ? 'limited' : isNoAnswer(failure) ? 'no_answer' : 'refused';
    // The e-mail is read after the account was admitted, so something did change by then.
    return githubFailedPage(kind, retry.url, retry.cookie, autoContinue, failure.step === 'email');
  };
  const onFailed = (failure: GitHubFailure, attempt: number) => logFailedAttempt(row.purpose, failure, attempt);
  const code = url.searchParams.get('code');
  if (!code) {
    onFailed(NO_CODE, 0);
    return failed(NO_CODE);
  }
  const exchange = await exchangeCode(rc, code, onFailed);
  if (!exchange.ok) return failed(exchange);
  const user = await fetchUser(rc, exchange.token, onFailed);
  if (!user.ok) return failed(user);

  const github: GitHubSession = {
    primaryEmail: () => fetchPrimaryVerifiedEmail(rc, exchange.token, onFailed),
    failedPage: failed,
  };
  const res = await handler.onIdentity(rc, payload, user.identity, github);
  // A handler that returned the failure page must keep its new state cookie.
  return hasNewState ? res : withClearedState(res);
}

/** GET /auth/github/callback */
export const handle: Handler = (req, rc) => handleCallback(req, rc, defaultHandlers);
