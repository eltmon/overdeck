/** PAN-7159: child processes start a few per event-loop turn, in order, and never get stuck. */
import { describe, expect, it, vi } from 'vitest';

import { SPAWNS_PER_TURN, spawnTurn } from '../spawn-pacer.js';

const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('spawnTurn', () => {
  it('starts a few per turn, in order, and lets other work run in between', async () => {
    await turn();
    await turn();
    const events: string[] = [];
    const total = SPAWNS_PER_TURN * 3 + 1;
    const all = Promise.all(Array.from({ length: total }, (_, i) => spawnTurn().then(() => events.push(`start ${i}`))));
    let turns = 0;
    const perTurn: number[] = [];
    while (events.length < total && turns < 50) {
      const before = events.length;
      await turn();
      perTurn.push(events.length - before);
      turns += 1;
    }
    await all;
    expect(events).toEqual(Array.from({ length: total }, (_, i) => `start ${i}`));
    expect(Math.max(...perTurn)).toBeLessThanOrEqual(SPAWNS_PER_TURN * 2);
    expect(turns).toBeGreaterThanOrEqual(3);
  });

  it('starts at once when nothing else started in this turn', async () => {
    await turn();
    await turn();
    let started = false;
    void spawnTurn().then(() => { started = true; });
    await Promise.resolve();
    expect(started).toBe(true);
  });

  it('works under fake timers', async () => {
    vi.useFakeTimers();
    try {
      await Promise.all(Array.from({ length: SPAWNS_PER_TURN * 2 + 1 }, () => spawnTurn()));
    } finally {
      vi.useRealTimers();
    }
  });
});
