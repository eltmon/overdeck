/**
 * The account page (PRD PAN-4959 WI-6; FR-3 to FR-9, FR-12; NFR-2).
 *
 * Server-rendered, no JavaScript; the Devices section lists every active device with Revoke (PAN-5888); every value passes through escapeHtml(). The plan comes from D1
 * (entitlementFor of the grant row, expired or not, and the subscription rows), never from the Directory DO. Machines and relay use
 * come from the Directory DO; when it cannot answer, both sections say so and no Remove form is shown.
 * When billing is configured, the Billing section and the paid-plan lines come from billing/page-sections.ts
 * (PAN-4294 WI-6); otherwise the page keeps BILLING_MESSAGE. In open sign-up mode (PAN-5455) the paid-plan and
 * billing lines say "not available yet" instead of "invite-only".
 */
import { formatDate, formatDateTime } from '../admin/screen.ts';
import { billingStateFor, loadSubscriptions, type BillingState } from '../billing/access.ts';
import { parseBillingConfig } from '../billing/catalog.ts';
import { foundingAvailability } from '../billing/founding.ts';
import { BILLING_HEADING, billingSection, paidPlanLines, planLabel, RELAY_NOT_IN_PLAN_MESSAGE } from '../billing/page-sections.ts';
import { defaultLabel, devicePlatforms, listDevicesForUser, systemName, type DeviceRow } from '../devices.ts';
import { readDirectoryView, type DirectoryMachine, type DirectoryView } from '../directory-view.ts';
import { entitlementFor, FREE_PLAN_MAX_MACHINES, type Entitlement } from '../entitlement.ts';
import type { Handler, RequestContext } from '../env.ts';
import { getGrant, isOwner, type GrantRow } from '../grants.ts';
import { html } from '../http.ts';
import { escapeHtml, layout } from '../pages.ts';
import { ACCOUNT_TITLE, identitySection, machineHint, requireUserSession, type UserSession } from './session.ts';

export const INVITE_ONLY_PAID_MESSAGE = 'Paid plans are invite-only for now.';
export const DIRECTORY_UNAVAILABLE_MESSAGE = 'Machines and relay use are unavailable right now.';
export const RELAY_NOT_INCLUDED_MESSAGE = 'The relay is not included in the free account.';
export const BILLING_MESSAGE = 'Billing is not available yet. Paid plans are invite-only for now.';
export const PAID_PLANS_NOT_AVAILABLE_MESSAGE = 'Paid plans are not available yet.';
export const BILLING_NOT_AVAILABLE_MESSAGE = 'Billing is not available yet.';
export const REMOVE_NOTE = 'Remove signs that machine out of overdeck.ai and frees its place. Sign in on it again to add it back.';
export const REVOKE_NOTE = 'Revoke signs that device out of overdeck.ai. A revoked machine stays listed under Machines until you remove it there.';
export const BROWSER_MACHINE_MARK = "This browser's machine";
export const NO_DEVICES_MESSAGE = 'No device is signed in.';
export const DELETE_STATEMENT =
  'Deleting your account signs out every device at once. Then we cancel your plan and delete your connections, machines, phones, payment records, devices and account. This normally takes a moment, but takes longer if a step fails. A few records can stay, for example a record of the deletion for 30 days.';

export interface PageNotice {
  error?: string;
  status?: number;
  /** GET /account?checkout=done: Creem sent the user back after paying (PAN-4294 WI-6). */
  checkoutDone?: boolean;
  /** PAN-7909: the `machine` value of the link or form, which marks that row. */
  browserMachine?: string | null;
}

/** Same rounding as the dashboard's relayTrafficText (AnywhereStatusCard.tsx): decimal GB, one decimal for used. */
export function relayTrafficText(bytesUsed: number, capBytes: number): string {
  const used = (bytesUsed / 1e9).toFixed(1);
  const cap = Number.isInteger(capBytes / 1e9) ? String(capBytes / 1e9) : (capBytes / 1e9).toFixed(1);
  return `${used} of ${cap} GB relay traffic this month`;
}

/** 00:00 UTC on the first day of the month after `now`, as YYYY-MM-DD. */
export function relayResetDate(now: number): string {
  const d = new Date(now);
  return formatDate(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1));
}

function accessText(grant: GrantRow | null, now: number): string {
  if (grant === null || grant.expires_at === null) return 'Access: No expiry';
  if (grant.expires_at <= now) return `Access: Expired on ${formatDate(grant.expires_at)}`;
  return `Access: Expires on ${formatDate(grant.expires_at)}`;
}

