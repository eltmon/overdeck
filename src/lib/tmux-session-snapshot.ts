/**
 * A process-wide snapshot of the tmux session names on the managed socket
 * (PAN-5812 FR-6).
 *
 * On a Herdr host tmux holds only legacy sessions, yet liveness and pane
 * detection used to ask tmux once per conversation or agent (`has-session`,
 * `capture-pane`). One `list-sessions` per 2 s window now answers every such
 * membership question, and concurrent callers share one in-flight read.
 *
 * - tmux not installed (`resolveHostTool('tmux') === null`) ⇒ empty set, no spawn.
 * - No tmux server running ⇒ empty set, stored for the window like a success.
 * - Any other failure ⇒ empty set for this call only, never stored, so the
 *   next caller asks tmux again.
 *
 * Async only: the dashboard server calls this.
 */
import { noteHostToolSpawnFailed, resolveHostTool } from './host-tools.js';
import { tmuxExecAsync } from './tmux.js';

const SNAPSHOT_TTL_MS = 2_000;
const NO_SERVER = /no server running|error connecting to/;

const EMPTY: ReadonlySet<string> = new Set<string>();

let stored: { at: number; names: ReadonlySet<string> } | null = null;
let inFlight: Promise<ReadonlySet<string>> | null = null;

function stderrOf(error: unknown): string {
  if (error && typeof error === 'object') {
    const stderr = (error as { stderr?: unknown }).stderr;
    if (typeof stderr === 'string') return stderr;
    if (Buffer.isBuffer(stderr)) return stderr.toString('utf8');
  }
  return '';
}

async function readSnapshot(): Promise<ReadonlySet<string>> {
  try {
    const { stdout } = await tmuxExecAsync(['list-sessions', '-F', '#{session_name}'], { encoding: 'utf-8' });
    const names = new Set(String(stdout).split('\n').map((line) => line.trim()).filter(Boolean));
    stored = { at: Date.now(), names };
    return names;
  } catch (error) {
    if (NO_SERVER.test(stderrOf(error))) {
      stored = { at: Date.now(), names: EMPTY };
      return EMPTY;
    }
    noteHostToolSpawnFailed('tmux', error);
    return EMPTY;
  }
}

/** Names of the tmux sessions on the managed socket, at most 2 s old; one `list-sessions` per window (PAN-5812). */
export async function tmuxSessionNameSnapshot(): Promise<ReadonlySet<string>> {
  if (resolveHostTool('tmux') === null) return EMPTY;
  if (stored && Date.now() - stored.at < SNAPSHOT_TTL_MS) return stored.names;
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
