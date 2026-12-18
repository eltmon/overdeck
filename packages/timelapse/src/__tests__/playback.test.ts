import { describe, expect, it } from 'vitest';
import { advance, playbackRate } from '../core/playback.js';

const SPD = 0.3;
const rate = playbackRate(SPD, 1); // 288,000 history seconds per wall second
const endT = 10_000_000;

describe('advance', () => {
  it('moves t by dt * rate when the next event is close', () => {
    const next = 1_000 + 0.2 * rate; // 0.2 wall seconds away: under the 0.3 s threshold
    expect(advance({ t: 1_000, speed: 1, playing: true }, 16, next, { secondsPerDay: SPD, endT })).toBeCloseTo(1_000 + 0.016 * rate, 6);
  });

  it('skips a gap longer than 0.3 wall seconds to 0.05 wall seconds before the next event', () => {
    const next = 1_000 + 0.31 * rate;
    expect(advance({ t: 1_000, speed: 1, playing: true }, 16, next, { secondsPerDay: SPD, endT })).toBe(next - 0.05 * rate);
  });

  it('does not skip at exactly the threshold', () => {
    const next = 1_000 + 0.3 * rate;
    expect(advance({ t: 1_000, speed: 1, playing: true }, 16, next, { secondsPerDay: SPD, endT })).toBeCloseTo(1_000 + 0.016 * rate, 6);
  });

  it('scales the rate and the skip threshold with speed', () => {
    const fast = playbackRate(SPD, 4);
    const next = 1_000 + 0.31 * rate; // a skip at 1x, but only 0.0775 s away at 4x
    expect(advance({ t: 1_000, speed: 4, playing: true }, 10, next, { secondsPerDay: SPD, endT })).toBeCloseTo(1_000 + 0.01 * fast, 6);
  });

  it('never returns more than endT', () => {
    expect(advance({ t: endT - 1, speed: 4, playing: true }, 1_000, Number.POSITIVE_INFINITY, { secondsPerDay: SPD, endT })).toBe(endT);
    expect(advance({ t: endT - 10, speed: 1, playing: true }, 16, endT + 0.31 * rate, { secondsPerDay: SPD, endT })).toBe(endT);
  });

  it('holds t while paused', () => {
    expect(advance({ t: 1_000, speed: 1, playing: false }, 500, 2_000, { secondsPerDay: SPD, endT })).toBe(1_000);
  });
});
