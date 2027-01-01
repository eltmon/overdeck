/**
 * A process-wide snapshot of the tmux session names on the managed socket
 * (PAN-5812 FR-6).
 *
 * On a Herdr host tmux holds only legacy sessions, yet liveness and pane
 * detection used to ask tmux once per conversation or agent (`has-session`,
 * `capture-pane`). One `list-sessions` per 5 s window now answers every such
 * membership question, and concurrent callers share one in-flight read.
 *
 * PAN-5972: a poller that needs only names asks here, not the runtime census,
 * which starts `ps` and `list-panes` for its answer. `readTmuxSessions` also
 * says whether tmux answered, by the census's rule: no server is no answer.
 *
 * A census another poller took in the same window answers too: every session has a pane, so its panes name them all.
 *
 * - tmux not installed (`resolveHostTool('tmux') === null`) ⇒ empty set, no spawn.
 * - No tmux server running ⇒ empty set, stored for the window like a success.
 * - Any other failure ⇒ empty set for this call only, never stored, so the
 *   next caller asks tmux again.
 *
 * Async only: the dashboard server calls this.
 */
import { noteHostToolSpawnFailed, resolveHostTool } from './host-tools.js';
import { getRuntimeCensusSnapshot } from './runtime-census.js';
import { BOUNDED_TMUX_CHILD } from './tmux-managed-server.js';
import { tmuxExecAsync } from './tmux.js';

export const TMUX_SESSION_SNAPSHOT_TTL_MS = 5_000;
const NO_SERVER = /no server running|error connecting to/;

export interface TmuxSessions {
  /** False when tmux is not installed, has no server, or failed: `names` is then empty and says nothing about any session. */
  available: boolean;
  names: ReadonlySet<string>;
  /** Set when tmux is there but this read got no answer (PAN-8358); that result is never stored. */
  failed?: true;
}

const UNAVAILABLE: TmuxSessions = { available: false, names: new Set<string>() };

let stored: { at: number; sessions: TmuxSessions } | null = null;
let inFlight: Promise<TmuxSessions> | null = null;

function stderrOf(error: unknown): string {
  if (error && typeof error === 'object') {
    const stderr = (error as { stderr?: unknown }).stderr;
    if (typeof stderr === 'string') return stderr;
    if (Buffer.isBuffer(stderr)) return stderr.toString('utf8');
  }
  return '';
}

async function readSnapshot(): Promise<TmuxSessions> {
  try {
    const { stdout } = await tmuxExecAsync(['list-sessions', '-F', '#{session_name}'], { encoding: 'utf-8', ...BOUNDED_TMUX_CHILD });
    const names = new Set(String(stdout).split('\n').map((line) => line.trim()).filter(Boolean));
    const sessions = { available: true, names };
    stored = { at: Date.now(), sessions };
    return sessions;
  } catch (error) {
    if (NO_SERVER.test(stderrOf(error))) {
      stored = { at: Date.now(), sessions: UNAVAILABLE };
      return UNAVAILABLE;
    }
    noteHostToolSpawnFailed('tmux', error);
    return { ...UNAVAILABLE, failed: true };
  }
}

/** The tmux sessions on the managed socket, at most 5 s old; one `list-sessions` per window (PAN-5812). */
export async function readTmuxSessions(): Promise<TmuxSessions> {
  if (resolveHostTool('tmux') === null) return UNAVAILABLE;
  if (stored && Date.now() - stored.at < TMUX_SESSION_SNAPSHOT_TTL_MS) return stored.sessions;
  const census = getRuntimeCensusSnapshot();
  if (census?.tmuxAvailable && !census.stale && Date.now() - census.sampledAt < TMUX_SESSION_SNAPSHOT_TTL_MS) {
    return { available: true, names: census.sessionNames };
  }
  if (inFlight) return inFlight;
  inFlight = readSnapshot().finally(() => {
    inFlight = null;
  });
  return inFlight;
}

export function __resetTmuxSessionSnapshotForTests(): void {
  stored = null;
  inFlight = null;
}
