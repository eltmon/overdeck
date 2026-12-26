import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { hostReachability, onHostReachabilityChange, resetBreakersForTests } from '../breaker.js';
import { defaultGatewaysFromProcRoute, detectLowDataLink, refreshDataMode, resetDataModeForTests, setDataModeState, startDataModeWatch } from '../data-mode.js';
import { isConnectionFailure } from '../failure.js';
import { currentNetworkLane, networkCall, NetworkPausedError, networkLoad, resetNetworkCallsForTests, setDefaultNetworkLane, withNetworkLane, type NetworkLane } from '../network-call.js';

const HOST = 'api.github.com';
const down = () => Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
const call = (lane: NetworkLane, run: () => Promise<unknown> = async () => 'ok') => networkCall({ host: HOST, lane }, run);
const settle = () => vi.advanceTimersByTimeAsync(0);

function gate() {
  const started: string[] = [];
  const open: Array<() => void> = [];
  const run = (name: string) => () => new Promise<string>((resolve) => {
    started.push(name);
    open.push(() => resolve(name));
  });
  return { started, open, run };
}

beforeEach(() => {
  vi.useFakeTimers({ now: 1_000_000 });
  resetBreakersForTests(() => 0.5);
  resetDataModeForTests();
  resetNetworkCallsForTests();
});
afterEach(() => { vi.useRealTimers(); });

describe('slots', () => {
  it('sends at most 2 of 300 background calls at once', async () => {
    const { started, open, run } = gate();
    const all = Array.from({ length: 300 }, (_, i) => call('background', run(String(i))));
    await settle();
    expect(started).toHaveLength(2);
    expect(networkLoad(HOST)).toEqual({ running: 2, waiting: 298 });
    for (let i = 0; i < 300; i += 1) { open[i]!(); await settle(); }
    await Promise.all(all);
    expect(started).toHaveLength(300);
    expect(networkLoad(HOST)).toEqual({ running: 0, waiting: 0 });
  });

  it('starts a foreground call at once while background work is queued, and never more than 4 calls', async () => {
    const { started, run } = gate();
    for (let i = 0; i < 5; i += 1) void call('background', run(`b${i}`));
    for (let i = 0; i < 5; i += 1) void call('foreground', run(`f${i}`));
    await settle();
    expect(started).toEqual(['b0', 'b1', 'f0', 'f1']);
  });
});

describe('a call inside another one', () => {
  it('shares the slot while the outer call runs, and takes its own once that is over', async () => {
    const { started, open, run } = gate();
    let later: Promise<unknown> | undefined;
    const nested = await call('foreground', async () => {
      setTimeout(() => { later = call('background', run('later')); }, 1_000);
      return call('background', async () => networkLoad(HOST).running);
    });
    expect(nested).toBe(1);

    void call('background', run('a'));
    void call('background', run('b'));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(started).toEqual(['a', 'b']);
    expect(networkLoad(HOST)).toEqual({ running: 2, waiting: 1 });
    open[0]!();
    await settle();
    expect(started).toEqual(['a', 'b', 'later']);
    open[2]!();
    await later;
  });

  it('is not what a listener of the breaker runs in', async () => {
    let lane: NetworkLane | undefined | 'unset' = 'unset';
    const stop = onHostReachabilityChange((_host, reachability) => { if (reachability === 'online') lane = currentNetworkLane(); });
    for (let i = 0; i < 3; i += 1) await call('foreground', async () => { throw down(); }).catch(() => undefined);
    await withNetworkLane('foreground', () => networkCall({ host: HOST }, async () => 'ok'));
    stop();
    expect(lane).toBeUndefined();
  });
});

