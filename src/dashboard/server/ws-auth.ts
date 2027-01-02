/**
 * Shared WebSocket upgrade authorizer for every raw `/ws/*` endpoint
 * (`ws-terminal.ts`, `ws-rpc.ts`, `ws-voice.ts`, `ws-autopreso.ts`).
 *
 * One chokepoint (FR-1) so all four surfaces reject the same way: origin
 * check first, then a configured internal token, then a credential (session
 * cookie, internal token header/Bearer, or a registry `odk_` credential), then
 * the credential's scopes (PAN-2351): `/ws/terminal` needs `operate`, every
 * other endpoint needs `admin`, and a credential without it gets 403. Two
 * PAN-6051 exceptions: `/ws/browser` also admits a paired phone with `operate`
 * (`authorizeBrowserViewerUpgrade`), and `/ws/browser-device-tunnel` admits
 * phones only (`ws-browser-device-tunnel.ts`).
 * Peer-based trust (the loopback and Docker-bridge check the session mint
 * uses) is deliberately NOT consulted here (FR-3) — it lives only in the mint,
 * so `require_token_mint` can close peer trust everywhere at once by changing
 * the mint alone. A Tailscale Funnel request (a public visitor) gets 403
 * before any other check, credential or not (PAN-4648 FR-9). The check reads
 * the header only (`hasFunnelHeader`): an upgrade over the overdeck.ai relay
 * never reaches this function, because `setupRelayIngressGuard` answers every
 * upgrade on a relay socket with 403 first (PAN-5492 D-6). See
 * docs/DASHBOARD-AUTH.md.
 * A linked machine or a connected app of somebody else opens only a socket that needs a
 * `read:` scope, whatever its scopes: that is `/ws/rpc` (PAN-7886).
 *
 * PAN-630 D-8: a teammate's member credential carries no scopes, so it never
 * passes `authorizeDashboardUpgrade`. `/ws/terminal` judges it with
 * `authorizeMemberTerminalUpgrade` instead: the same Funnel, origin,
 * configured-token and credential checks (one private helper), then
 * `authorizeWorkspace` for `act` on the session's agent. A `reauth-*` session
 * is never a member's.
 */
import type { Socket } from 'node:net';

import { scopeSatisfies, type AccessTokenScope } from '../../lib/access-tokens.js';
import { getInternalToken } from '../../lib/internal-token.js';
import type { ChannelMarker } from './channel-peer.js';
import { registerDeviceConnection, revocableCredentialId } from './device-connections.js';
import { authorizeWorkspace, type Principal, type TeamAccessDeps } from './team-access.js';
import { liveTeamAccessDeps } from './team-access-live.js';
import { isBrowserViewerCredential } from './phone-browser-access.js';
import { hasFunnelHeader } from './public-ingress.js';
import { ISOLATED_FENCED_MESSAGE, managedBotCallerOf } from './isolated-agent-fence.js';
import { credentialScopes, resolveDashboardCredential, type DashboardCredential } from './routes/dashboard-auth.js';
import { foreignPeerOf } from './services/peer-owners.js';
import { validateOriginHeaders, type HeaderMap } from './routes/origin-validation.js';

/**
 * Every `/ws/*` upgrade requires a credential. `GET /api/environment` reports
 * this as `capabilities.terminalAuth`.
 */
export const WS_UPGRADE_REQUIRES_CREDENTIAL = true;

export type UpgradeAuthResult =
  | { ok: true; credential: DashboardCredential }
  | { ok: false; status: 401 | 403 | 503; message: string };

/** Channel markers for upgrade callers, re-exported so `ws-rpc.ts` needs no extra import line. */
export { channelOfIncoming, channelOfRequest } from './channel-peer.js';

/**
 * `channel` is the secure-channel marker of the upgrading socket (PAN-4645):
 * inside a channel only its `machine` credential resolves (D-4645-9).
 */
/** The checks every upgrade runs before its own rule: Funnel, origin, a configured token, a credential. */
function upgradePreChecks(headers: HeaderMap, method: string, channel: ChannelMarker | null): UpgradeAuthResult {
  if (hasFunnelHeader(headers)) return { ok: false, status: 403, message: 'Forbidden: public requests cannot open sockets' };
  const origin = validateOriginHeaders(headers, method);
  if (!origin.ok) return { ok: false, status: 403, message: origin.error };
  if (!getInternalToken()) return { ok: false, status: 503, message: 'dashboard session token not configured' };
  // PAN-2351 D-10: access tokens arrive only in the Authorization header, never in the URL.
  const credential = resolveDashboardCredential(headers, channel);
  if (!credential) return { ok: false, status: 401, message: 'Unauthorized' };
  // PAN-8187: the session of a managed bot opens no socket; its steps go through the broker.
  if (managedBotCallerOf(credential) !== null) return { ok: false, status: 403, message: ISOLATED_FENCED_MESSAGE };
  return { ok: true, credential };
}

