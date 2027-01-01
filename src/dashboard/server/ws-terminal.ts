/**
 * Raw WebSocket terminal handler — bypasses Effect RPC for reliable PTY streaming.
 *
 * The Effect RPC stream approach queued terminal data but never delivered it to the
 * browser. This module restores the working raw WebSocket `/ws/terminal` endpoint
 * from pre-PAN-435 code.
 *
 * `setupTerminalWebSocket(server)` installs a `noServer` WebSocketServer on the
 * given HTTP server's `upgrade` event for the `/ws/terminal` path. The shutdown
 * path uses `broadcastServerRestarting()` to give every client a retryable close.
 * Other upgrade paths (e.g., `/ws/rpc`) are left untouched.
 *
 * PAN-484: Multiple WebSocket clients (browser tabs) for the same tmux session
 * are handled via a shared PTY hub — one PTY process, many WebSocket clients.
 * Output is broadcast to all clients; any client can send input. PTY stays alive
 * until the last client disconnects.
 *
 * PAN-4434: A connection whose URL carries `?heartbeat=1` gets an app-level
 * ping/pong heartbeat (see ws-terminal-heartbeat.ts) so idle terminals survive
 * reverse proxies that close silent WebSockets; connections without it are
 * unaffected.
 */

import http from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import { Effect } from 'effect';
import type * as pty from '@lydell/node-pty';
import { activePtyHubs, addClientToHub, maxClientBufferedAmount, notifyHubSize, ptyDiagEnabled, removeClientFromHub, setClientReady, type PtyHub } from './pty-hub.js';
import { attachHubPty, spawnTmuxAttachPty } from './pty-hub-attach.js';
import { capturePane, getWindowDimensions, listSessionNames, resizeWindow, sessionExists } from '../../lib/tmux.js';
import { guardSocket } from '../../lib/connection-guard.js';
import { consumeReauthTerminalToken } from './routes/codex-auth.js';
import { WS_TERMINAL_SCOPE } from './route-scopes.js';
import { atPath, onUpgrade } from './upgrade-dispatcher.js';
import { authorizeDashboardUpgrade, channelOfIncoming, rejectUpgrade, trackDeviceSocket } from './ws-auth.js';
import { resolveDashboardCredential } from './routes/dashboard-auth.js';
import { handleMemberTerminalUpgrade, memberBridgeDeps, serveMemberTerminal } from './ws-terminal-member.js';
import { isolatedAgentFence, ISOLATED_FENCED_MESSAGE } from './isolated-agent-fence.js';
import { AGENT_FENCED_MESSAGE, linkActorFence } from './link-fence.js';
import { isRespawnPending, waitForSessionRespawn } from './services/pending-respawn.js';
import { agentForTerminalHandle, HerdrTerminalProcess, herdrGaveNoAnswer, resolveHerdrTerminalId, resolveTerminalAttachTarget } from './services/terminal-service.js';
import { getBackendPanes } from './services/backend-inventory.js';
import { BACKEND_DOWN_CLOSE_CODE, closeTerminal } from './ws-terminal-close.js';
import { startTerminalHeartbeat, wantsTerminalHeartbeat } from './ws-terminal-heartbeat.js';

// Worst-case respawn window for switch-model / resume / restart-all: on Herdr
// the launch itself waits up to 60s for detection, then readiness runs (up to
// 30s). The wait ends early once the respawn finishes (PAN-3921).
const RESPAWN_WAIT_MS = 95_000;

type ClientControlMessage =
  | { type: 'attach'; cols: number; rows: number }
  | { type: 'ready' }
  | { type: 'resize'; cols: number; rows: number }
  | { type: 'ping' }
  | { type: 'pong' };

const ATTACH_TIMEOUT_MS = 5000;
const READY_TIMEOUT_MS = 10_000;
const PRE_ATTACH_MAX_MESSAGES = 32;
const PRE_ATTACH_MAX_BYTES = 64 * 1024;
const SESSION_NOT_FOUND_CLOSE_CODE = 4404;
/** 4404 for a saved Herdr handle that no live pane carries: the page says so and stops (PAN-7454). */
const STALE_TERMINAL_HANDLE_REASON = 'stale-terminal-handle';
export const SERVER_RESTARTING_CLOSE_CODE = 4503;
const SERVER_RESTARTING_REASON = 'server-restarting';