describe('waiting for a slot', () => {
  it('does not send a call whose caller gave up', async () => {
    const { started, open, run } = gate();
    void call('background', run('a'));
    void call('background', run('b'));
    const limit = new AbortController();
    const given = Array.from({ length: 50 }, () => networkCall({ host: HOST, signal: limit.signal }, run('late')));
    const refused = Promise.all(given.map((one) => expect(one).rejects.toThrow('gave up')));
    await settle();
    limit.abort(new Error('gave up'));
    await refused;
    open[0]!();
    open[1]!();
    await settle();
    expect(started).toEqual(['a', 'b']);
    expect(networkLoad(HOST)).toEqual({ running: 0, waiting: 0 });
  });

  it('ends after a limit', async () => {
    const { run } = gate();
    void call('background', run('a'));
    void call('background', run('b'));
    const refused = expect(call('background', run('c'))).rejects.toMatchObject({ reason: 'busy' });
    await vi.advanceTimersByTimeAsync(60_000);
    await refused;
  });

  it('runs a nested call in the slot of the outer one', async () => {
    setDataModeState({ setting: 'low', low: true, reason: 'set in the config' });
    await expect(call('pulse', () => call('pulse', () => call('background', async () => 'inner')))).resolves.toBe('inner');
  });
});

describe('the lane', () => {
  it('is background unless the call, its context or the process names another', async () => {
    setDataModeState({ setting: 'low', low: true, reason: 'set in the config' });
    const bare = () => networkCall({ host: HOST }, async () => 'ok');
    await expect(bare()).rejects.toMatchObject({ reason: 'low-data' });
    await expect(withNetworkLane('foreground', bare)).resolves.toBe('ok');
    setDefaultNetworkLane('foreground');
    await expect(bare()).resolves.toBe('ok');
    await expect(withNetworkLane('background', bare)).rejects.toMatchObject({ reason: 'low-data' });
  });
});

