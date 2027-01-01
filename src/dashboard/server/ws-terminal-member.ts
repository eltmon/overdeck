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
 *
 * A teammate watches and does not type (PAN-7885): what they write waits for the
 * owner, and a keystroke cannot wait. `serveMemberTerminal` therefore shows the
 * terminal through the read-only bridge of Shared Sessions and drops every frame
 * of the client. Never join the PTY hub or open a Herdr terminal process here:
 * both take the input right from the operator's tab.
 */
import { randomUUID } from 'node:crypto';
import type http from 'node:http';
import type { Socket } from 'node:net';
import { WebSocket } from 'ws';

import { appendTeamAudit, type TeamAuditEntry } from '../../lib/teams/team-audit.js';
import type { ChannelMarker } from './channel-peer.js';
import { PTY_WS_HIGH_WATER_BYTES } from './pty-hub.js';
import type { DashboardCredential } from './routes/dashboard-auth.js';
import type { TerminalAttachTarget } from './services/terminal-service.js';
import { productionTerminalBridgeDeps, TerminalBridge, type TerminalBridgeDeps } from './sharing/terminal-bridge.js';
import type { TeamAccessDeps } from './team-access.js';
import { authorizeMemberTerminalUpgrade, rejectUpgrade } from './ws-auth.js';
import { BACKEND_DOWN_CLOSE_CODE, closeTerminal } from './ws-terminal-close.js';
import { startTerminalHeartbeat, wantsTerminalHeartbeat } from './ws-terminal-heartbeat.js';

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

/**
 * A member names the session itself, not a conversation. `findTarget` is the operator's lookup, which waits out a
 * restart; `ws-terminal.ts` passes it in, because it imports this module.
 */
export function memberBridgeDeps(ws: WebSocket, findTarget: (sessionName: string) => Promise<TerminalAttachTarget>): TerminalBridgeDeps {
  return {
    ...productionTerminalBridgeDeps(),
    async resolveTarget(sessionName) {
      const target = await findTarget(sessionName);
      switch (target.kind) {
        case 'herdr':
          return { kind: 'herdr', terminalId: target.terminalId };
        case 'tmux':
          return { kind: 'tmux', sessionName };
        case 'backend-down':
          // Closed here, so that the 4404 of `missing` below finds a closed client: nobody knows that the session is gone.
          closeTerminal(ws, sessionName, BACKEND_DOWN_CLOSE_CODE, 'terminal-backend-down');
          return { kind: 'missing' };
        case 'missing':
        case 'stale-handle':
          return { kind: 'missing' };
      }
    },
  };
}

/** Shows a terminal in the protocol of `/ws/terminal`: control frames for the snapshot and the size, output raw. */
export function serveMemberTerminal(ws: WebSocket, sessionName: string, url: URL, deps: TerminalBridgeDeps): void {
  const bridge = new TerminalBridge(sessionName, deps);
  const send = (frame: string): void => {
    if (ws.readyState !== WebSocket.OPEN) return;
    const backlog = ws.bufferedAmount + Buffer.byteLength(frame, 'utf8');
    if (backlog <= PTY_WS_HIGH_WATER_BYTES) return ws.send(frame);
    // A dropped chunk would corrupt the client's screen; a new connection starts with a fresh snapshot.
    console.warn(`[ws-terminal] Closing terminal for ${sessionName}: 1006 client is ${backlog} bytes behind (limit ${PTY_WS_HIGH_WATER_BYTES})`);
    bridge.close();
    ws.terminate();
  };
  const control = (payload: object): void => send(`\u0000${JSON.stringify(payload)}`);

  ws.once('close', () => bridge.close());
  if (wantsTerminalHeartbeat(url)) startTerminalHeartbeat(ws, () => control({ type: 'ping' }), sessionName);
  bridge.attach({
    send(payload) {
      switch (payload.kind) {
        case 'snapshot':
          return control({ type: 'snapshot', cols: payload.cols, rows: payload.rows, data: payload.data });
        case 'size':
          return control({ type: 'size', cols: payload.cols, rows: payload.rows });
        case 'output':
          return send(payload.data);
        case 'unavailable':
          if (payload.reason === 'terminal_ended') closeTerminal(ws, sessionName, 1000, 'Session ended');
          else closeTerminal(ws, sessionName, 4404, 'session-not-found');
      }
    },
  }).catch((error: unknown) => closeTerminal(ws, sessionName, 1011, 'terminal-failed', error));
}
