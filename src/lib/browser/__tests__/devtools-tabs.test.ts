import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createDevToolsTabs, DEVTOOLS_PENDING_INSPECT_MS, inspectSink, setDevToolsInspectSink } from '../devtools-tabs.js';

// PAN-6049 WI-3: the per-tab DevTools registry.

const relay = () => ({ inspect: vi.fn(), close: vi.fn(async () => undefined) });

function setup() {
  const releases: Array<ReturnType<typeof vi.fn>> = [];
  const protect = vi.fn(async () => {
    const done = vi.fn();
    releases.push(done);
    return done;
  });
  const tabs = createDevToolsTabs({ now: () => Date.now(), protect });
  return { tabs, protect, releases };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('createDevToolsTabs', () => {
  it("returns 'limit' for a fifth socket on one tab", () => {
    const { tabs } = setup();
    for (let i = 0; i < 4; i += 1) expect(typeof tabs.attach('a', relay())).toBe('function');
    expect(tabs.attach('a', relay())).toBe('limit');
    expect(tabs.count('a')).toBe(4);
    expect(typeof tabs.attach('b', relay())).toBe('function');
  });

  it('takes the protect hold once for two sockets and releases it once after both detach', async () => {
    const { tabs, protect, releases } = setup();
    const first = tabs.attach('a', relay());
    const second = tabs.attach('a', relay());
    if (first === 'limit' || second === 'limit') throw new Error('unexpected limit');
    await vi.advanceTimersByTimeAsync(0);
    expect(protect).toHaveBeenCalledTimes(1);
    expect(protect).toHaveBeenCalledWith('a');
    first();
    first();
    await vi.advanceTimersByTimeAsync(0);
    expect(releases[0]).not.toHaveBeenCalled();
    second();
    await vi.advanceTimersByTimeAsync(0);
    expect(releases[0]).toHaveBeenCalledTimes(1);
    expect(tabs.count('a')).toBe(0);
  });

  it('delivers a pending Inspect to a socket that attaches within 10 s, not after', async () => {
    const { tabs } = setup();
    tabs.requestInspect('a', 7);
    await vi.advanceTimersByTimeAsync(DEVTOOLS_PENDING_INSPECT_MS - 1);
    const soon = relay();
    tabs.attach('a', soon);
    expect(soon.inspect).toHaveBeenCalledWith(7);

    tabs.requestInspect('b', 9);
    await vi.advanceTimersByTimeAsync(DEVTOOLS_PENDING_INSPECT_MS);
    const late = relay();
    tabs.attach('b', late);
    expect(late.inspect).not.toHaveBeenCalled();
  });

  it('inspects on every socket of the tab', () => {
    const { tabs } = setup();
    const one = relay();
    const two = relay();
    const other = relay();
    tabs.attach('a', one);
    tabs.attach('a', two);
    tabs.attach('b', other);
    tabs.requestInspect('a', 5);
    expect(one.inspect).toHaveBeenCalledWith(5);
    expect(two.inspect).toHaveBeenCalledWith(5);
    expect(other.inspect).not.toHaveBeenCalled();
  });

  it("closeTab closes only that tab's relays and drops its pending Inspect", async () => {
    const { tabs, releases } = setup();
    const a1 = relay();
    const a2 = relay();
    const b = relay();
    tabs.attach('a', a1);
    tabs.attach('a', a2);
    tabs.attach('b', b);
    tabs.requestInspect('a', 1);
    tabs.closeTab('a');
    await vi.advanceTimersByTimeAsync(0);
    expect(a1.close).toHaveBeenCalledTimes(1);
    expect(a2.close).toHaveBeenCalledTimes(1);
    expect(b.close).not.toHaveBeenCalled();
    expect(releases[0]).toHaveBeenCalledTimes(1);
    expect(tabs.count('a')).toBe(0);
    const later = relay();
    tabs.attach('a', later);
    expect(later.inspect).not.toHaveBeenCalled();
  });
});

describe('inspectSink', () => {
  it('is a no-op until a sink is registered, then forwards', () => {
    inspectSink('a', 1);
    const fn = vi.fn();
    setDevToolsInspectSink(fn);
    inspectSink('a', 2);
    expect(fn).toHaveBeenCalledWith('a', 2);
  });
});