describe('an unreachable host', () => {
  async function goOffline() {
    for (let i = 0; i < 3; i += 1) await expect(call('background', () => Promise.reject(down()))).rejects.toThrow('fetch failed');
  }

  it('is not asked by background or pulse calls until the wait ends, then by one probe', async () => {
    await goOffline();
    expect(hostReachability(HOST)).toBe('offline');
    const run = vi.fn(async () => 'ok');
    await expect(call('background', run)).rejects.toBeInstanceOf(NetworkPausedError);
    await expect(call('pulse', run)).rejects.toMatchObject({ reason: 'offline' });
    expect(run).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(15_000);
    const probe = gate();
    const first = call('pulse', probe.run('probe'));
    await settle();
    await expect(call('background', run)).rejects.toBeInstanceOf(NetworkPausedError);
    probe.open[0]!();
    await first;
    expect(hostReachability(HOST)).toBe('online');
    await expect(call('background', run)).resolves.toBe('ok');
  });

  it('makes fewer than 50 attempts in an hour, whatever the number of callers', async () => {
    const run = vi.fn(() => Promise.reject(down()));
    for (let second = 0; second < 3_600; second += 1) {
      for (let caller = 0; caller < 5; caller += 1) void call('background', run).catch(() => undefined);
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(run.mock.calls.length).toBeLessThan(50);
  });

  it('still lets a foreground call through, whose answer ends the outage', async () => {
    const changes: string[] = [];
    onHostReachabilityChange((host, reachability) => changes.push(`${host} ${reachability}`));
    await goOffline();
    await expect(call('foreground')).resolves.toBe('ok');
    expect(changes).toEqual([`${HOST} degraded`, `${HOST} offline`, `${HOST} online`]);
  });

  it('does not open for a refusal: the host answered', async () => {
    const refusal = Object.assign(new Error('gh failed'), { stderr: 'gh: Not Found (HTTP 404)' });
    for (let i = 0; i < 5; i += 1) await expect(call('background', () => Promise.reject(refusal))).rejects.toBe(refusal);
    expect(hostReachability(HOST)).toBe('online');
  });
});

describe('a probe that ends without news about the host', () => {
  it('leaves the breaker open and gives the turn back', async () => {
    for (let i = 0; i < 3; i += 1) await call('background', () => Promise.reject(down())).catch(() => undefined);
    await vi.advanceTimersByTimeAsync(15_000);
    await expect(call('pulse', () => Promise.reject(new Error('no gh login')))).rejects.toThrow('no gh login');
    expect(hostReachability(HOST)).toBe('offline');
    await expect(call('pulse')).resolves.toBe('ok');
    expect(hostReachability(HOST)).toBe('online');
  });
});

describe('low-data mode', () => {
  it('background calls wait until the first check of the link is over; what a person asks for does not', async () => {
    let answer: (gateways: string[]) => void = () => undefined;
    const watch = startDataModeWatch(async () => 'auto', { gateways: () => new Promise((resolve) => { answer = resolve; }), metered: async () => false });
    const early = vi.fn(async () => 'sent');
    const refused = expect(call('background', early)).rejects.toMatchObject({ reason: 'low-data' });
    await expect(call('foreground')).resolves.toBe('ok');
    expect(early).not.toHaveBeenCalled();
    answer(['172.20.10.1']);
    await watch.ready;
    await refused;
    expect(early).not.toHaveBeenCalled();
    watch.stop();
  });

  it('refuses background calls, and sends pulse and foreground ones', async () => {
    setDataModeState({ setting: 'low', low: true, reason: 'set in the config' });
    await expect(call('background')).rejects.toMatchObject({ reason: 'low-data' });
    await expect(call('pulse')).resolves.toBe('ok');
    await expect(call('foreground')).resolves.toBe('ok');
  });

  it('drops background calls that were already waiting when it turns on', async () => {
    const { open, run } = gate();
    void call('background', run('a'));
    void call('background', run('b'));
    const waiting = call('background', run('c'));
    const refused = expect(waiting).rejects.toMatchObject({ reason: 'low-data' });
    await settle();
    setDataModeState({ setting: 'low', low: true, reason: 'set in the config' });
    open[0]!();
    open[1]!();
    await refused;
  });

  it('knows an iPhone hotspot by its gateway, which NetworkManager calls unmetered', async () => {
    const route = 'Iface\tDestination\tGateway\nwlp4s0\t00000000\t010A14AC\t0003\nwlp4s0\t000A14AC\t00000000\t0001\n';
    expect(defaultGatewaysFromProcRoute(route)).toEqual(['172.20.10.1']);
    expect(await detectLowDataLink({ gateways: async () => ['172.20.10.1'], metered: async () => false })).toBe('iPhone hotspot');
    expect(await detectLowDataLink({ gateways: async () => ['192.168.1.1'], metered: async () => true })).toBe('metered connection');
    expect(await detectLowDataLink({ gateways: () => Promise.reject(new Error('no')), metered: async () => false })).toBeNull();
  });

  it('follows the setting before the link', async () => {
    const hotspot = { gateways: async () => ['172.20.10.1'], metered: async () => false };
    expect(await refreshDataMode(async () => 'normal', hotspot)).toMatchObject({ low: false });
    expect(await refreshDataMode(async () => 'auto', hotspot)).toMatchObject({ low: true, reason: 'iPhone hotspot' });
  });
});

describe('isConnectionFailure', () => {
  it.each([
    ['fetch', down()],
    ['Octokit without a response', Object.assign(new Error('fetch failed'), { status: 500 })],
    ['gh', Object.assign(new Error('Command failed'), { stderr: 'error connecting to api.github.com' })],
    ['gh TLS', Object.assign(new Error('Command failed'), { stderr: 'Post "https://api.github.com/graphql": net/http: TLS handshake timeout' })],
    ['git', Object.assign(new Error('x'), { stderr: "fatal: unable to access 'https://github.com/a/b/': Could not resolve host: github.com" })],
    ['a killed child', Object.assign(new Error('Command failed'), { killed: true, stderr: '' })],
  ])('is true for %s', (_name, error) => expect(isConnectionFailure(error)).toBe(true));

  it.each([
    ['a 500 answer', Object.assign(new Error('Server Error'), { status: 500, response: { headers: {} } })],
    ['a 502 through gh', Object.assign(new Error('x'), { stderr: 'gh: Bad Gateway (HTTP 502)' })],
    ['output over maxBuffer', Object.assign(new Error('x'), { killed: true, code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' })],
    ['a bug', new TypeError('x is not a function')],
    ['nothing', undefined],
  ])('is false for %s', (_name, error) => expect(isConnectionFailure(error)).toBe(false));
});
