/**
 * What a terminal says and does when its WebSocket closes (PAN-7454).
 *
 * The close code and reason are the server's answer (`ws-terminal.ts`). An
 * answer is never a lost connection, so only a close without one reads
 * "reconnecting". "Ended" needs proof: this terminal showed output before.
 */
export type TerminalConnectionStatus =
  | 'connected'
  /** No answer from the server; the terminal keeps retrying. */
  | 'reconnecting'
  | 'restarting'
  /** Herdr did not answer; the terminal keeps retrying (PAN-7053). */
  | 'backend-down'
  /** The server says the session stopped or is not there; a respawn may still bring it back. */
  | 'checking'
  /** The session is gone after it showed output here; nothing retries. */
  | 'ended'
  /** The server knows no such session, and it never showed output here; nothing retries. */
  | 'not-found'
  /** The name is an old terminal handle that nothing carries any more; nothing retries. */
  | 'stale'
  /** The server refused this terminal and said why; nothing retries (PAN-8546). */
  | 'refused'
  | 'failed';

const SESSION_ENDED_CLOSE_CODE = 1000;
const REFUSED_CLOSE_CODE = 4403;
const SESSION_NOT_FOUND_CLOSE_CODE = 4404;
const SERVER_RESTARTING_CLOSE_CODE = 4503;
const BACKEND_DOWN_CLOSE_CODE = 4504;
const STALE_TERMINAL_HANDLE_REASON = 'stale-terminal-handle';

export interface TerminalClose {
  code: number;
  reason: string;
  /** This terminal has shown output of this session. */
  outputShown: boolean;
  /** The one retry after a 4404 has been used (PAN-3921). */
  notFoundRetried: boolean;
}

export interface TerminalCloseDecision {
  status: TerminalConnectionStatus;
  /** `retry-once`: the single retry of a 4404. `retry`: the patient reconnect policy. */
  next: 'retry-once' | 'retry' | 'stop';
}

export function decideTerminalClose({ code, reason, outputShown, notFoundRetried }: TerminalClose): TerminalCloseDecision {
  switch (code) {
    case REFUSED_CLOSE_CODE: return { status: 'refused', next: 'stop' };
    case SESSION_NOT_FOUND_CLOSE_CODE:
      if (reason === STALE_TERMINAL_HANDLE_REASON) return { status: 'stale', next: 'stop' };
      if (!notFoundRetried) return { status: 'checking', next: 'retry-once' };
      return { status: outputShown ? 'ended' : 'not-found', next: 'stop' };
    case SESSION_ENDED_CLOSE_CODE: return { status: 'checking', next: 'retry' };
    case SERVER_RESTARTING_CLOSE_CODE: return { status: 'restarting', next: 'retry' };
    case BACKEND_DOWN_CLOSE_CODE: return { status: 'backend-down', next: 'retry' };
    default: return { status: 'reconnecting', next: 'retry' };
  }
}
