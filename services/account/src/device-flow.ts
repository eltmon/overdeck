/**
 * RFC 8628 device authorization grant for the CLI, SSH and headless machines (PRD PAN-4293 §7.7; D-11, D-12, D-13).
 *
 * POST /oauth/device/code mints a device code and an 8-letter user code (both stored as hashes); the user types
 * the code at /activate, confirms, and completes the GitHub leg; the CLI polls POST /oauth/token with
 * grant_type=urn:ietf:params:oauth:grant-type:device_code and gets authorization_pending, slow_down,
 * access_denied, expired_token or the token. The device-code request may also carry client_name/target_name
 * (the bot and the machine, PAN-5071 FR-19); they are stored as display-only claims and shown on the confirm step.
 * A bot that names no machine sends pick_machine=1 (PAN-5800): the person then picks the machine after GitHub.
 */
import { randomHex, sha256Hex, userCode } from './crypto.ts';
import { CLIENT_UPDATE_REQUIRED_DESCRIPTION, currentTokenOf, defaultLabel, isValidEnvironmentId, isValidPlatform, mintDevice } from './devices.ts';
import { readDirectoryView, type DirectoryView } from './directory-view.ts';
import type { Handler, RequestContext } from './env.ts';
import type { GitHubIdentity } from './github.ts';
import { isAllowed } from './grants.ts';
import { html, json, readForm } from './http.ts';
import { MACHINE_NOT_IN_ACCOUNT_MESSAGE, MACHINES_UNAVAILABLE_MESSAGE, machinePickerPage } from './machine-picker.ts';
import { errorPage, escapeHtml, layout, messagePage, notAdmittedPage, rateLimitedPage } from './pages.ts';
import { hit, peek } from './rate-limit.ts';
import { resolveSignIn, startGitHubLeg, type Payload } from './sign-in.ts';

export const DEVICE_GRANT_TTL_MS = 900_000;
export const DEVICE_POLL_INTERVAL_S = 5;
export const INVALID_CODE_MESSAGE = 'That code is not valid or has expired.';
export const TOO_MANY_WRONG_CODES_MESSAGE = 'Too many wrong codes. Wait 15 minutes and try again.';
export const CODE_EXPIRED_MESSAGE = 'This code expired. Run the sign-in command again.';
export const DEVICE_CONNECTED_MESSAGE = 'Device connected. You can close this tab and return to your terminal.';
export const ACCOUNT_DELETING_MESSAGE = 'This account is being deleted. Try again after deletion finishes.';
export const REQUEST_REJECTED_MESSAGE = 'Request rejected.';
export const NAMES_ARE_CLAIMS_MESSAGE = 'These names come from the device that asked for this code. Overdeck does not verify them.';

/**
 * The /activate POSTs must come from the activate page itself: a cross-site form post could otherwise walk a
 * victim's browser through the GitHub leg and approve an attacker's device code with the victim's account.
 */
export function sameOrigin(req: Request, rc: RequestContext): boolean {
  return req.headers.get('Origin') === new URL(rc.config.publicBaseUrl).origin;
}

type GrantStatus = 'pending' | 'approved' | 'denied';

interface DeviceGrantRow {
  device_code_hash: string;
  user_code_hash: string;
  platform: string;
  environment_id: string;
  client_name: string | null;
  target_name: string | null;
  request_place: string | null;
  pick_machine: number;
  target_environment_id: string | null;
  target_label: string | null;
  pick_token_hash: string | null;
  step_token_hash: string | null;
  removal_confirmed_at: number | null;
  status: GrantStatus;
  user_id: string | null;
  interval_s: number;
  last_polled_at: number | null;
  created_at: number;
  expires_at: number;
}