export function authorizeDashboardUpgrade(
  headers: HeaderMap,
  method: string,
  requiredScope: AccessTokenScope = 'admin',
  channel: ChannelMarker | null = null,
): UpgradeAuthResult {
  const pre = upgradePreChecks(headers, method, channel);
  if (!pre.ok) return pre;
  const { credential } = pre;
  if (!scopeSatisfies(credentialScopes(credential), requiredScope)) {
    return { ok: false, status: 403, message: `Forbidden: missing scope ${requiredScope}` };
  }
  if (!requiredScope.startsWith('read:')) {
    try {
      if (foreignPeerOf(credential) !== null) return { ok: false, status: 403, message: 'Forbidden: this machine or app belongs to somebody else' };
    } catch {
      return { ok: false, status: 503, message: 'Could not read whose this machine or app is' };
    }
  }
  return { ok: true, credential };
}

export type MemberTerminalUpgradeResult =
  | { ok: true; credential: DashboardCredential; principal: Extract<Principal, { kind: 'member' }>; projectKey: string }
  | { ok: false; status: 401 | 403 | 503; message: string; principal?: Extract<Principal, { kind: 'member' }>; reason?: string };

/**
 * PAN-630 D-8: a member credential's `/ws/terminal` upgrade. The shared pre-checks, then `act` on the agent whose id
 * is `sessionName` (an editor or owner of its project). A `reauth-*` session, a missing session and a session that
 * maps to no project are refused with 403; a stale membership snapshot with 503.
 */
export function authorizeMemberTerminalUpgrade(
  headers: HeaderMap,
  method: string,
  channel: ChannelMarker | null,
  sessionName: string | null,
  deps: TeamAccessDeps = liveTeamAccessDeps(),
): MemberTerminalUpgradeResult {
  const pre = upgradePreChecks(headers, method, channel);
  if (!pre.ok) return pre;
  const { credential } = pre;
  if (credential.kind !== 'member') return { ok: false, status: 403, message: 'Forbidden: not a member credential' };
  const principal = { kind: 'member' as const, tokenId: credential.tokenId, userId: credential.userId, orgId: credential.orgId, login: credential.login };
  if (!sessionName || sessionName.startsWith('reauth-')) {
    return { ok: false, status: 403, message: 'Forbidden: no-project-context', principal, reason: 'no-project-context' };
  }
  const decision = authorizeWorkspace(principal, { kind: 'session', sessionName }, 'act', deps);
  if (!decision.ok) {
    return decision.status === 503
      ? { ok: false, status: 503, message: 'Team access is unavailable', principal, reason: decision.reason }
      : { ok: false, status: 403, message: `Forbidden: ${decision.reason}`, principal, reason: decision.reason };
  }
  return { ok: true, credential, principal, projectKey: decision.projectKey };
}

/**
 * PAN-6051 D-1: the `/ws/browser` upgrade. An admin credential, or a paired
 * phone with `operate`, may view and drive a tab; every other credential that
 * holds `operate` (connectors, machine links, agent tokens) still gets 403.
 */
export function authorizeBrowserViewerUpgrade(
  headers: HeaderMap,
  method: string,
  channel: ChannelMarker | null = null,
): UpgradeAuthResult {
  const auth = authorizeDashboardUpgrade(headers, method, 'operate', channel);
  if (!auth.ok) return auth;
  return isBrowserViewerCredential(auth.credential) ? auth : { ok: false, status: 403, message: 'Forbidden: missing scope admin' };
}

/** The part of a `ws` WebSocket that revocation needs. */
export interface ClosableSocket {
  close(code?: number, reason?: string): void;
  once(event: 'close', listener: () => void): unknown;
}

/**
 * Close a socket opened by a revocable credential (a paired device or an
 * access token) with code 4401 when its record is revoked (PAN-3762
 * D-3762-10, PAN-2351 FR-4). Root credentials are not revocable, so this does
 * nothing for them.
 */
export function trackDeviceSocket(credential: DashboardCredential, ws: ClosableSocket): void {
  const recordId = revocableCredentialId(credential);
  if (recordId === null) return;
  const unregister = registerDeviceConnection(recordId, () => ws.close(4401, 'device revoked'));
  ws.once('close', unregister);
}

export function rejectUpgrade(socket: Socket, status: number, message: string): void {
  // Destroy only once the answer has left: over a secure channel an earlier destroy() drops it (PAN-8546).
  socket.end(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => socket.destroy());
}
