/** PAN-7159: child processes start a few per event-loop turn, in order, and never get stuck. */
import { describe, expect, it, vi } from 'vitest';

import { SPAWNS_PER_TURN, spawnTurn } from '../spawn-pacer.js';

const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('spawnTurn', () => {
  it('starts a few per turn, in order, and lets other work run in between', async () => {
    await turn();
    await turn();
    let turnNumber = 0;
    let counting = true;
    const count = (): void => {
      turnNumber += 1;
      if (counting) setImmediate(count);
    };
    setImmediate(count);

    const total = SPAWNS_PER_TURN * 3 + 1;
    const started: Array<{ start: number; turn: number }> = [];
    await Promise.all(Array.from({ length: total }, (_, start) =>
      spawnTurn().then(() => started.push({ start, turn: turnNumber }))));
    counting = false;

    expect(started.map(({ start }) => start)).toEqual(Array.from({ length: total }, (_, i) => i));
    const perTurn = new Map<number, number>();
    for (const { turn: at } of started) perTurn.set(at, (perTurn.get(at) ?? 0) + 1);
    expect([...perTurn.values()]).toEqual([SPAWNS_PER_TURN, SPAWNS_PER_TURN, SPAWNS_PER_TURN, 1]);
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