export function formatUserCode(code: string): string {
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

/** Uppercase; drop dashes and spaces. */
export function normalizeUserCode(input: string): string {
  return input.toUpperCase().replace(/[\s-]/g, '');
}

/** POST /oauth/device/code */
export const issueCode: Handler = async (req, rc) => {
  const form = await readForm(req);
  const platform = form?.get('platform') ?? '';
  const environmentId = form?.get('environment_id') ?? '';
  // A web device signs in only through the share Worker's PKCE redirect (PAN-4481 FR-2), never the device flow.
  if (!form || !isValidPlatform(platform) || platform === 'web' || !isValidEnvironmentId(environmentId)) return json({ error: 'invalid_request' }, 400);

  const deviceCode = `oddc_${randomHex(32)}`;
  const deviceCodeHash = await sha256Hex(deviceCode);
  const now = rc.deps.now();
  const clientName = deviceName(form.get('client_name'));
  const targetName = deviceName(form.get('target_name'));
  const place = requestPlace(req);
  const pickMachine = form.get('pick_machine') === '1' ? 1 : 0;
  let code = '';
  for (let attempt = 0; attempt < 3; attempt++) {
    code = userCode();
    try {
      await rc.env.DB.prepare(
        `INSERT INTO device_grants (device_code_hash, user_code_hash, platform, environment_id, client_name, target_name, request_place, pick_machine, status, interval_s, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
      )
        .bind(deviceCodeHash, await sha256Hex(code), platform, environmentId, clientName, targetName, place, pickMachine, DEVICE_POLL_INTERVAL_S, now, now + DEVICE_GRANT_TTL_MS)
        .run();
      break;
    } catch (error) {
      if (attempt === 2 || !/UNIQUE/i.test(error instanceof Error ? error.message : String(error))) throw error;
    }
  }
  const base = rc.config.publicBaseUrl;
  return json({
    device_code: deviceCode,
    user_code: formatUserCode(code),
    verification_uri: `${base}/activate`,
    verification_uri_complete: `${base}/activate?user_code=${code}`,
    expires_in: DEVICE_GRANT_TTL_MS / 1000,
    interval: DEVICE_POLL_INTERVAL_S,
  });
};

export const DEVICE_NAME_MAX = 64;
const NAME_STRIP = /[\p{Cc}‎‏‪-‮⁦-⁩]/gu;

/** A bot or machine name from a device-code request (PAN-5071 FR-25): a display-only claim, cleaned, at most 64 code points, else null. */
export function deviceName(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const cleaned = Array.from(value.replace(NAME_STRIP, '').trim()).slice(0, DEVICE_NAME_MAX).join('').trim();
  return cleaned === '' ? null : cleaned;
}

const PLACEHOLDER_COUNTRIES: ReadonlySet<string> = new Set(['T1', 'XX']);

/** The parts of Cloudflare's `request.cf` that place a request. */
interface RequestCfPlace {
  city?: unknown;
  region?: unknown;
  country?: unknown;
}

/**
 * Where a device-code request came from (PAN-5701, F-11): Cloudflare's city, region and country for the
 * requesting IP, joined as "City, Region, CC", each part cleaned like a device name. Null when Cloudflare gives
 * none. The IP itself is never stored. It is where the requesting device or bot runs (a server, for a hosted bot),
 * and the Authorize step shows it with the request's age so a person can tell a sign-in they did not start.
 */
export function requestPlace(req: Request): string | null {
  const cf = (req as Request & { cf?: RequestCfPlace }).cf;
  if (!cf) return null;
  const parts: string[] = [];
  // T1 (Tor) and XX (no data) are Cloudflare's placeholder country codes, not places.
  const country = typeof cf.country === 'string' && PLACEHOLDER_COUNTRIES.has(cf.country.toUpperCase()) ? null : cf.country;
  for (const value of [cf.city, cf.region, country]) {
    const part = typeof value === 'string' ? deviceName(value) : null;
    if (part !== null && !parts.includes(part)) parts.push(part);
  }
  return parts.length === 0 ? null : parts.join(', ');
}

/** "less than a minute ago", "1 minute ago", "N minutes ago". */
export function requestAge(createdAt: number, now: number): string {
  const minutes = Math.floor(Math.max(0, now - createdAt) / 60_000);
  if (minutes === 0) return 'less than a minute ago';
  return minutes === 1 ? '1 minute ago' : `${minutes} minutes ago`;
}

export const TOKEN_POWER_MESSAGE =
  'Authorizing gives that device a token that acts as your Overdeck account on overdeck.ai. It can do things such as list your machines and devices, ask your machines for access (each machine still has to approve), add a machine to your account and open shared sessions. Removing another device or deleting your account needs this website.';
export const ONLY_YOUR_SIGN_IN_MESSAGE =
  'The place is where the device or bot that asked is running, which can differ from where you are. Authorize only if you just asked a device or bot to connect to your account. If you did not, close this tab.';

/** How long after a device's removal a sign-in that names its environment shows the removal notice (PAN-5888). */
export const RECENT_REMOVAL_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

export const REMOVED_DURING_SIGN_IN_MESSAGE = 'This device was removed from your account while it was signing in. Sign in again.';

/** The notice for a sign-in that names the environment of a recently removed device (PAN-5888); `removedAt` is epoch ms. */
export function recentRemovalMessage(removedAt: number): string {
  const day = new Date(removedAt).toISOString().slice(0, 10);
  return `This sign-in is for a device that was removed from your account on ${day} (UTC). Connect it again only if you are signing that device in yourself. If you did not start this, close this tab and check your devices on your account page.`;
}

/**
 * PAN-5888: the newest revoked_at of a device this user removed (by hand or by the operator) in `environmentId`
 * within RECENT_REMOVAL_WINDOW_MS, or null. Null too while an active device holds the environment: a sign-in
 * without proof then gets a device that does not hold it (mintDevice), so it cannot act as that machine.
 */
async function recentRemoval(rc: RequestContext, userId: string, environmentId: string, now: number): Promise<number | null> {
  const db = rc.env.DB;
  const held = await db
    .prepare('SELECT 1 AS held FROM devices WHERE user_id = ? AND environment_id = ? AND environment_bound = 1 AND revoked_at IS NULL')
    .bind(userId, environmentId)
    .first<{ held: number }>();
  if (held !== null) return null;
  const row = await db
    .prepare("SELECT MAX(revoked_at) AS at FROM devices WHERE user_id = ? AND environment_id = ? AND revoked_at > ? AND revoked_by IN ('user', 'operator')")
    .bind(userId, environmentId, now - RECENT_REMOVAL_WINDOW_MS)
    .first<{ at: number | null }>();
  return row?.at ?? null;
}

/**
 * PAN-5888: the step after GitHub for a grant whose environment lost its device recently, before a pick grant's
 * picker. The one-time step token (stored hashed in step_token_hash) ties the Continue post to this grant and to the
 * GitHub identity that finished the leg.
 */
function recentRemovalStep(grant: DeviceGrantRow, stepToken: string, removedAt: number, now: number): string {
  return layout(
    'Connect a device',
    `<h1>Connect a device</h1>
<p class="warn">${escapeHtml(recentRemovalMessage(removedAt))}</p>
<p>${requestOrigin(grant, now)}</p>
<form method="post" action="/activate/continue">
  <input type="hidden" name="step_token" value="${stepToken}">
  <button type="submit">Connect this device again</button>
</form>`,
  );
}

function activateForm(prefill: string, error: string | null): string {
  const notice = error ? `<p class="warn">${escapeHtml(error)}</p>` : '';
  return layout(
    'Connect a device',
    `<h1>Connect a device</h1>
<p>Enter the code shown in your terminal.</p>
${notice}
<form method="post" action="/activate">
  <label>Code <input name="user_code" value="${escapeHtml(prefill)}" autocomplete="off" autocapitalize="characters" spellcheck="false" required></label>
  <button type="submit">Continue</button>
</form>`,
  );
}

/** "Requested from <place> <age>." for the confirm step and the machine picker (PAN-5701); every value escaped. */
function requestOrigin(grant: DeviceGrantRow, now: number): string {
  const place = grant.request_place === null ? 'an unknown location' : `<strong>${escapeHtml(grant.request_place)}</strong>`;
  return `Requested from ${place} ${escapeHtml(requestAge(grant.created_at, now))}.`;
}

export const PICK_ONLY_YOUR_SIGN_IN_MESSAGE =
  'The place is where the bot that asked is running, which can differ from where you are. Connect only if you just asked a bot to connect to your account. If you did not start this sign-in, close this tab.';

/** The consent text of the machine picker (PAN-5800 D-4): who asks, claims, where from, what the token can do, the warning. target_name is never shown (D-5). */
function pickSummary(grant: DeviceGrantRow, now: number): string {
  const device = escapeHtml(defaultLabel(grant.platform));
  const lead =
    grant.client_name === null
      ? `A <strong>${device}</strong> wants to connect to a machine on your Overdeck account.`
      : `<strong>${escapeHtml(grant.client_name)}</strong> (${device}) wants to connect to a machine on your Overdeck account.`;
  const claims = grant.client_name === null ? '' : `\n<p class="muted">${escapeHtml(NAMES_ARE_CLAIMS_MESSAGE)}</p>`;
  return `<p>${lead}</p>${claims}
<p>${requestOrigin(grant, now)}</p>
<p>${escapeHtml(TOKEN_POWER_MESSAGE)}</p>
<p class="warn">${escapeHtml(PICK_ONLY_YOUR_SIGN_IN_MESSAGE)}</p>`;
}

/** The machine picker for a pick grant, listing `view`'s machines; a null view renders the unreadable-directory form (PAN-5800 FR-5, FR-6). */
function pickerResponse(rc: RequestContext, grant: DeviceGrantRow, view: DirectoryView | null, pickToken: string, error: string | null, status = 200): Response {
  return html(machinePickerPage({ summaryHtml: pickSummary(grant, rc.deps.now()), machines: view?.machines ?? null, pickToken, error }), status);
}

/** The confirm step for a pending grant (PAN-5071 FR-26/FR-27); names are claims from the requesting device, always escaped. */
function confirmStep(grant: DeviceGrantRow, normalized: string, now: number): string {
  const device = escapeHtml(defaultLabel(grant.platform));
  const client = grant.client_name === null ? null : escapeHtml(grant.client_name);
  const target = grant.target_name === null ? null : escapeHtml(grant.target_name);
  const reach = target === null ? '' : ` to reach <strong>${target}</strong>`;
  const lead =
    client !== null
      ? `<strong>${client}</strong> (${device}) wants to connect to your Overdeck account${reach}.`
      : target !== null
        ? `This <strong>${device}</strong> wants to connect to your Overdeck account${reach}.`
        : `Connect a <strong>${device}</strong> to your Overdeck account?`;
  const claims = client !== null || target !== null ? `\n<p class="muted">${escapeHtml(NAMES_ARE_CLAIMS_MESSAGE)}</p>` : '';
  return layout(
    'Connect a device',
    `<h1>Connect a device</h1>
<p>${lead}</p>${claims}
<p>${requestOrigin(grant, now)}</p>
<p>${escapeHtml(TOKEN_POWER_MESSAGE)}</p>
<p class="warn">${escapeHtml(ONLY_YOUR_SIGN_IN_MESSAGE)}</p>
<p class="muted">Code ${escapeHtml(formatUserCode(normalized))}.</p>
<form method="post" action="/activate/confirm">
  <input type="hidden" name="user_code" value="${escapeHtml(normalized)}">
  <button type="submit">Authorize</button>
</form>`,
  );
}

async function findPendingGrantByUserCode(rc: RequestContext, rawCode: string): Promise<DeviceGrantRow | null> {
  const normalized = normalizeUserCode(rawCode);
  if (normalized.length !== 8) return null;
  return rc.env.DB.prepare("SELECT * FROM device_grants WHERE user_code_hash = ? AND status = 'pending' AND expires_at > ?")
    .bind(await sha256Hex(normalized), rc.deps.now())
    .first<DeviceGrantRow>();
}

/**
 * GET /activate[?user_code=…]: a code of a pending grant renders the confirm step directly (PAN-5071 FR-18), so the
 * device-flow link is one Authorize click. A code that does not resolve counts against `activate-fail` like POST /activate
 * (FR-20). A GET never writes device_grants (FR-29): a link previewer's fetch approves nothing.
 */
export const activatePage: Handler = async (req, rc) => {
  const raw = (new URL(req.url).searchParams.get('user_code') ?? '').trim();
  if (raw === '') return html(activateForm('', null));
  const exhausted = await peek(rc, 'activate-fail');
  if (!exhausted.ok) return rateLimitedPage(exhausted.retryAfterS, TOO_MANY_WRONG_CODES_MESSAGE);
  const grant = await findPendingGrantByUserCode(rc, raw);
  if (grant) {
    if (grant.pick_machine !== 1) return html(confirmStep(grant, normalizeUserCode(raw), rc.deps.now()));
    // PAN-5800 D-3: a pick grant's consent click is on the picker, so the link goes straight to GitHub.
    // This GET writes an auth_requests row (never device_grants), so it counts against `activate`.
    const allowed = await hit(rc, 'activate');
    if (!allowed.ok) return rateLimitedPage(allowed.retryAfterS);
    return startGitHubLeg(rc, 'device', { deviceCodeHash: grant.device_code_hash });
  }
  const verdict = await hit(rc, 'activate-fail');
  if (!verdict.ok) return rateLimitedPage(verdict.retryAfterS, TOO_MANY_WRONG_CODES_MESSAGE);
  const normalized = normalizeUserCode(raw);
  return html(activateForm(normalized.length === 8 ? formatUserCode(normalized) : raw, INVALID_CODE_MESSAGE), 400);
};

/** POST /activate: look the code up; wrong codes count against `activate-fail` (D-12), and an exhausted window refuses before any lookup. */
export const activateSubmit: Handler = async (req, rc) => {
  if (!sameOrigin(req, rc)) return errorPage(403, REQUEST_REJECTED_MESSAGE, 'Request rejected');
  const exhausted = await peek(rc, 'activate-fail');
  if (!exhausted.ok) return rateLimitedPage(exhausted.retryAfterS, TOO_MANY_WRONG_CODES_MESSAGE);
  const form = await readForm(req);
  const raw = form?.get('user_code') ?? '';
  const grant = await findPendingGrantByUserCode(rc, raw);
  if (!grant) {
    const verdict = await hit(rc, 'activate-fail');
    if (!verdict.ok) return rateLimitedPage(verdict.retryAfterS, TOO_MANY_WRONG_CODES_MESSAGE);
    return html(activateForm(raw, INVALID_CODE_MESSAGE), 400);
  }
  // PAN-5800 D-3: a pick grant's consent click is on the picker; the route already counted `activate`.
  if (grant.pick_machine === 1) return startGitHubLeg(rc, 'device', { deviceCodeHash: grant.device_code_hash });
  return html(confirmStep(grant, normalizeUserCode(raw), rc.deps.now()));
};

/** POST /activate/confirm: re-validate, then start the GitHub leg bound to this device code. */
export const activateConfirm: Handler = async (req, rc) => {
  if (!sameOrigin(req, rc)) return errorPage(403, REQUEST_REJECTED_MESSAGE, 'Request rejected');
  const form = await readForm(req);
  const grant = await findPendingGrantByUserCode(rc, form?.get('user_code') ?? '');
  if (!grant) return html(activateForm('', INVALID_CODE_MESSAGE), 400);
  return startGitHubLeg(rc, 'device', { deviceCodeHash: grant.device_code_hash });
};

async function findPendingGrantByHash(rc: RequestContext, payload: Payload): Promise<DeviceGrantRow | null> {
  const hash = payload.deviceCodeHash;
  if (typeof hash !== 'string') return null;
  return rc.env.DB.prepare("SELECT * FROM device_grants WHERE device_code_hash = ? AND status = 'pending' AND expires_at > ?")
    .bind(hash, rc.deps.now())
    .first<DeviceGrantRow>();
}

function setStatus(rc: RequestContext, hash: string, status: GrantStatus, userId: string | null = null) {
  return rc.env.DB.prepare('UPDATE device_grants SET status = ?, user_id = ? WHERE device_code_hash = ?').bind(status, userId, hash).run();
}

/** GitHub leg continuation for purpose 'device' (§7.7 step 5). */
export async function onGitHubIdentity(rc: RequestContext, payload: Payload, identity: GitHubIdentity): Promise<Response> {
  const grant = await findPendingGrantByHash(rc, payload);
  if (!grant) return errorPage(400, CODE_EXPIRED_MESSAGE, 'Code expired');
  const resolution = await resolveSignIn(rc, identity, 'device');
  if (!resolution.allowed) {
    await setStatus(rc, grant.device_code_hash, 'denied');
    if (resolution.reason === 'account_deleting') return errorPage(403, ACCOUNT_DELETING_MESSAGE, 'Account deletion in progress');
    return notAdmittedPage(resolution.reason);
  }
  const now = rc.deps.now();
  const removedAt = await recentRemoval(rc, resolution.userId, grant.environment_id, now);
  if (removedAt !== null) {
    // PAN-5888: every grant, pick grants included, stays pending until the Continue post. A new GitHub leg replaces
    // the identity and the step token and voids an earlier pick token.
    const stepToken = randomHex(32);
    await rc.env.DB.prepare(
      "UPDATE device_grants SET user_id = ?, step_token_hash = ?, pick_token_hash = NULL WHERE device_code_hash = ? AND status = 'pending'",
    )
      .bind(resolution.userId, await sha256Hex(stepToken), grant.device_code_hash)
      .run();
    return html(recentRemovalStep(grant, stepToken, removedAt, now));
  }
  if (grant.pick_machine === 1) {
    // PAN-5800 D-6: each finished GitHub leg replaces the identity and the pick token; the grant stays pending.
    const pickToken = randomHex(32);
    await rc.env.DB.prepare(
      "UPDATE device_grants SET user_id = ?, pick_token_hash = ?, step_token_hash = NULL WHERE device_code_hash = ? AND status = 'pending'",
    )
      .bind(resolution.userId, await sha256Hex(pickToken), grant.device_code_hash)
      .run();
    return pickerResponse(rc, grant, await readDirectoryView(rc.env, resolution.userId), pickToken, null);
  }
  await setStatus(rc, grant.device_code_hash, 'approved', resolution.userId);
  return messagePage(200, 'Device connected', DEVICE_CONNECTED_MESSAGE);
}

/**
 * POST /activate/continue (PAN-5888): the Continue button of the recent-removal step. One conditional update uses the
 * step token once and records the confirmation. A grant without pick_machine is approved by the same update; a pick
 * grant gets a fresh pick token and its picker, where Connect approves it as before.
 */
export const activateContinue: Handler = async (req, rc) => {
  if (!sameOrigin(req, rc)) return errorPage(403, REQUEST_REJECTED_MESSAGE, 'Request rejected');
  const form = await readForm(req);
  const stepToken = form?.get('step_token') ?? '';
  if (!/^[0-9a-f]{64}$/.test(stepToken)) return errorPage(400, CODE_EXPIRED_MESSAGE, 'Code expired');
  const now = rc.deps.now();
  const pickToken = randomHex(32);
  const grant = await rc.env.DB.prepare(
    `UPDATE device_grants SET step_token_hash = NULL, removal_confirmed_at = ?,
       status = CASE WHEN pick_machine = 1 THEN status ELSE 'approved' END,
       pick_token_hash = CASE WHEN pick_machine = 1 THEN ? ELSE NULL END
     WHERE step_token_hash = ? AND status = 'pending' AND user_id IS NOT NULL AND expires_at > ? RETURNING *`,
  )
    .bind(now, await sha256Hex(pickToken), await sha256Hex(stepToken), now)
    .first<DeviceGrantRow>();
  if (!grant || grant.user_id === null) return errorPage(400, CODE_EXPIRED_MESSAGE, 'Code expired');
  if (grant.pick_machine === 1) return pickerResponse(rc, grant, await readDirectoryView(rc.env, grant.user_id), pickToken, null);
  return messagePage(200, 'Device connected', DEVICE_CONNECTED_MESSAGE);
};

export const PICK_EXPIRED_MESSAGE = 'This sign-in expired or was already finished. Ask the bot to connect again.';

export function machineChosenMessage(label: string): string {
  return `Done. ${label} now has to approve the bot: open Overdeck there and approve the request in Needs you if it shows the same code as your bot.`;
}

/**
 * POST /activate/machine (PAN-5800 FR-7): the picker's Connect and Check again buttons. The pick token ties the post
 * to the grant and to the GitHub identity that finished the leg; the label comes from the directory, never the form (D-8).
 */
export const activateMachine: Handler = async (req, rc) => {
  if (!sameOrigin(req, rc)) return errorPage(403, REQUEST_REJECTED_MESSAGE, 'Request rejected');
  const form = await readForm(req);
  const pickToken = form?.get('pick_token') ?? '';
  if (!/^[0-9a-f]{64}$/.test(pickToken)) return errorPage(400, PICK_EXPIRED_MESSAGE, 'Sign-in expired');
  const tokenHash = await sha256Hex(pickToken);
  const now = rc.deps.now();
  const grant = await rc.env.DB.prepare(
    "SELECT * FROM device_grants WHERE pick_token_hash = ? AND pick_machine = 1 AND status = 'pending' AND user_id IS NOT NULL AND expires_at > ?",
  )
    .bind(tokenHash, now)
    .first<DeviceGrantRow>();
  if (!grant || grant.user_id === null) return errorPage(400, PICK_EXPIRED_MESSAGE, 'Sign-in expired');
  const view = await readDirectoryView(rc.env, grant.user_id);
  const environmentId = (form?.get('environment_id') ?? '').trim();
  if (environmentId === '') return pickerResponse(rc, grant, view, pickToken, null);
  if (view === null) return pickerResponse(rc, grant, null, pickToken, MACHINES_UNAVAILABLE_MESSAGE, 503);
  const machine = view.machines.find((m) => m.environmentId === environmentId);
  if (!machine) return pickerResponse(rc, grant, view, pickToken, MACHINE_NOT_IN_ACCOUNT_MESSAGE, 400);
  const label = deviceName(machine.label) ?? machine.environmentId;
  // D-7: one conditional update approves once; a second submit of the same form finds no pending row with this token.
  const approved = await rc.env.DB.prepare(
    `UPDATE device_grants SET status = 'approved', target_environment_id = ?, target_label = ?, pick_token_hash = NULL
     WHERE device_code_hash = ? AND pick_token_hash = ? AND status = 'pending' AND expires_at > ? RETURNING device_code_hash`,
  )
    .bind(machine.environmentId, label, grant.device_code_hash, tokenHash, now)
    .first<{ device_code_hash: string }>();
  if (!approved) return errorPage(400, PICK_EXPIRED_MESSAGE, 'Sign-in expired');
  return messagePage(200, 'Machine chosen', machineChosenMessage(label));
};

/** The user cancelled on github.com: the CLI's next poll gets access_denied. */
export async function onGitHubDenied(rc: RequestContext, payload: Payload): Promise<Response> {
  const grant = await findPendingGrantByHash(rc, payload);
  if (grant) await setStatus(rc, grant.device_code_hash, 'denied');
  return errorPage(400, 'Sign-in was cancelled on GitHub. Run the sign-in command again.', 'Sign-in cancelled');
}

/** POST /oauth/token with grant_type=urn:ietf:params:oauth:grant-type:device_code (§7.7 step 6, RFC 8628 §3.5). */
export async function exchangeDeviceCode(rc: RequestContext, form: URLSearchParams): Promise<Response> {
  const deviceCode = form.get('device_code') ?? '';
  if (deviceCode === '') return json({ error: 'invalid_request' }, 400);
  const db = rc.env.DB;
  const hash = await sha256Hex(deviceCode);
  const row = await db.prepare('SELECT * FROM device_grants WHERE device_code_hash = ?').bind(hash).first<DeviceGrantRow>();
  if (!row) return json({ error: 'invalid_grant' }, 400);
  const now = rc.deps.now();
  const remove = () => db.prepare('DELETE FROM device_grants WHERE device_code_hash = ?').bind(hash).run();

  if (row.expires_at <= now) {
    await remove();
    return json({ error: 'expired_token' }, 400);
  }
  if (row.last_polled_at !== null && now - row.last_polled_at < row.interval_s * 1000) {
    const interval = row.interval_s + 5;
    await db.prepare('UPDATE device_grants SET interval_s = ?, last_polled_at = ? WHERE device_code_hash = ?').bind(interval, now, hash).run();
    return json({ error: 'slow_down', interval }, 400);
  }
  await db.prepare('UPDATE device_grants SET last_polled_at = ? WHERE device_code_hash = ?').bind(now, hash).run();

  if (row.status === 'pending') return json({ error: 'authorization_pending' }, 400);
  if (row.status === 'denied' || row.user_id === null) {
    await remove();
    return json({ error: 'access_denied' }, 400);
  }
  // Consume atomically: two concurrent polls cannot both mint from one approved grant.
  const consumed = await db.prepare("DELETE FROM device_grants WHERE device_code_hash = ? AND status = 'approved' RETURNING *").bind(hash).first<DeviceGrantRow>();
  if (!consumed || consumed.user_id === null) return json({ error: 'invalid_grant' }, 400);
  const user = await db.prepare('SELECT github_id, deleted_at FROM users WHERE user_id = ?').bind(consumed.user_id).first<{ github_id: number; deleted_at: number | null }>();
  if (!user || user.deleted_at !== null || !(await isAllowed(rc, user.github_id))) return json({ error: 'access_denied' }, 400);
  // PAN-5888: the environment binds here, so a removal after the callback, or after the person confirmed an earlier
  // one, must not bind silently: the person signs in again and sees the recent-removal step. `== null` also covers a
  // row read before migration 0010 (no column), so a Worker deployed too early refuses instead of binding.
  const removedAt = await recentRemoval(rc, consumed.user_id, consumed.environment_id, now);
  if (removedAt !== null && (consumed.removal_confirmed_at == null || removedAt > consumed.removal_confirmed_at)) {
    return json({ error: 'access_denied', error_description: REMOVED_DURING_SIGN_IN_MESSAGE }, 400);
  }
  const minted = await mintDevice(rc, consumed.user_id, consumed.platform, consumed.environment_id, currentTokenOf(form));
  if (!minted.ok) return json({ error: minted.error, error_description: CLIENT_UPDATE_REQUIRED_DESCRIPTION }, 400);
  // PAN-5800 FR-8: a grant whose person picked a machine names it; every other grant answers exactly as before.
  const target =
    consumed.target_environment_id === null
      ? {}
      : { target_environment_id: consumed.target_environment_id, target_label: consumed.target_label ?? consumed.target_environment_id };
  return json({ access_token: minted.token, token_type: 'Bearer', device_id: minted.deviceId, label: minted.label, ...target });
}
