/**
 * Account-page sign-in and web session (PRD PAN-4959 WI-4; FR-1, FR-2, FR-3; D-7, D-9; NFR-1, NFR-3).
 *
 * Mirrors admin/session.ts for an ordinary user. The GitHub leg runs with purpose 'account'. A session is
 * created for the owner, an active grant, or an existing user whose grant expired (D-9, as GET /v1/me
 * allows); anyone else gets the invite-only page and no pending-attempt row (D-7). In open sign-up mode
 * (PAN-5455) resolveSignIn admits a new GitHub account as a free account, so it gets a session too; a blocked
 * or rate-limited one gets its own page. Every POST that needs a session must carry its csrf token and an
 * Origin equal to PUBLIC_BASE_URL's origin.
 */
import { CANCELLED_MESSAGE, REQUEST_REJECTED_MESSAGE } from '../admin/session.ts';
import { randomHex, sha256Hex } from '../crypto.ts';
import { isValidEnvironmentId } from '../devices.ts';
import type { Handler, RequestContext } from '../env.ts';
import type { GitHubIdentity } from '../github.ts';
import { getGrant, isOwner } from '../grants.ts';
import { clearCookie, html, parseCookies, readForm, redirect, setCookie } from '../http.ts';
import { errorPage, escapeHtml, inviteOnlyPage, layout, notAdmittedPage } from '../pages.ts';
import { resolveSignIn, startGitHubLeg, type Payload } from '../sign-in.ts';

export const ACCOUNT_COOKIE = '__Host-od_account';
export const ACCOUNT_SESSION_TTL_MS = 43_200_000; // 12 hours
export const ACCOUNT_TITLE = 'Your Overdeck account';
export const DELETING_MESSAGE = 'This account is being deleted.';
export const ACCESS_REMOVED_MESSAGE = 'Access to this account was removed.';
export const SIGN_IN_TEXT = 'Sign in to see your plan, relay use and machines.';
export const SIGN_IN_OPEN_TEXT =
  'Sign in to see your plan, relay use and machines. Signing in with a GitHub account that has no overdeck.ai account creates a free one.';

export interface UserSession {
  sessionHash: string;
  userId: string;
  githubId: number;
  githubLogin: string;
  csrfToken: string;
}

interface SessionRow {
  session_hash: string;
  user_id: string;
  csrf_token: string;
  github_id: number;
  github_login: string;
}

/**
 * PAN-7909: the environment id that the dashboard adds to its account-page link as `machine`, so the page can mark
 * this browser's machine. A hint only: it marks a row the account already has and decides nothing. It is never
 * stored, except in the sign-in's `auth_requests` payload for the length of the GitHub leg.
 */
export function machineHint(value: unknown): string | null {
  return typeof value === 'string' && isValidEnvironmentId(value) ? value : null;
}

/** The account page's address, keeping the hint. */
export function accountPath(hint: string | null): string {
  return hint === null ? '/account' : `/account?machine=${hint}`;
}

/** The sign-in page shown to anyone without a valid web session; clears a stale cookie. */
export function signInPage(message: string | null = null, status = 200, signupOpen = false, hint: string | null = null): Response {
  const notice = message ? `<p class="warn">${escapeHtml(message)}</p>` : '';
  const hidden = hint === null ? '' : `<input type="hidden" name="machine" value="${escapeHtml(hint)}">`;
  return html(
    layout(
      ACCOUNT_TITLE,
      `<h1>${escapeHtml(ACCOUNT_TITLE)}</h1>
<p class="muted">${escapeHtml(signupOpen ? SIGN_IN_OPEN_TEXT : SIGN_IN_TEXT)}</p>
${notice}
<form method="post" action="/account/login">${hidden}<button type="submit">Sign in with GitHub</button></form>`,
    ),
    status,
    { 'Set-Cookie': clearCookie(ACCOUNT_COOKIE) },
  );
}

/** POST /account/login — no session yet, so only the Origin half of NFR-1 applies. */
export const login: Handler = async (req, rc) => {
  if (req.headers.get('Origin') !== new URL(rc.config.publicBaseUrl).origin) {
    return errorPage(403, REQUEST_REJECTED_MESSAGE, 'Request rejected');
  }
  const hint = machineHint((await readForm(req))?.get('machine'));
  return startGitHubLeg(rc, 'account', hint === null ? {} : { machine: hint });
};

async function startSession(rc: RequestContext, userId: string, hint: string | null): Promise<Response> {
  const sessionId = randomHex(32);
  const now = rc.deps.now();
  await rc.env.DB.prepare('INSERT INTO user_sessions (session_hash, user_id, csrf_token, created_at, expires_at) VALUES (?, ?, ?, ?, ?)')
    .bind(await sha256Hex(sessionId), userId, randomHex(16), now, now + ACCOUNT_SESSION_TTL_MS)
    .run();
  return redirect(accountPath(hint), 302, { 'Set-Cookie': setCookie(ACCOUNT_COOKIE, sessionId, { maxAgeS: ACCOUNT_SESSION_TTL_MS / 1000 }) });
}

/**
 * GitHub leg continuation for purpose 'account' (FR-2, D-9), in order: an account being deleted → 403;
 * allowlisted → session (resolveSignIn upserts the user); an existing user whose grant expired → session;
 * anyone else → the invite-only page, recording nothing.
 */
