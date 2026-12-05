import { describe, expect, it, vi } from 'vitest';

import { AWAKE_CLOCK_HEARTBEAT_MS, AWAKE_CLOCK_IDLE_MS, createAwakeClock } from '../awake-clock.js';

const MIN = 60_000;
const HOUR = 60 * MIN;

/** Manual clocks: `wall` and `monotonic` move only when the test moves them. */
function manualSources() {
  const state = { wall: 1_000_000, monotonic: 5_000 };
  const beats: Array<() => void> = [];
  const onWake = vi.fn();
  return {
    state,
    onWake,
    runBeat: () => beats.shift()?.(),
    sources: {
      wallNow: () => state.wall,
      monotonicNow: () => state.monotonic,
      after: (beat: () => void) => {
        beats.push(beat);
      },
      onWake,
    },
  };
}

describe('awake clock (PAN-6037)', () => {
  it('stands still across a sleep a sleep-counting monotonic clock shows', async () => {
    const { state, sources, runBeat, onWake } = manualSources();
    const clock = createAwakeClock(sources);
    clock.now();
    state.wall += AWAKE_CLOCK_HEARTBEAT_MS;
    state.monotonic += AWAKE_CLOCK_HEARTBEAT_MS;
    runBeat();
    const before = clock.now();
    state.wall += 3 * HOUR;
    state.monotonic += 3 * HOUR;
    runBeat();
    const after = clock.now();
    expect(after - before).toBeLessThan(MIN);
    await Promise.resolve();
    expect(onWake).toHaveBeenCalledTimes(1);
  });

  it('stands still across a sleep only the wall clock shows (Linux CLOCK_MONOTONIC)', async () => {
    const { state, sources, runBeat, onWake } = manualSources();
    const clock = createAwakeClock(sources);
    clock.now();
    state.wall += AWAKE_CLOCK_HEARTBEAT_MS;
    state.monotonic += AWAKE_CLOCK_HEARTBEAT_MS;
    runBeat();
    const before = clock.now();
    state.wall += 3 * HOUR;
    state.monotonic += AWAKE_CLOCK_HEARTBEAT_MS;
    runBeat();
    expect(clock.now() - before).toBeLessThan(MIN);
    await Promise.resolve();
    expect(onWake).toHaveBeenCalledTimes(1);
  });

  it('advances with awake time and reports no wake while the heartbeat keeps up', async () => {
    const { state, sources, runBeat, onWake } = manualSources();
    const clock = createAwakeClock(sources);
    const start = clock.now();
    for (let beat = 0; beat < 3; beat++) {
      state.wall += AWAKE_CLOCK_HEARTBEAT_MS;
      state.monotonic += AWAKE_CLOCK_HEARTBEAT_MS;
      runBeat();
    }
    expect(clock.now() - start).toBe(3 * AWAKE_CLOCK_HEARTBEAT_MS);
    await Promise.resolve();
    expect(onWake).not.toHaveBeenCalled();
  });

  it('notices a wall-clock sleep after its heartbeat stopped for idleness (Linux CLOCK_MONOTONIC)', async () => {
    const { state, sources, runBeat, onWake } = manualSources();
    const clock = createAwakeClock(sources);
    const start = clock.now();
    // No reads for the idle period: the heartbeat runs until it sees it is idle, then stops.
    let ran = 0;
    for (let elapsed = 0; elapsed <= AWAKE_CLOCK_IDLE_MS; elapsed += AWAKE_CLOCK_HEARTBEAT_MS) {
      state.wall += AWAKE_CLOCK_HEARTBEAT_MS;
      state.monotonic += AWAKE_CLOCK_HEARTBEAT_MS;
      ran += AWAKE_CLOCK_HEARTBEAT_MS;
      runBeat();
    }
    // The machine sleeps 3 h while nothing reads the clock; the monotonic clock does not count it.
    state.wall += 3 * HOUR;
    expect(clock.now() - start).toBe(ran);
    await Promise.resolve();
    expect(onWake).toHaveBeenCalledTimes(1);
  });
});
