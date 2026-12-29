/**
 * Starting a GitHub leg and the allowlist gate every sign-in passes (PRD PAN-4293 §7.5 steps 1 and 3; D-11, D-21).
 *
 * Lives apart from github-callback.ts so the flow modules (pkce, device-flow, admin/session) can import it
 * while the callback dispatcher imports them, without a cycle.
 */
import { randomHex, sha256Hex } from './crypto.ts';
import type { RequestContext } from './env.ts';
import { authorizeUrl, GITHUB_GATEWAY_SCOPE, GITHUB_SCOPE, type GitHubIdentity } from './github.ts';
import { isAllowed, isBlocked, recordPendingAttempt, type SignInFlow } from './grants.ts';
import { redirect, setCookie } from './http.ts';
import { admitOpenSignup } from './signup.ts';

export type Purpose = 'pkce' | 'device' | 'admin' | 'account' | 'mcp-gateway' | 'connect-install';
export const STATE_COOKIE = '__Host-od_state';
export const AUTH_REQUEST_TTL_MS = 600_000;

export type Payload = Record<string, unknown>;

export interface AuthRequestRow {
  state_hash: string;
  purpose: Purpose;
  payload: string;
  created_at: number;
  expires_at: number;
}

export function scopeFor(purpose: Purpose): string {
  return purpose === 'mcp-gateway' ? GITHUB_GATEWAY_SCOPE : GITHUB_SCOPE;
}

/** D-21: writes the browser-bound continuation; returns the GitHub URL and the cookie that must go with it. */
export async function createGitHubLeg(rc: RequestContext, purpose: Purpose, payload: Payload): Promise<{ url: string; cookie: string }> {
  const state = randomHex(32);
  const now = rc.deps.now();
  await rc.env.DB.prepare('INSERT INTO auth_requests (state_hash, purpose, payload, created_at, expires_at) VALUES (?, ?, ?, ?, ?)')
    .bind(await sha256Hex(state), purpose, JSON.stringify(payload), now, now + AUTH_REQUEST_TTL_MS)
    .run();
  return {
    url: authorizeUrl(rc.config, state, scopeFor(purpose)),
    cookie: setCookie(STATE_COOKIE, state, { maxAgeS: AUTH_REQUEST_TTL_MS / 1000 }),
  };
}

/** Starts a GitHub leg and redirects to it. */
export async function startGitHubLeg(rc: RequestContext, purpose: Purpose, payload: Payload): Promise<Response> {
  const { url, cookie } = await createGitHubLeg(rc, purpose, payload);
  return redirect(url, 302, { 'Set-Cookie': cookie });
}

export type SignInRefusal = 'invite_only' | 'account_deleting' | 'account_blocked' | 'signup_limited';
export type SignInResolution =
  | { allowed: true; userId: string }
  | { allowed: false; reason: SignInRefusal };

/**
 * D-11: the only path to minting. A blocked id is refused with no pending row (PAN-5455 D-8).
 * Invite mode: not allowlisted → pending attempt, no users row. Open mode (PAN-5455 D-4): not allowlisted →
 * a free open-signup grant, within the sign-up limits for a new account, else `signup_limited`.
 * Allowed → upsert the user (login refreshed) unless the account is mid-deletion.
 * `flow` null (the account page, PAN-4959 D-7) refuses a non-allowlisted id without recording an attempt.
 */
export async function resolveSignIn(rc: RequestContext, identity: GitHubIdentity, flow: SignInFlow | null): Promise<SignInResolution> {
  // A deleting account has already lost its grant; refuse it as such instead of recording a pending attempt.
  const existing = await rc.env.DB.prepare('SELECT deleted_at FROM users WHERE github_id = ?').bind(identity.githubId).first<{ deleted_at: number | null }>();
  if (existing?.deleted_at != null) return { allowed: false, reason: 'account_deleting' };
  if (!(await isAllowed(rc, identity.githubId))) {
    const open = rc.config.signupMode === 'open';
    // PAN-5455 D-4/D-8/D-10: a block refuses in both modes and records nothing; invite mode keeps the old wire value.
    if (await isBlocked(rc, identity.githubId)) return { allowed: false, reason: open ? 'account_blocked' : 'invite_only' };
    if (!open) {
      if (flow !== null) await recordPendingAttempt(rc, identity.githubId, identity.login, flow);
      return { allowed: false, reason: 'invite_only' };
    }
    const admitted = await admitOpenSignup(rc, identity, existing === null);
    if (!admitted.ok) return { allowed: false, reason: admitted.reason };
  }
  const row = await rc.env.DB.prepare(
    `INSERT INTO users (user_id, github_id, github_login, created_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (github_id) DO UPDATE SET github_login = excluded.github_login
     RETURNING user_id, deleted_at`,
  )
    .bind(crypto.randomUUID(), identity.githubId, identity.login, rc.deps.now())
    .first<{ user_id: string; deleted_at: number | null }>();
  if (!row) throw new Error('resolveSignIn: users upsert returned no row');
  if (row.deleted_at !== null) return { allowed: false, reason: 'account_deleting' };
  return { allowed: true, userId: row.user_id };
}