interface RestartableTerminalClient {
  readyState: number;
  close(code: number, reason?: string): void;
}

const preAttachTerminalClients = new Set<WebSocket>();

function collectRestartableTerminalClients(): Set<RestartableTerminalClient> {
  const clients = new Set<RestartableTerminalClient>(preAttachTerminalClients);
  for (const hub of activePtyHubs.values()) {
    for (const client of hub.clients) clients.add(client);
  }
  return clients;
}

export function broadcastServerRestarting(
  clients: Iterable<RestartableTerminalClient> = collectRestartableTerminalClients(),
): number {
  let closedCount = 0;
  for (const client of clients) {
    if (client.readyState !== WebSocket.OPEN) continue;
    client.close(SERVER_RESTARTING_CLOSE_CODE, SERVER_RESTARTING_REASON);
    closedCount += 1;
  }
  return closedCount;
}

function parseControlMessage(message: string): ClientControlMessage | null {
  if (!message.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(message) as ClientControlMessage;
    if (parsed.type === 'ready' || parsed.type === 'ping' || parsed.type === 'pong') return parsed;
    if ((parsed.type === 'attach' || parsed.type === 'resize') && parsed.cols > 0 && parsed.rows > 0) {
      return parsed;
    }
  } catch {
    // Ignore invalid JSON; caller treats it as terminal input.
  }
  return null;
}

function sendControl(ws: WebSocket, payload: unknown): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(`\u0000${JSON.stringify(payload)}`);
  }
}

function armReadyTimeout(hub: PtyHub, ws: WebSocket, sessionName: string): ReturnType<typeof setTimeout> {
  const timer = setTimeout(() => {
    const state = hub.clientStates.get(ws);
    if (ws.readyState === WebSocket.OPEN && state && !state.ready) {
      closeTerminal(ws, sessionName, 1008, 'terminal-ready-timeout');
    }
  }, READY_TIMEOUT_MS);
  ws.once('close', () => clearTimeout(timer));
  ws.once('error', () => clearTimeout(timer));
  return timer;
}

function markClientReady(hub: PtyHub, ws: WebSocket, readyTimer: ReturnType<typeof setTimeout>): void {
  clearTimeout(readyTimer);
  setClientReady(hub, ws);
}

// Fresh-attach snapshot cap. 5000 lines with escape sequences was several megabytes
// on a busy session — the client then had to receive, parse, and write all of that
// before sending `ready` and letting live data through. 500 lines covers a generous
// scrollback window; override via env for sessions that really need deeper history.
const SNAPSHOT_SCROLLBACK_LINES = (() => {
  const parsed = Number(process.env.OVERDECK_TERMINAL_SNAPSHOT_LINES);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 500;
})();

/**
 * Snapshot for a fresh attach (no existing hub).
 *
 * Always captures at tmux's current dimensions — never resizes first.
 * Resizing before capture caused a "letters all over the place" glitch:
 * tmux's grid changed instantly but the inner program (Claude Code, etc.)
 * hadn't redrawn yet, so the snapshot contained old content in a new-width
 * grid.
 *
 * By capturing at the current dims, the snapshot is always consistent with
 * the rendered content. The client resizes xterm to match the snapshot dims,
 * paints the content immediately, then the PTY attach drives the resize to
 * the client's actual dims via the normal resize path.
 */
async function captureFreshSnapshot(
  sessionName: string,
  requestedCols: number,
  requestedRows: number,
): Promise<{ cols: number; rows: number; data: string }> {
  const dims = await Effect.runPromise(getWindowDimensions(sessionName));
  if (!dims) {
    return { cols: requestedCols, rows: requestedRows, data: '' };
  }
  const data = await capturePane(sessionName, SNAPSHOT_SCROLLBACK_LINES, { escapeSequences: true });
  return { cols: dims.cols, rows: dims.rows, data };
}

