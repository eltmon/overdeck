/**
 * A bounded, three-part tmux `has-session` for the liveness oracle's legacy
 * tmux check on a Herdr host (review of #4018, L2).
 *
 * `sessionExists` folds every failure into false, so a tmux probe that errored
 * read as "no session" and a live legacy agent could be confirmed dead. And
 * `tmuxExecAsync` sets no timeout, so a hung tmux server (still up for
 * conversations until PAN-3921) stalled every `isAlive` call Herdr answered
 * `absent`. This answers `exists`, `missing`, or `error`, and a probe that
 * does not answer in time is `error`.
 */

import { classifyHasSessionFailure, type HasSessionQueryOptions, type TmuxSessionAnswer } from '../tmux-session-answer.js';
import { exactSession, tmuxExecAsync } from '../tmux.js';

export { classifyHasSessionFailure };
export type { HasSessionQueryOptions, TmuxSessionAnswer };

/** How long the legacy tmux check may take before it counts as "could not answer". */
export const LEGACY_TMUX_PROBE_TIMEOUT_MS = 2_000;

/** `has-session` with a timeout; never throws. */
export async function queryTmuxSession(
  agentId: string,
  timeoutMs: number = LEGACY_TMUX_PROBE_TIMEOUT_MS,
  options: HasSessionQueryOptions = {},
): Promise<TmuxSessionAnswer> {
  try {
    await tmuxExecAsync(['has-session', '-t', exactSession(agentId)], {
      encoding: 'utf-8',
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
    });
    return 'exists';
  } catch (cause) {
    return classifyHasSessionFailure(cause, options);
  }
}