/** PAN-5455 FR-10: the paid-plan line for the sign-up mode. */
function paidPlansText(rc: RequestContext): string {
  return rc.config.signupMode === 'open' ? PAID_PLANS_NOT_AVAILABLE_MESSAGE : INVITE_ONLY_PAID_MESSAGE;
}

function planSection(entitlement: Entitlement, grant: GrantRow | null, now: number, billing: BillingState, billingConfigured: boolean, paidText: string): string {
  const inviteOnly = billingConfigured ? '' : `\n<p class="muted">${escapeHtml(paidText)}</p>`;
  return `<h2>Plan</h2>
<p>${escapeHtml(planLabel(entitlement))}</p>${paidPlanLines(billing)}
<p>${escapeHtml(accessText(grant, now))}</p>${inviteOnly}`;
}

/** `paidText` null omits the "Extra traffic" line: in open mode with billing configured the Billing section sells the relay. */
function relaySection(entitlement: Entitlement, view: DirectoryView | null, now: number, paidText: string | null): string {
  const extra = paidText === null ? '' : `\n<p class="muted">Extra traffic: ${escapeHtml(paidText)}</p>`;
  if (view === null) return `<h2>Relay</h2>\n<p>${escapeHtml(DIRECTORY_UNAVAILABLE_MESSAGE)}</p>`;
  if (!entitlement.relay) {
    const message = entitlement.plan === 'anywhere' ? RELAY_NOT_IN_PLAN_MESSAGE : RELAY_NOT_INCLUDED_MESSAGE;
    return `<h2>Relay</h2>\n<p>${escapeHtml(message)}</p>${extra}`;
  }
  const reset = relayResetDate(now);
  const stopped = view.relay.stopped ? `\n<p class="warn">${escapeHtml(`Relay allowance used; it resets on ${reset}.`)}</p>` : '';
  return `<h2>Relay</h2>
<p>${escapeHtml(relayTrafficText(view.relay.bytesUsed, view.relay.capBytes))}</p>
<p>${escapeHtml(`Resets on ${reset} (UTC).`)}</p>${stopped}${extra}`;
}

function machineCount(entitlement: Entitlement, n: number): string {
  if (entitlement.plan === 'free') return `${n} of ${FREE_PLAN_MAX_MACHINES} machines`;
  return n === 1 ? '1 machine' : `${n} machines`;
}

export function lastSeenText(iso: string): string {
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? '—' : formatDateTime(ms);
}

/** PAN-7909: `Linux, added 2026-11-01 00:00 UTC`, which tells machines with one label apart; an unknown part is left out. */
export function machineOrigin(platform: string | undefined, addedAt: string | undefined): string {
  const system = platform === undefined ? null : systemName(platform);
  const ms = addedAt === undefined ? Number.NaN : Date.parse(addedAt);
  if (Number.isNaN(ms)) return system ?? '';
  const added = `added ${formatDateTime(ms)}`;
  return system === null ? `A${added.slice(1)}` : `${system}, ${added}`;
}

function machineRow(m: DirectoryMachine, platform: string | undefined, csrf: string, hint: string | null): string {
  const origin = machineOrigin(platform, m.addedAt);
  const originLine = origin ? `<br><span class="muted">${escapeHtml(origin)}</span>` : '';
  const mark = m.environmentId === hint ? `<br>${escapeHtml(BROWSER_MACHINE_MARK)}` : '';
  const hidden = hint === null ? '' : `<input type="hidden" name="machine" value="${escapeHtml(hint)}">`;
  return `<tr>
<td>${escapeHtml(m.label)}${originLine}${mark}</td>
<td>${m.online ? 'Online' : 'Offline'}</td>
<td>${escapeHtml(lastSeenText(m.lastSeenAt))}</td>
<td>${escapeHtml(m.serverVersion)}</td>
<td><form class="inline" method="post" action="/account/machines/${escapeHtml(encodeURIComponent(m.environmentId))}/remove"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}">${hidden}<button type="submit">Remove</button></form></td>
</tr>`;
}