/**
 * Snapshot for a hub-join (a second/Nth client attaching to an already-running
 * PTY). The PTY is actively streaming and the hub already holds the authoritative
 * dimensions, so we skip the resize and capture only the visible viewport —
 * anything past the viewport will be re-delivered as the tmux redraw stream
 * naturally covers it. `-S 0` starts capture from the first visible line.
 */
async function captureViewportSnapshot(sessionName: string): Promise<string> {
  return capturePane(sessionName, 0, { escapeSequences: true });
}

/**
 * A Herdr full frame repaints the grid but never replays the DEC modes the app
 * set earlier, and the client resets xterm before writing the snapshot, so
 * bracketed paste would start off (PAN-4557). Turning it on is safe for every
 * pane: Herdr's attach input re-wraps a complete bracketed paste to the pane's
 * live mode, so an app that never enabled it receives plain text.
 */
const HERDR_SNAPSHOT_MODES = '\x1b[?2004h';

/**
 * Serve one WebSocket client from a Herdr terminal (PAN-3917 FR-4).
 *
 * Herdr already multiplexes a terminal — many observers, one controller — so
 * there is no PTY hub here: every client gets its own `HerdrTerminalProcess`
 * bridge. The `control` stream is opened at attach with the client's size, so
 * the PTY resizes to it immediately and later resizes stay in sync; a second
 * viewer of the same terminal is served read-only over `observe` instead. The
 * wire protocol the browser sees is unchanged: a `snapshot` control frame
 * first, then raw output, with `size` frames on a geometry change.
 */
function serveHerdrTerminal(
  ws: WebSocket,
  sessionName: string,
  terminalId: string,
  attach: Extract<ClientControlMessage, { type: 'attach' }>,
  pendingMessages: readonly string[],
): (message: string) => void {
  console.log(`[ws-terminal] Serving ${sessionName} from herdr terminal ${terminalId}`);
  const bridge = new HerdrTerminalProcess(terminalId, attach.cols, attach.rows);
  let sentSnapshot = false;

  bridge.onData((data) => {
    if (ws.readyState !== WebSocket.OPEN) return;
    if (!sentSnapshot) {
      sentSnapshot = true;
      sendControl(ws, { type: 'snapshot', cols: attach.cols, rows: attach.rows, data: HERDR_SNAPSHOT_MODES + data });
      return;
    }
    ws.send(data);
  });

  bridge.onExit((code) => {
    closeTerminal(ws, sessionName, 1000, `Session ended (${code})`);
  });

  const handleMessage = (message: string): void => {
    const parsed = parseControlMessage(message);
    if (parsed?.type === 'ready' || parsed?.type === 'attach') return;
    if (parsed?.type === 'resize') {
      bridge.resize(parsed.cols, parsed.rows);
      sendControl(ws, { type: 'size', cols: parsed.cols, rows: parsed.rows });
      return;
    }
    bridge.write(message);
  };

  ws.on('close', () => bridge.close());
  for (const message of pendingMessages) handleMessage(message);
  return handleMessage;
}

/** Close the terminal when its device or access token is revoked, with the same log line as every other close. */
function trackTerminalDevice(credential: Parameters<typeof trackDeviceSocket>[0], ws: WebSocket, request: http.IncomingMessage): void {
  const sessionName = new URL(request.url ?? '', 'http://localhost').searchParams.get('session') ?? '(no session)';
  trackDeviceSocket(credential, {
    close: (code = 1000, reason = '') => closeTerminal(ws, sessionName, code, reason),
    once: (event, listener) => ws.once(event, listener),
  });
}