export async function onGitHubIdentity(rc: RequestContext, payload: Payload, identity: GitHubIdentity): Promise<Response> {
  const hint = machineHint(payload.machine);
  const resolution = await resolveSignIn(rc, identity, null);
  if (resolution.allowed) return startSession(rc, resolution.userId, hint);
  if (resolution.reason === 'account_deleting') return errorPage(403, DELETING_MESSAGE, 'Account being deleted');
  if (resolution.reason === 'account_blocked' || resolution.reason === 'signup_limited') return notAdmittedPage(resolution.reason);
  const user = await rc.env.DB.prepare('SELECT user_id FROM users WHERE github_id = ?').bind(identity.githubId).first<{ user_id: string }>();
  const grant = user ? await getGrant(rc, identity.githubId) : null;
  if (user && grant && grant.expires_at !== null && grant.expires_at <= rc.deps.now()) return startSession(rc, user.user_id, hint);
  return inviteOnlyPage();
}

export async function onGitHubDenied(_rc: RequestContext, payload: Payload): Promise<Response> {
  return signInPage(CANCELLED_MESSAGE, 200, false, machineHint(payload.machine));
}

export type UserSessionResult =
  | { ok: true; session: UserSession; form: URLSearchParams | null }
  | { ok: false; response: Response };

/**
 * Requires an unexpired session of a user who is not being deleted and still has access: the owner, any
 * grant row, expired or not (D-9), or a non-revoked subscription row (PAN-4294 FR-7). A session whose grant was revoked is deleted. For non-GET requests the
 * form must carry `csrf` equal to the session's token and the Origin header must match PUBLIC_BASE_URL
 * (NFR-1); the parsed form is returned so handlers do not read the body twice.
 */
/** A subscriber keeps the account page, so a lapsed one can still manage billing (PAN-4294 FR-7). */
async function hasLiveSubscription(rc: RequestContext, userId: string): Promise<boolean> {
  const found = await rc.env.DB.prepare('SELECT EXISTS (SELECT 1 FROM subscriptions WHERE user_id = ? AND revoked_at IS NULL) AS found')
    .bind(userId)
    .first<number>('found');
  return found === 1;
}

export async function requireUserSession(req: Request, rc: RequestContext): Promise<UserSessionResult> {
  const cookie = parseCookies(req)[ACCOUNT_COOKIE];
  const signupOpen = rc.config.signupMode === 'open';
  const hint = machineHint(new URL(req.url).searchParams.get('machine'));
  if (!cookie || !/^[0-9a-f]{64}$/.test(cookie)) return { ok: false, response: signInPage(null, 200, signupOpen, hint) };
  const row = await rc.env.DB.prepare(
    `SELECT s.session_hash, s.user_id, s.csrf_token, u.github_id, u.github_login
     FROM user_sessions s JOIN users u ON u.user_id = s.user_id
     WHERE s.session_hash = ? AND s.expires_at > ? AND u.deleted_at IS NULL`,
  )
    .bind(await sha256Hex(cookie), rc.deps.now())
    .first<SessionRow>();
  if (!row) return { ok: false, response: signInPage(null, 200, signupOpen, hint) };
  if (!isOwner(rc, row.github_id) && (await getGrant(rc, row.github_id)) === null && !(await hasLiveSubscription(rc, row.user_id))) {
    await rc.env.DB.prepare('DELETE FROM user_sessions WHERE session_hash = ?').bind(row.session_hash).run();
    return { ok: false, response: signInPage(ACCESS_REMOVED_MESSAGE, 200, false, hint) };
  }
  const session: UserSession = {
    sessionHash: row.session_hash,
    userId: row.user_id,
    githubId: row.github_id,
    githubLogin: row.github_login,
    csrfToken: row.csrf_token,
  };

  if (req.method === 'GET' || req.method === 'HEAD') return { ok: true, session, form: null };
  const form = await readForm(req);
  const origin = req.headers.get('Origin');
  if (!form || form.get('csrf') !== session.csrfToken || origin !== new URL(rc.config.publicBaseUrl).origin) {
    return { ok: false, response: errorPage(403, REQUEST_REJECTED_MESSAGE, 'Request rejected') };
  }
  return { ok: true, session, form };
}

/** The signed-in identity and the Sign out form (FR-3); the top of the account page. */
export function identitySection(session: UserSession): string {
  return `<h1>${escapeHtml(ACCOUNT_TITLE)}</h1>
<p>Signed in as ${escapeHtml(session.githubLogin)} (GitHub id ${escapeHtml(session.githubId)})</p>
<form method="post" action="/account/logout"><input type="hidden" name="csrf" value="${escapeHtml(session.csrfToken)}"><button type="submit">Sign out</button></form>`;
}

/** POST /account/logout */
export const logout: Handler = async (req, rc) => {
  const user = await requireUserSession(req, rc);
  if (!user.ok) return user.response;
  await rc.env.DB.prepare('DELETE FROM user_sessions WHERE session_hash = ?').bind(user.session.sessionHash).run();
  return redirect('/account', 302, { 'Set-Cookie': clearCookie(ACCOUNT_COOKIE) });
};
