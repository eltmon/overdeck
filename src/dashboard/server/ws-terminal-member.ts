/**
 * A teammate's `/ws/terminal` upgrade (PAN-630 D-8, D-29).
 *
 * `ws-terminal.ts` hands an upgrade here when its credential is a member's.
 * `authorizeMemberTerminalUpgrade` (in `ws-auth.ts`) judges it: an editor or
 * owner of the session agent's project may attach; a viewer, another project's
 * agent, a `reauth-*` session or an unknown session get 403, a stale membership
 * snapshot 503. A refusal appends one `denied` team audit line. An allowed attach
 * first awaits a `pending` intent line and rejects the upgrade with 503 when it
 * cannot be written; then it opens the socket (which the caller tracks, so a
 * revoke closes it with 4401) and appends the `allowed` outcome line.
 */
import { randomUUID } from 'node:crypto';
import type http from 'node:http';
import type { Socket } from 'node:net';

import { appendTeamAudit, type TeamAuditEntry } from '../../lib/teams/team-audit.js';
import type { ChannelMarker } from './channel-peer.js';
import type { DashboardCredential } from './routes/dashboard-auth.js';
import type { TeamAccessDeps } from './team-access.js';
import { authorizeMemberTerminalUpgrade, rejectUpgrade } from './ws-auth.js';

let accessDepsOverride: TeamAccessDeps | null = null;

/** Test-only: judge member upgrades with these deps (null restores the live ones). */
export function _setMemberTerminalAccessDepsForTests(deps: TeamAccessDeps | null): void {
  accessDepsOverride = deps;
}

function logAuditFailure(error: unknown): void {
  console.error(`[ws-terminal] team audit write failed: ${error instanceof Error ? error.message : String(error)}`);
}

/** Judge, audit and (when allowed) open a member's terminal upgrade. `open` performs the upgrade with the credential. */
export async function handleMemberTerminalUpgrade(opts: {
  request: http.IncomingMessage;
  socket: Socket;
  channel: ChannelMarker | null;
  sessionName: string | null;
  open: (credential: DashboardCredential) => void;
}): Promise<void> {
  const { request, socket, sessionName } = opts;
  const result = accessDepsOverride
    ? authorizeMemberTerminalUpgrade(request.headers, request.method ?? 'GET', opts.channel, sessionName, accessDepsOverride)
    : authorizeMemberTerminalUpgrade(request.headers, request.method ?? 'GET', opts.channel, sessionName);
  const entry = (principal: NonNullable<typeof result.principal>, projectKey: string | null): TeamAuditEntry => ({
    actor: { kind: 'member', userId: principal.userId, login: principal.login },
    action: 'team.terminal',
    method: 'GET',
    path: '/ws/terminal',
    projectKey,
    ...(sessionName ? { agentId: sessionName } : {}),
    tokenId: principal.tokenId,
    outcome: 'pending',
  });
  if (!result.ok) {
    if (result.principal) {
      void appendTeamAudit({ ...entry(result.principal, null), outcome: 'denied', status: result.status, reason: result.reason ?? result.message }).catch(logAuditFailure);
    }
    rejectUpgrade(socket, result.status, result.message);
    return;
  }
  const intent = { ...entry(result.principal, result.projectKey), requestId: randomUUID() };
  try {
    await appendTeamAudit(intent);
  } catch (error) {
    logAuditFailure(error);
    rejectUpgrade(socket, 503, 'audit-unavailable');
    return;
  }
  opts.open(result.credential);
  void appendTeamAudit({ ...intent, outcome: 'allowed', status: 101 }).catch(logAuditFailure);
}
