/**
 * PAN-7625: what a call does while GitHub has asked for a pause because requests came too fast.
 *
 * A look that nobody waits for is not sent; it comes at its next turn. Every other call waits, once and at most
 * `BURST_WAIT_MAX_MS`, and is then sent. The door (`github-door.ts`) decides which one a call is, and waits here before the
 * call takes a turn and before its time limit starts.
 *
 * What cannot wait that long is not sent, and the error says until when. Its message holds the words "rate limit":
 * a merge is tried again because of them (`merge-refusal.ts`), and a verdict is saved and recorded later (`forge-transient.ts`).
 */
import { waitingCallsGoOnAt, type GitHubQuotaBucket, type GitHubQuotaFamily, type GitHubQuotaPool } from '@overdeck/contracts';

import { activeBurstPauses, GitHubQuotaPausedError, GitHubRateLimitedError, type PauseRecord } from './pause-gate.js';

/** Which of GitHub's limits a call counts against. */
export interface CallLimit { pool: GitHubQuotaPool; bucket: GitHubQuotaBucket; family?: GitHubQuotaFamily }

export const BURST_WAIT_MAX_MS = 60_000;
/** Calls that waited for the same moment start this far apart. */
export const BETWEEN_RELEASED_MS = 250;

/** What one call has used of its patience, over all its tries. */
export interface Patience {
  /** When it started to wait, by `performance.now()`: a clock that is set back does not give it more time (PAN-7636). */
  waitingSince?: number;
  /** GitHub refused it with this pause, and it is sent once more. Kept here too, because the pause file may not have been written. */
  refused?: PauseRecord;
}

let nextRelease = 0;
const listeners = new Set<() => void>();

/** Told when a call of this process starts to wait. */
export function onBurstWait(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** A timer can end a moment early. */
const EARLY_MS = 20;

/** Resolves at `at` (epoch ms), or rejects when the caller leaves. A clock that is set back meanwhile does not make it longer. */
export async function sleepUntil(at: number, signal?: AbortSignal | null): Promise<void> {
  for (let left = at - Date.now(), first = true; left > 0 && (first || left <= EARLY_MS); left = at - Date.now(), first = false) {
    signal?.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => { clearTimeout(timer); reject(signal!.reason); };
      const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, left);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
}

/** How a burst pause treats a call. */
export interface PauseManners {
  /** Not a look: a guessed pause holds it for one minute only, see `waitingCallsGoOnAt`. */
  important: boolean;
  /** It waits for the end of what holds it. An important call can also want to know of the pause, and not wait. */
  waits: boolean;
}

/** The pause that holds a call the longest now. More than one can apply, and a guess whose minute is over holds only looks. */
export function stoppedBy(limit: CallLimit, important: boolean, refused?: PauseRecord): PauseRecord | undefined {
  const endOf = (pause: PauseRecord) => (important ? waitingCallsGoOnAt(pause) : Date.parse(pause.until));
  return [...activeBurstPauses(limit.pool, limit.bucket, limit.family), ...(refused ? [refused] : [])]
    .filter((pause) => endOf(pause) > Date.now())
    .sort((a, b) => endOf(b) - endOf(a))[0];
}

/** Returns when the call may be sent. Throws `GitHubQuotaPausedError` for a call that does not wait, or would have to wait too long. */
export async function passBurstPause(limit: CallLimit, { important, waits }: PauseManners, patience: Patience, signal?: AbortSignal | null): Promise<void> {
  const stopping = () => stoppedBy(limit, important, patience.refused);
  for (let pause = stopping(); pause; pause = stopping()) {
    const goOnAt = waitingCallsGoOnAt(pause);
    // The pause can grow while the call waits; its patience does not.
    const left = BURST_WAIT_MAX_MS - (performance.now() - (patience.waitingSince ?? performance.now()));
    if (!waits || goOnAt - Date.now() > left) throw new GitHubQuotaPausedError(pause);
    if (patience.waitingSince === undefined) {
      patience.waitingSince = performance.now();
      // On stderr, so that a `pan` command that waits does not look stuck.
      console.warn(`[github-quota] ${new GitHubQuotaPausedError(pause).message}; waiting`);
      for (const listener of listeners) listener();
    }
    await sleepUntil(goOnAt, signal);
    // More than the longest wait ahead: the clock was set back.
    const release = nextRelease - Date.now() > BURST_WAIT_MAX_MS ? Date.now() : Math.max(Date.now(), nextRelease);
    nextRelease = release + BETWEEN_RELEASED_MS;
    await sleepUntil(release, signal);
  }
}

/** Whether a call that GitHub refused is sent once more. A refused request changed nothing. One that has waited already is not. */
export function goesOnceMore(error: unknown, waits: boolean, patience: Patience): boolean {
  if (!waits || patience.refused || patience.waitingSince !== undefined) return false;
  if (!(error instanceof GitHubRateLimitedError) || error.kind !== 'secondary') return false;
  patience.refused = error.pause;
  return true;
}

export function resetBurstPauseForTests(): void {
  nextRelease = 0;
  listeners.clear();
}
