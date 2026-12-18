/**
 * The playback clock: a pure function from wall time to history time (D4).
 * Nothing here reads a clock; mount.ts passes the elapsed wall milliseconds.
 */

export const SECONDS_PER_DAY = 86_400;

export interface PlaybackState {
  /** Current history time, epoch seconds. */
  t: number;
  /** Speed multiplier; 1 is the default rate. */
  speed: number;
  playing: boolean;
}

export interface PlaybackOptions {
  /** Wall seconds per history day at speed 1 (default player setting 0.3). */
  secondsPerDay: number;
  /** Gap skip threshold in wall seconds at the current rate (default 0.3). */
  skipAfterWallSeconds?: number;
  /** History never advances past this time. */
  endT: number;
}

/** History seconds per wall second at `speed`. */
export function playbackRate(secondsPerDay: number, speed: number): number {
  return (SECONDS_PER_DAY / secondsPerDay) * speed;
}

/**
 * Advances history time by `dtMs` wall milliseconds.
 *
 * Gap skip: when the next event is more than `skipAfterWallSeconds` of wall
 * time away at the current rate, history jumps to 0.05 wall seconds before
 * it, so quiet stretches take no screen time. The result never exceeds endT.
 */
export function advance(state: PlaybackState, dtMs: number, nextEventT: number, options: PlaybackOptions): number {
  if (!state.playing) return Math.min(state.t, options.endT);
  const { secondsPerDay, skipAfterWallSeconds = 0.3, endT } = options;
  const rate = playbackRate(secondsPerDay, state.speed);
  let t: number;
  if (Number.isFinite(nextEventT) && nextEventT - state.t > skipAfterWallSeconds * rate) {
    t = nextEventT - 0.05 * rate;
  } else {
    t = state.t + (dtMs / 1000) * rate;
  }
  return Math.min(t, endT);
}
