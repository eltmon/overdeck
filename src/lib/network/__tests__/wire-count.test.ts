/** PAN-7438: the count at the transport, against Node's real `fetch`. A Node update that changes the undici channels fails here. */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { eventually } from '../../../../tests/helpers/eventually.js';
import { addToWireTally, newWireTally, startWireCount, withWireTally } from '../wire-count.js';

async function serve(): Promise<{ server: Server; host: string }> {
  const server = createServer((request, response) => {
    if (request.url === '/redirect') response.writeHead(302, { location: '/end' });
    response.end('ok');
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  return { server, host: `127.0.0.1:${(server.address() as AddressInfo).port}` };
}

async function close(server: Server): Promise<void> {
  server.closeAllConnections();
  if (server.listening) await new Promise((resolve) => { server.close(resolve); });
}

const get = async (url: string) => (await fetch(url)).text();

let server: Server;
let host: string;
let stop: () => void;
const outside = vi.fn();

beforeEach(async () => {
  outside.mockReset();
  ({ server, host } = await serve());
  stop = startWireCount(host, outside);
});
afterEach(async () => {
  stop();
  await close(server);
});

describe('withWireTally', () => {
  it('counts a redirect as 2 requests', async () => {
    const tally = newWireTally();
    expect(await withWireTally(tally, () => get(`http://${host}/redirect`))).toBe('ok');
    expect(tally.requests).toBe(2);
    expect(tally.estimated).toBe(false);
    expect(outside).not.toHaveBeenCalled();
  });

  it('counts a request on a reused connection without a second connection', async () => {
    const first = newWireTally();
    await withWireTally(first, () => get(`http://${host}/a`));
    expect(first).toEqual({ requests: 1, connections: 1, estimated: false });
    // undici gives the connection back a moment after the body has ended; a request before that opens its own.
    await eventually(async () => {
      const next = newWireTally();
      await withWireTally(next, () => get(`http://${host}/b`));
      expect(next).toEqual({ requests: 1, connections: 0, estimated: false });
    });
  });

  it('counts an attempt that cannot connect as 1 request and 1 connection', async () => {
    await close(server);
    const tally = newWireTally();
    await expect(withWireTally(tally, () => get(`http://${host}/`))).rejects.toThrow('fetch failed');
    expect(tally).toEqual({ requests: 1, connections: 1, estimated: false });
  });

  it('keeps two callers that send at the same time apart, and does not count another host', async () => {
    const other = await serve();
    const one = newWireTally();
    const two = newWireTally();
    try {
      await Promise.all([
        withWireTally(one, async () => { await get(`http://${host}/1`); await get(`http://${other.host}/`); }),
        withWireTally(two, async () => { await Promise.all(['a', 'b', 'c'].map((path) => get(`http://${host}/${path}`))); }),
      ]);
    } finally {
      await close(other.server);
    }
    expect(one.requests).toBe(1);
    expect(two.requests).toBe(3);
    expect(outside).not.toHaveBeenCalled();
  });

  it('counts for the tally around it too, and as outside once both have ended', async () => {
    const outer = newWireTally();
    const inner = newWireTally();
    let late: Promise<string> | undefined;
    let sendLate!: () => void;
    const ended = new Promise<void>((resolve) => { sendLate = resolve; });
    await withWireTally(outer, () => withWireTally(inner, async () => {
      await get(`http://${host}/`);
      late = ended.then(() => get(`http://${host}/late`));
    }));
    expect([outer.requests, inner.requests]).toEqual([1, 1]);
    sendLate();
    await late;
    expect([outer.requests, inner.requests]).toEqual([1, 1]);
    expect(outside.mock.calls.filter(([what]) => what === 'request')).toHaveLength(1);
  });
});

describe('startWireCount', () => {
  it('reports what no tally surrounds, from fetch and from a program', async () => {
    await get(`http://${host}/`);
    expect(outside.mock.calls.flat().sort()).toEqual(['connection', 'request']);
    outside.mockReset();
    addToWireTally({ requests: 2, connections: 1, estimated: false });
    expect(outside.mock.calls.flat()).toEqual(['request', 'request', 'connection']);
  });

  it('gives the answer unchanged when the subscriber throws', async () => {
    const uncaught = vi.fn();
    process.on('uncaughtException', uncaught);
    outside.mockImplementation(() => { throw new Error('broken subscriber'); });
    try {
      const response = await fetch(`http://${host}/`);
      expect([response.status, await response.text()]).toEqual([200, 'ok']);
      expect(() => addToWireTally({ requests: 1, connections: 0, estimated: false })).not.toThrow();
      // Node reports a subscriber's error in the next tick.
      await new Promise((resolve) => { setImmediate(resolve); });
    } finally {
      process.off('uncaughtException', uncaught);
    }
    expect(outside).toHaveBeenCalled();
    expect(uncaught).not.toHaveBeenCalled();
  });

  it('counts once after a second start, and nothing after the stop', async () => {
    const firstStop = stop;
    const second = vi.fn();
    stop = startWireCount(host, second);
    firstStop();
    await get(`http://${host}/`);
    expect(outside).not.toHaveBeenCalled();
    expect(second.mock.calls.filter(([what]) => what === 'request')).toHaveLength(1);
    stop();
    await get(`http://${host}/`);
    expect(second.mock.calls.filter(([what]) => what === 'request')).toHaveLength(1);
  });
});