/** Where a session's terminal is, after a restart that is under way. The operator and a teammate ask this one. */
function findTerminalTarget(sessionName: string): ReturnType<typeof resolveTerminalAttachTarget> {
  return resolveTerminalAttachTarget(sessionName, RESPAWN_WAIT_MS, {
    resolveHerdr: resolveHerdrTerminalId,
    listTmuxSessions: async () => (process.platform === 'win32' ? [] : Effect.runPromise(listSessionNames())),
    tmuxSessionExists: (name) => Effect.runPromise(sessionExists(name)).catch(() => false),
    isRespawnPending,
    waitForRespawn: (name, timeoutMs) => waitForSessionRespawn(name, timeoutMs),
    backendDown: (name) => herdrGaveNoAnswer(name),
    agentForHandle: async (handle) => agentForTerminalHandle(handle, await getBackendPanes()),
  });
}

/**
 * Install the raw WebSocket terminal handler on the given HTTP server.
 *
 * Handles `upgrade` requests for `/ws/terminal?session=<name>`.
 */
export function setupTerminalWebSocket(server: http.Server): void {
  const wss = new WebSocketServer({ noServer: true });

  onUpgrade(server, {
    name: 'setupTerminalWebSocket',
    takes: atPath('/ws/terminal'),
    handle: (request, socket, head) => {
      // PAN-630 D-8: a teammate's member credential is judged by its team role on the session's project, not by scopes.
      const channel = channelOfIncoming(request);
      if (resolveDashboardCredential(request.headers, channel)?.kind === 'member') {
        const url = new URL(request.url ?? '', 'http://localhost');
        const sessionName = url.searchParams.get('session');
        void handleMemberTerminalUpgrade({
          request, socket, channel, sessionName,
          // No 'connection': the handler below would give a member the keyboard (PAN-7885).
          open: (credential) => wss.handleUpgrade(request, socket, head, (ws) => {
            guardSocket(ws);
            trackTerminalDevice(credential, ws, request);
            // A member is in no hub, and a restart of the server tells these clients to come back.
            preAttachTerminalClients.add(ws);
            ws.once('close', () => preAttachTerminalClients.delete(ws));
            serveMemberTerminal(ws, sessionName ?? '', url, memberBridgeDeps(ws, findTerminalTarget));
          }),
        });
        return;
      }
      const auth = authorizeDashboardUpgrade(request.headers, request.method ?? 'GET', WS_TERMINAL_SCOPE, channelOfIncoming(request));
      if (!auth.ok) {
        rejectUpgrade(socket, auth.status, auth.message);
        return;
      }
      // PAN-4650 D-4650-7: an agent on a linked machine never drives this machine's terminals.
      if (linkActorFence(auth.credential, 'GET', '/ws/terminal')) return rejectUpgrade(socket, 403, AGENT_FENCED_MESSAGE);
      // PAN-5754: an isolated agent's token never attaches to a pane.
      if (isolatedAgentFence(auth.credential, 'GET', '/ws/terminal')) return rejectUpgrade(socket, 403, ISOLATED_FENCED_MESSAGE);
      wss.handleUpgrade(request, socket, head, (ws) => {
        trackTerminalDevice(auth.credential, ws, request);
        wss.emit('connection', ws, request);
      });
    },
  });

  wss.on('connection', (ws: WebSocket, req: http.IncomingMessage) => {
    guardSocket(ws); // PAN-7249: the attach below awaits before it adds its own listener
    preAttachTerminalClients.add(ws);
    ws.once('close', () => preAttachTerminalClients.delete(ws));

    const url = new URL(req.url || '', 'http://localhost');
    const sessionName = url.searchParams.get('session');

    if (!sessionName) {
      closeTerminal(ws, '(no session)', 1008, 'Session name required');
      return;
    }

    // Re-auth sessions require a server-issued one-time terminal token to prevent hijacking.
    if (sessionName.startsWith('reauth-')) {
      const cookie = req.headers.cookie ?? '';
      const token = cookie
        .split(';')
        .map((part) => part.trim())
        .find((part) => part.startsWith('pan_codex_reauth='))
        ?.slice('pan_codex_reauth='.length);
      let decodedToken = '';
      try {
        decodedToken = token ? decodeURIComponent(token) : '';
      } catch {
        decodedToken = '';
      }
      const [cookieSessionName, terminalToken] = decodedToken.split(':');
      if (cookieSessionName !== sessionName || !consumeReauthTerminalToken(sessionName, terminalToken)) {
        closeTerminal(ws, sessionName, 1008, 'Invalid or missing re-auth token');
        return;
      }
    }

    console.log(`[ws-terminal] WebSocket connected for session: ${sessionName}`);

    if (wantsTerminalHeartbeat(url)) startTerminalHeartbeat(ws, () => sendControl(ws, { type: 'ping' }), sessionName);

    // Buffer messages immediately to avoid losing them during async setup.
    // The client sends resize dimensions immediately on connect, but we have async
    // operations (tmux checks) that take time. Without buffering, messages are lost.
    const earlyMessages: string[] = [];
    let preAttachBytes = 0;
    let messageHandler: ((data: string) => void) | null = null;
    let resolvePendingAttach: ((attach: Extract<ClientControlMessage, { type: 'attach' }> | null) => void) | null = null;

    const bufferPreAttachMessage = (message: string): boolean => {
      preAttachBytes += Buffer.byteLength(message);
      if (earlyMessages.length >= PRE_ATTACH_MAX_MESSAGES || preAttachBytes > PRE_ATTACH_MAX_BYTES) {
        closeTerminal(ws, sessionName, 1008, 'attach-handshake-too-large');
        return false;
      }
      earlyMessages.push(message);
      return true;
    };

    ws.on('message', (data) => {
      const message = data.toString();
      const control = parseControlMessage(message);
      if (control?.type === 'ping' || control?.type === 'pong') return; // heartbeat traffic is never input (PAN-4434)
      if (messageHandler) {
        messageHandler(message);
      } else if (bufferPreAttachMessage(message)) {
        console.log(`[ws-terminal] Buffered early message for ${sessionName}: ${message.slice(0, 50)}...`);
      }
    });

    ws.on('close', () => {
      if (resolvePendingAttach) {
        resolvePendingAttach(null);
        resolvePendingAttach = null;
      }
    });

    // Check if tmux session exists and set up PTY (async)
    (async () => {
      // PAN-3917: on a Herdr host the session name is a live Herdr agent, not a
      // tmux session. A session that is missing may be mid switch-model /
      // resume / restart-all; the respawn is waited out and the Herdr terminal
      // resolved again after it (PAN-3921), since a 4404 ends the panel.
      let herdrTerminalId: string | null = null;
      try {
        const target = await findTerminalTarget(sessionName);
        if (target.kind === 'missing') {
          closeTerminal(ws, sessionName, SESSION_NOT_FOUND_CLOSE_CODE, 'session-not-found');
          return;
        }
        if (target.kind === 'stale-handle') {
          closeTerminal(ws, sessionName, SESSION_NOT_FOUND_CLOSE_CODE, STALE_TERMINAL_HANDLE_REASON);
          return;
        }
        if (target.kind === 'backend-down') {
          closeTerminal(ws, sessionName, BACKEND_DOWN_CLOSE_CODE, 'terminal-backend-down');
          return;
        }
        if (target.kind === 'herdr') herdrTerminalId = target.terminalId;
      } catch (err) {
        closeTerminal(ws, sessionName, 1008, 'session-lookup-failed', err);
        return;
      }

      let attachMessage: Extract<ClientControlMessage, { type: 'attach' }> | null = null;
      let attachTimer: ReturnType<typeof setTimeout> | null = null;
      const attachPromise = new Promise<Extract<ClientControlMessage, { type: 'attach' }> | null>((resolve) => {
        resolvePendingAttach = resolve;
        attachTimer = setTimeout(() => {
          closeTerminal(ws, sessionName, 1008, 'attach-handshake-timeout');
          resolve(null);
        }, ATTACH_TIMEOUT_MS);
      });
      const remainingMessages: string[] = [];
      let remainingBytes = 0;
      for (const msg of earlyMessages) {
        const parsed = parseControlMessage(msg);
        if (!attachMessage && parsed?.type === 'attach') {
          attachMessage = parsed;
        } else if (remainingMessages.length < PRE_ATTACH_MAX_MESSAGES && remainingBytes <= PRE_ATTACH_MAX_BYTES) {
          remainingBytes += Buffer.byteLength(msg);
          remainingMessages.push(msg);
        } else {
          closeTerminal(ws, sessionName, 1008, 'attach-handshake-too-large');
          return;
        }
      }
      earlyMessages.length = 0;

      const handlePreAttachMessage = (message: string) => {
        const parsed = parseControlMessage(message);
        if (!attachMessage && parsed?.type === 'attach') {
          attachMessage = parsed;
          if (attachTimer) clearTimeout(attachTimer);
          resolvePendingAttach?.(parsed);
          resolvePendingAttach = null;
          return;
        }
        remainingBytes += Buffer.byteLength(message);
        if (remainingMessages.length >= PRE_ATTACH_MAX_MESSAGES || remainingBytes > PRE_ATTACH_MAX_BYTES) {
          closeTerminal(ws, sessionName, 1008, 'attach-handshake-too-large');
          resolvePendingAttach?.(null);
          resolvePendingAttach = null;
          return;
        }
        remainingMessages.push(message);
      };

      messageHandler = handlePreAttachMessage;
      if (!attachMessage) {
        attachMessage = await attachPromise;
      }
      if (attachTimer) clearTimeout(attachTimer);
      if (!attachMessage) {
        return;
      }

      if (herdrTerminalId) {
        preAttachTerminalClients.delete(ws);
        messageHandler = serveHerdrTerminal(ws, sessionName, herdrTerminalId, attachMessage, remainingMessages);
        return;
      }

      const requestedCols = attachMessage.cols;
      const requestedRows = attachMessage.rows;

      const existingHub = activePtyHubs.get(sessionName);
      if (existingHub) {
        console.log(`[ws-terminal] Joining existing PTY hub for ${sessionName} (${existingHub.clients.size} existing clients)`);
        addClientToHub(existingHub, ws, false);
        preAttachTerminalClients.delete(ws);
        existingHub.inputClient = ws;

        // PAN-6439: register cleanup before the snapshot await — a client the
        // hub closes for backlog (or one that disconnects) meanwhile must
        // still leave clients/clientStates.
        ws.on('close', () => {
          console.log(`[ws-terminal] WebSocket closed for session: ${sessionName} (hub client removed)`);
          const lastClient = removeClientFromHub(activePtyHubs, sessionName, ws);
          if (lastClient) {
            console.log(`[ws-terminal] Last client disconnected for ${sessionName}, tearing down hub`);
          }
        });

        ws.on('error', (err) => {
          console.error(`[ws-terminal] WebSocket error for ${sessionName}:`, err);
          removeClientFromHub(activePtyHubs, sessionName, ws);
        });

        const dimsMatchHub = existingHub.cols === requestedCols && existingHub.rows === requestedRows;

        if (dimsMatchHub) {
          // Hub already at the new client's requested dims — capture viewport
          // content and hand it to the new client directly. The captured
          // content is valid at both the hub and the client's dims (same
          // number), so it paints cleanly and no resize dance is needed.
          const snapshot = await captureViewportSnapshot(sessionName);
          sendControl(ws, { type: 'snapshot', cols: existingHub.cols, rows: existingHub.rows, data: snapshot });
        } else {
          // Hub is at different dims than the new client needs. Sending the
          // hub's current viewport would force the new client's xterm to
          // the hub's dims, painting stale content (including mid-frame
          // Claude Code spinners) laid out for the wrong width until the
          // post-ready resize caught up — a visible 1–2 s glitch.
          //
          // Instead, resize the hub to the new client now: update hub dims,
          // resize the PTY (drives SIGWINCH to the inner program), resize
          // the tmux window, and broadcast a size frame to the other
          // clients so their xterms follow. The new client gets an empty
          // snapshot at its requested dims — the clean live redraw stream
          // from Claude Code's SIGWINCH response is the first content it
          // sees.
          existingHub.cols = requestedCols;
          existingHub.rows = requestedRows;
          try {
            existingHub.pty?.resize(requestedCols, requestedRows);
          } catch {
            // PTY may be mid-teardown; subsequent operations will notice.
          }
          Effect.runPromise(resizeWindow(sessionName, requestedCols, requestedRows)).catch(() => {});
          for (const client of existingHub.clients) {
            if (client !== ws) {
              sendControl(client, { type: 'size', cols: requestedCols, rows: requestedRows });
            }
          }
          notifyHubSize(existingHub);
          sendControl(ws, { type: 'snapshot', cols: requestedCols, rows: requestedRows, data: '' });
        }

        const readyTimer = armReadyTimeout(existingHub, ws, sessionName);
        const handleJoinMessage = (message: string) => {
          const parsed = parseControlMessage(message);
          if (parsed?.type === 'ready') {
            markClientReady(existingHub, ws, readyTimer);
            return;
          }
          if (parsed?.type === 'resize') {
            if (existingHub.inputClient !== ws) {
              sendControl(ws, { type: 'size', cols: existingHub.cols, rows: existingHub.rows });
              return;
            }
            if (parsed.cols === existingHub.cols && parsed.rows === existingHub.rows) return;
            existingHub.cols = parsed.cols;
            existingHub.rows = parsed.rows;
            try {
              existingHub.pty?.resize(parsed.cols, parsed.rows);
            } catch {
              return;
            }
            Effect.runPromise(resizeWindow(sessionName, parsed.cols, parsed.rows))
              .catch(() => {});
            for (const client of existingHub.clients) {
              sendControl(client, { type: 'size', cols: parsed.cols, rows: parsed.rows });
            }
            notifyHubSize(existingHub);
            return;
          }
          if (parsed?.type === 'attach') {
            return;
          }
          if (existingHub.inputClient !== ws) return;
          if (!existingHub.pty) {
            existingHub.pendingInput.push(message);
            return;
          }
          try {
            existingHub.pty.write(message);
          } catch {
            // Ignore PTY write races on disconnect.
          }
        };

        messageHandler = handleJoinMessage;
        for (const msg of remainingMessages) {
          handleJoinMessage(msg);
        }

        return;
      }

      let ptyProcess: pty.IPty | null = null;
      let ptyStarted = false;

      const hub: PtyHub = {
        pty: null,
        clients: new Set(),
        cols: requestedCols,
        rows: requestedRows,
        pendingInput: [],
        inputClient: ws,
        clientStates: new Map(),
      };

      activePtyHubs.set(sessionName, hub);
      addClientToHub(hub, ws, false);
      preAttachTerminalClients.delete(ws);

      const startLocalPty = async () => {
        if (ptyStarted) return;
        try {
          let exists = await Effect.runPromise(sessionExists(sessionName));
          // Mirror the upfront 4404 guard: tolerate the kill→spawn gap of
          // an in-progress respawn rather than emitting fatal 4404 the
          // client won't retry.
          if (!exists && isRespawnPending(sessionName)) {
            // The respawn may land on Herdr; only a tmux session can back this PTY.
            exists = await waitForSessionRespawn(sessionName, RESPAWN_WAIT_MS)
              && await Effect.runPromise(sessionExists(sessionName));
          }
          if (!exists) {
            // Use 4404 (private-use range) so the client can distinguish
            // "session doesn't exist" from "normal disconnect". The client
            // should NOT retry on 4404 — the session is gone.
            activePtyHubs.delete(sessionName);
            closeTerminal(ws, sessionName, SESSION_NOT_FOUND_CLOSE_CODE, 'session-not-found', 'no tmux session, no PTY spawned');
            return;
          }
        } catch (err) {
          activePtyHubs.delete(sessionName);
          closeTerminal(ws, sessionName, SESSION_NOT_FOUND_CLOSE_CODE, 'session-not-found', err);
          return;
        }

        ptyStarted = true;
        console.log(`[ws-terminal] Starting local PTY for ${sessionName} at ${hub.cols}x${hub.rows}`);
        ptyProcess = spawnTmuxAttachPty(sessionName, hub.cols, hub.rows);
        attachHubPty(activePtyHubs, sessionName, hub, ptyProcess);

        // PAN-6439: per-PTY throughput logging is opt-in (OVERDECK_PTY_DIAG=1).
        let ptyDiagInterval: ReturnType<typeof setInterval> | undefined;
        if (ptyDiagEnabled()) {
          let ptyChunks = 0;
          let ptyBytes = 0;
          ptyDiagInterval = setInterval(() => {
            if (ptyChunks === 0) return;
            const maxBuf = maxClientBufferedAmount(hub);
            console.log(`[ws-terminal] PTY ${sessionName}: ${ptyChunks} chunks, ${ptyBytes}B in last 5s, ws-buf=${maxBuf}`);
            ptyChunks = 0;
            ptyBytes = 0;
          }, 5000);

          ptyProcess.onData((data) => {
            ptyChunks++;
            ptyBytes += data.length;
          });
        }

        ptyProcess.onExit(({ exitCode }) => {
          console.log(`[ws-terminal] PTY for ${sessionName} exited with code ${exitCode}`);
          if (ptyDiagInterval) clearInterval(ptyDiagInterval);
        });

        for (const input of hub.pendingInput) {
          ptyProcess.write(input);
        }
        hub.pendingInput.length = 0;
      };

      let snapshot: { cols: number; rows: number; data: string };
      try {
        snapshot = await captureFreshSnapshot(sessionName, requestedCols, requestedRows);
      } catch (err) {
        activePtyHubs.delete(sessionName);
        closeTerminal(ws, sessionName, 1008, 'snapshot-failed', err);
        return;
      }
      sendControl(ws, { type: 'snapshot', cols: snapshot.cols, rows: snapshot.rows, data: snapshot.data });
      const readyTimer = armReadyTimeout(hub, ws, sessionName);
      void startLocalPty();

      const handleLocalMessage = (message: string) => {
        const parsed = parseControlMessage(message);
        if (parsed?.type === 'ready') {
          markClientReady(hub, ws, readyTimer);
          return;
        }
        if (parsed?.type === 'resize') {
          if (hub.inputClient !== ws) {
            sendControl(ws, { type: 'size', cols: hub.cols, rows: hub.rows });
            return;
          }
          if (parsed.cols === hub.cols && parsed.rows === hub.rows) return;
          hub.cols = parsed.cols;
          hub.rows = parsed.rows;
          if (ptyProcess) {
            ptyProcess.resize(parsed.cols, parsed.rows);
            Effect.runPromise(resizeWindow(sessionName, parsed.cols, parsed.rows))
              .catch(() => {});
            for (const client of hub.clients) {
              sendControl(client, { type: 'size', cols: parsed.cols, rows: parsed.rows });
            }
            notifyHubSize(hub);
          }
          return;
        }
        if (parsed?.type === 'attach') {
          return;
        }
        if (hub.inputClient !== ws) return;
        if (ptyProcess) {
          ptyProcess.write(message);
        } else {
          hub.pendingInput.push(message);
        }
      };

      messageHandler = handleLocalMessage;
      for (const msg of remainingMessages) {
        handleLocalMessage(msg);
      }

      ws.on('close', () => {
        console.log(`[ws-terminal] WebSocket closed for session: ${sessionName}`);
        const lastClient = removeClientFromHub(activePtyHubs, sessionName, ws);
        if (lastClient) {
          console.log(`[ws-terminal] Last client disconnected for ${sessionName}, tearing down hub`);
        }
      });

      ws.on('error', (err) => {
        console.error(`[ws-terminal] WebSocket error for ${sessionName}:`, err);
        removeClientFromHub(activePtyHubs, sessionName, ws);
      });
    })();
  });

  console.log('[ws-terminal] Raw WebSocket terminal handler installed on /ws/terminal');
}
