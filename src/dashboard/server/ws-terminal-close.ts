/**
 * The one way the server closes a terminal WebSocket (PAN-7454). It logs why,
 * so a terminal that stays empty can be explained from the server log. The
 * planned restart (`broadcastServerRestarting`) closes every client at once
 * and does not come through here.
 */
import { WebSocket } from 'ws';

/** The terminal is refused and the reason says why: the page shows it and stops (PAN-8546). */
export const TERMINAL_REFUSED_CLOSE_CODE = 4403;

/** Herdr did not answer: the client keeps retrying and names the backend (PAN-7053). */
export const BACKEND_DOWN_CLOSE_CODE = 4504;

/**
 * Close a terminal client and log one line with the session, code and reason.
 *
 * `reason` is a short fixed word the page may act on: `ws` throws when a close
 * reason is longer than 123 bytes. Error texts go into `detail`, which is only
 * logged. A client that is already closing gets no second close and no line.
 */
export function closeTerminal(ws: WebSocket, sessionName: string, code: number, reason: string, detail?: unknown): void {
  if (ws.readyState !== WebSocket.OPEN) return;
  console.log(`[ws-terminal] Closing terminal for ${sessionName}: ${code} ${reason}${detail === undefined ? '' : ` (${detail})`}`);
  ws.close(code, reason);
}