function machinesSection(
  entitlement: Entitlement,
  view: DirectoryView | null,
  platforms: Map<string, string>,
  csrf: string,
  hint: string | null,
): string {
  if (view === null) return `<h2>Machines</h2>\n<p>${escapeHtml(DIRECTORY_UNAVAILABLE_MESSAGE)}</p>`;
  const count = `<p>${escapeHtml(machineCount(entitlement, view.machines.length))}</p>`;
  if (view.machines.length === 0) return `<h2>Machines</h2>\n${count}`;
  return `<h2>Machines</h2>
${count}
<table>
<thead><tr><th>Label</th><th>Status</th><th>Last seen</th><th>Version</th><th></th></tr></thead>
<tbody>
${view.machines.map((m) => machineRow(m, platforms.get(m.deviceId), csrf, hint)).join('\n')}
</tbody>
</table>
<p class="muted">${escapeHtml(REMOVE_NOTE)}</p>`;
}

function deviceRow(d: DeviceRow, csrf: string): string {
  return `<tr>
<td>${escapeHtml(d.label)}</td>
<td>${escapeHtml(defaultLabel(d.platform))}</td>
<td>${escapeHtml(formatDateTime(d.created_at))}</td>
<td>${d.last_used_at === null ? '—' : escapeHtml(formatDateTime(d.last_used_at))}</td>
<td><form class="inline" method="post" action="/account/devices/${escapeHtml(encodeURIComponent(d.device_id))}/revoke"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><button type="submit">Revoke</button></form></td>
</tr>`;
}

/** PAN-5888: every active device of the account, each with a Revoke form; a device token revokes only itself. */
function devicesSection(devices: DeviceRow[], csrf: string): string {
  if (devices.length === 0) return `<h2>Devices</h2>\n<p>${escapeHtml(NO_DEVICES_MESSAGE)}</p>`;
  return `<h2>Devices</h2>
<table>
<thead><tr><th>Label</th><th>Type</th><th>Signed in</th><th>Last used</th><th></th></tr></thead>
<tbody>
${devices.map((d) => deviceRow(d, csrf)).join('\n')}
</tbody>
</table>
<p class="muted">${escapeHtml(REVOKE_NOTE)}</p>`;
}

function deleteSection(csrf: string): string {
  return `<h2>Delete account</h2>
<p>${escapeHtml(DELETE_STATEMENT)}</p>
<form method="post" action="/account/delete"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><button type="submit">Delete account</button></form>`;
}

/** The full page for a signed-in user; `notice` shows an error above the sections and sets the status. */
export async function renderAccountPage(rc: RequestContext, session: UserSession, notice: PageNotice = {}): Promise<Response> {
  const now = rc.deps.now();
  const grant = await getGrant(rc, session.githubId);
  const billing = billingStateFor(await loadSubscriptions(rc, session.userId), now);
  const entitlement = entitlementFor(grant, billing, isOwner(rc, session.githubId));
  const cfg = parseBillingConfig(rc.env);
  const founding = cfg !== null && (billing.paid === null || billing.paid.status === 'canceled') ? await foundingAvailability(rc, cfg) : null;
  const view = await readDirectoryView(rc.env, session.userId);
  const devices = await listDevicesForUser(rc, session.userId);
  const platforms = await devicePlatforms(rc, session.userId);
  const error = notice.error ? `<p class="warn">${escapeHtml(notice.error)}</p>\n` : '';
  const paidText = paidPlansText(rc);
  const billingHtml =
    cfg === null
      ? `${BILLING_HEADING}\n<p>${escapeHtml(rc.config.signupMode === 'open' ? BILLING_NOT_AVAILABLE_MESSAGE : BILLING_MESSAGE)}</p>`
      : billingSection({ entitlement, billing, founding, csrf: session.csrfToken, checkoutDone: notice.checkoutDone === true, vault: rc.env.VAULT !== undefined, now });
  const body = [
    identitySection(session),
    error + planSection(entitlement, grant, now, billing, cfg !== null, paidText),
    relaySection(entitlement, view, now, cfg !== null && rc.config.signupMode === 'open' ? null : paidText),
    machinesSection(entitlement, view, platforms, session.csrfToken, notice.browserMachine ?? null),
    devicesSection(devices, session.csrfToken),
    billingHtml,
    deleteSection(session.csrfToken),
  ].join('\n');
  return html(layout(ACCOUNT_TITLE, body), notice.status ?? 200);
}

/** GET /account — the sign-in page without a session (requireUserSession also handles revoked access, D-9). */
export const page: Handler = async (req, rc) => {
  const user = await requireUserSession(req, rc);
  if (!user.ok) return user.response;
  const query = new URL(req.url).searchParams;
  return renderAccountPage(rc, user.session, { checkoutDone: query.get('checkout') === 'done', browserMachine: machineHint(query.get('machine')) });
};
