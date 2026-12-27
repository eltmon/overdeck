/** PAN-7625: two writes of a process are one second apart. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetNetworkCallsForTests, withDeliberateLane } from '../../network/network-call.js';
import { sleepUntil } from '../burst-pause.js';
import { gitHubNetworkCall } from '../github-door.js';
import { resetWriteTurnsForTests } from '../write-turn.js';

let from: number;
let sent: Array<[string, number]>;
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const send = (name: string, options: object = {}, takes = 0) => gitHubNetworkCall({ caller: 'review', write: true, ...options }, async () => {
  sent.push([name, Date.now() - from]); // wall-clock-ok: the clock is fake
  await sleepUntil(Date.now() + takes);
  return name;
});

beforeEach(() => {
  vi.useFakeTimers();
  from = Date.now();
  sent = [];
  resetNetworkCallsForTests();
  resetWriteTurnsForTests();
});
afterEach(() => { vi.useRealTimers(); });

describe('the turn of a write (PAN-7625)', () => {
  it('comes one second after the last write was sent, however long that one takes, and a read does not wait', async () => {
    const all = Promise.all([send('a', {}, 2_500), send('b'), send('c'), send('read', { write: false })]);
    await pass(5_000);
    await all;
    expect(Object.fromEntries(sent)).toEqual({ a: 0, read: 0, b: 1_000, c: 2_000 });
  });

  it('comes at once when the last write is a second ago', async () => {
    void send('a');
    await pass(1_200);
    void send('b');
    await pass(0);
    expect(sent).toEqual([['a', 0], ['b', 1_200]]);
  });

  it('is one second at most, also after the clock was set back', async () => {
    void send('a');
    await pass(0);
    vi.setSystemTime(from - 3_600_000);
    from -= 3_600_000;
    void send('b');
    await pass(1_000);
    expect(sent).toEqual([['a', 0], ['b', 1_000]]);
  });

  it('goes first to what a person asked for', async () => {
    void send('a');
    void send('b');
    void send('c');
    void withDeliberateLane(() => send('asked'));
    await pass(5_000);
    expect(sent.map(([name]) => name)).toEqual(['a', 'asked', 'b', 'c']);
  });

  it('is counted from the moment a write is really sent, also when it had to wait for its slot', async () => {
    const finish: Array<() => void> = [];
    for (let slot = 0; slot < 4; slot += 1) void gitHubNetworkCall({ caller: 'review', write: false }, () => new Promise<void>((resolve) => { finish.push(resolve); }));
    void send('a');
    void send('b');
    await pass(5_000);
    expect(sent).toEqual([]);
    for (const end of finish) end();
    await pass(2_000);
    expect(sent).toEqual([['a', 5_000], ['b', 6_000]]);
  });

  it('is free again when the caller of a waiting write left, or a write failed', async () => {
    const left = new AbortController();
    const failed = gitHubNetworkCall({ caller: 'review', write: true }, async () => { throw new Error('HTTP 500'); }).catch(() => 'failed');
    const gone = send('gone', { signal: left.signal }).catch(() => 'left');
    void send('b');
    const queued = new AbortController();
    const goneToo = send('gone too', { signal: queued.signal }).catch(() => 'left');
    left.abort();
    queued.abort();
    await pass(3_000);
    expect([await failed, await gone, await goneToo]).toEqual(['failed', 'left', 'left']);
    expect(sent).toEqual([['b', 1_000]]);
  });

  it('is one for a write inside another one', async () => {
    void gitHubNetworkCall({ caller: 'merge', write: true }, () => send('inner'));
    void send('b');
    await pass(3_000);
    expect(sent).toEqual([['inner', 0], ['b', 1_000]]);
  });
});
