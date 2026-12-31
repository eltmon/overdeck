/** PAN-8376: work with one key runs one at a time, in the order in which it asked. */
import { describe, expect, it } from 'vitest';

import { createKeyedTurns } from '../keyed-turns.js';

/** Work that the test holds: it writes its name when it starts, and ends on `release` or `fail`. */
function held(order: string[], name: string) {
  let release!: () => void;
  let fail!: (error: Error) => void;
  const end = new Promise<void>((resolve, reject) => { release = resolve; fail = reject; });
  return { release, fail, work: async () => { order.push(name); await end; return name; } };
}

describe('createKeyedTurns', () => {
  it('runs the work of one key one at a time, in order', async () => {
    const turns = createKeyedTurns();
    const order: string[] = [];
    const first = held(order, 'first');
    const second = held(order, 'second');
    const one = turns.run('a', first.work);
    const two = turns.run('a', second.work);
    second.release();
    await Promise.resolve();
    expect(order).toEqual(['first']);
    first.release();
    expect(await Promise.all([one, two])).toEqual(['first', 'second']);
    expect(order).toEqual(['first', 'second']);
  });

  it('runs the next work after one that failed, and gives that error to its caller only', async () => {
    const turns = createKeyedTurns();
    const order: string[] = [];
    const first = held(order, 'first');
    const second = held(order, 'second');
    const one = turns.run('a', first.work);
    const two = turns.run('a', second.work);
    first.fail(new Error('no terminal'));
    second.release();
    await expect(one).rejects.toThrow('no terminal');
    expect(await two).toBe('second');
  });

  it('does not let two keys wait for each other', async () => {
    const turns = createKeyedTurns();
    const order: string[] = [];
    const first = held(order, 'first');
    const other = held(order, 'other');
    const one = turns.run('a', first.work);
    other.release();
    expect(await turns.run('b', other.work)).toBe('other');
    first.release();
    await one;
  });

  it('keeps a later turn behind the one that runs when a turn between them was given back early', async () => {
    const turns = createKeyedTurns();
    const running = turns.take('a');
    turns.take('a').done();
    const later = turns.take('a');
    let ready = false;
    void later.ready.then(() => { ready = true; });
    // A macrotask later, every settled promise has run its callbacks.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(ready).toBe(false);
    running.done();
    await later.ready;
  });
});
