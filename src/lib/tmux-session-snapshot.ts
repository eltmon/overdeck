/**
 * The tmux session names alone, for a caller to whom "no answer" and "no session" are the same (PAN-5812).
 * The shared read and its rules are in `tmux-sessions.ts`.
 */
import { readTmuxSessions } from './tmux-sessions.js';

export { __resetTmuxSessionSnapshotForTests } from './tmux-sessions.js';

/** Names of the tmux sessions on the managed socket, at most 5 s old; empty when tmux gives no answer. */
export async function tmuxSessionNameSnapshot(): Promise<ReadonlySet<string>> {
  return (await readTmuxSessions()).names;
}
