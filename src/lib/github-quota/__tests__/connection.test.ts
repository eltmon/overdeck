/** PAN-7439: the connections to GitHub, against a local HTTP server that stands in for it. Real sockets, Node's own `fetch`. */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { eventually } from '../../../../tests/helpers/eventually.js';
import { resetBreakersForTests } from '../../network/breaker.js';
import { resetDataModeForTests } from '../../network/data-mode.js';
import { isConnectionFailure } from '../../network/failure.js';
import { networkLoad, resetNetworkCallsForTests, withNetworkLane, type NetworkLane } from '../../network/network-call.js';
import { resetWriteTurnsForTests } from '../write-turn.js';
import { startWireCount } from '../../network/wire-count.js';
import { GitHubBudget, setGitHubBudgetDoor } from '../budget.js';
import { startGitHubConnection, withGitHubConnection } from '../connection.js';
import { GITHUB_API_HOST, gitHubFetch, gitHubNetworkCall } from '../github-door.js';

type Handler = (request: IncomingMessage, response: ServerResponse) => void;

let server: Server;
let handle: Handler;
let received: string[];
let accepted: number;
let open: Set<Socket>;
/** Our ends of them. Under load they close some time after those of the server, and a read before that would use a dead one. */
let ours: Set<Socket>;
let mostOpen: number;
let stop: () => Promise<void>;

/** Requests the server holds until the test answers them. */
let held: Array<{ url: string; answer: () => void }>;
const hold: Handler = (request, response) => { held.push({ url: request.url!, answer: () => response.end('ok') }); };

beforeEach(async () => {
  [received, held, accepted, mostOpen] = [[], [], 0, 0];
  // A set of its own for each test: a socket of the last one may close late.
  const sockets = new Set<Socket>();
  open = sockets;
  const clients = new Set<Socket>();
  ours = clients;
  handle = (_request, response) => { response.end('ok'); };
  resetBreakersForTests();
  resetDataModeForTests();
  resetNetworkCallsForTests();
  resetWriteTurnsForTests();
  server = createServer((request, response) => {
    request.resume();
    received.push(`${request.method} ${request.url}`);
    handle(request, response);
  });
  server.on('connection', (socket) => {
    accepted += 1;
    sockets.add(socket);
    mostOpen = Math.max(mostOpen, sockets.size);
    socket.on('close', () => { sockets.delete(socket); });
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const { port } = server.address() as AddressInfo;
  stop = startGitHubConnection({
    connect: (_options, callback) => {
      const socket = connect(port, '127.0.0.1');
      clients.add(socket);
      socket.once('close', () => { clients.delete(socket); });
      socket.once('connect', () => callback(null, socket));
      socket.once('error', (error) => callback(error, null));
    },
  });
});
afterEach(async () => {
  server.closeAllConnections();
  await stop();
  await new Promise((resolve) => { server.close(resolve); });
  resetNetworkCallsForTests();
});

const URL_OF = (path: string) => `https://${GITHUB_API_HOST}${path}`;
const send = (path: string, lane: NetworkLane, init: RequestInit = {}) => withNetworkLane(lane, () =>
  gitHubNetworkCall({ caller: 'other', write: init.method === 'POST' }, async () => (await gitHubFetch(fetch, URL_OF(path), init)).text()));
const read = (path: string, lane: NetworkLane = 'foreground') => send(path, lane);
const write = (path: string) => send(path, 'background', { method: 'POST', body: '{}' });

describe('requests in a row', () => {
  it('opens one connection for ten reads in a row', async () => {
    for (let i = 0; i < 10; i += 1) expect(await read(`/${i}`)).toBe('ok');
    expect(received).toHaveLength(10);
    expect(accepted).toBe(1);
  });

  it('keeps to that connection when a caller never reads the body', async () => {
    handle = (_request, response) => { response.end('x'.repeat(2_000_000)); };
    for (let i = 0; i < 3; i += 1) {
      const response = await gitHubNetworkCall({ caller: 'other', write: false }, () => gitHubFetch(fetch, URL_OF(`/${i}`), {}));
      expect(response.status).toBe(200);
    }
    expect(accepted).toBe(1);
  });

  it('gives the answer as `fetch` does: status, headers, url and a late body', async () => {
    handle = (_request, response) => { response.writeHead(404, { etag: '"a"' }); response.end('{"message":"Not Found"}'); };
    const response = await gitHubNetworkCall({ caller: 'other', write: false }, () => gitHubFetch(fetch, URL_OF('/gone'), {}));
    expect([response.status, response.ok, response.headers.get('etag'), response.url]).toEqual([404, false, '"a"', URL_OF('/gone')]);
    expect(await response.json()).toEqual({ message: 'Not Found' });
  });

  it('frees the connection of a call that gave up in the middle of a body', async () => {
    handle = (request, response) => { if (request.url === '/slow') response.write('half'); else response.end('ok'); };
    await expect(gitHubNetworkCall({ caller: 'other', write: false }, async () => {
      await gitHubFetch(fetch, URL_OF('/slow'), {});
      throw new Error('gave up');
    })).rejects.toThrow('gave up');
    expect(await read('/next')).toBe('ok');
    expect(mostOpen).toBeLessThanOrEqual(2);
  });
});

describe('requests at once', () => {
  it('opens two connections for ten reads and writes at once, and never more', async () => {
    handle = hold;
    // Three writes: a second lies between two of them, and the test has five.
    const all = Promise.all(Array.from({ length: 10 }, (_, i) => (i % 4 === 1 ? write(`/${i}`) : read(`/${i}`))));
    for (let answered = 0; answered < 10; answered += 1) {
      await eventually(() => { expect(held.length).toBeGreaterThan(answered); });
      expect(held.length - answered).toBeLessThanOrEqual(2);
      held[answered]!.answer();
    }
    await all;
    expect(received).toHaveLength(10);
    expect([accepted, mostOpen]).toEqual([2, 2]);
  });

  it('never sends a background read over the second connection', async () => {
    handle = hold;
    const live = read('/live');
    await eventually(() => { expect(held).toHaveLength(1); });
    const reads = Promise.all([read('/a', 'background'), read('/b', 'pulse')]);
    await eventually(() => { expect(networkLoad(GITHUB_API_HOST)).toEqual({ running: 1, waiting: 2 }); });
    held[0]!.answer();
    await live;
    for (const count of [2, 3]) {
      await eventually(() => { expect(held).toHaveLength(count); });
      held[count - 1]!.answer();
    }
    await reads;
    expect(accepted).toBe(1);
  });

  it('gives a background call the first connection only, also when the second one is free', async () => {
    let end!: () => void;
    const first = withGitHubConnection(() => new Promise<void>((resolve) => { end = resolve; }));
    let started = false;
    const background = withGitHubConnection(async () => { started = true; }, { onlyFirst: true });
    await withGitHubConnection(async () => undefined);
    expect(started).toBe(false);
    end();
    await Promise.all([first, background]);
    expect(started).toBe(true);
  });

  it('sends a write ahead of waiting background reads', async () => {
    handle = hold;
    const first = read('/first', 'background');
    await eventually(() => { expect(held).toHaveLength(1); });
    const second = write('/second');
    await eventually(() => { expect(held).toHaveLength(2); });
    const waiting = [read('/a', 'background'), read('/b', 'background'), write('/third')];
    // One second after the write before it (PAN-7625).
    await eventually(() => { expect(networkLoad(GITHUB_API_HOST)).toEqual({ running: 2, waiting: 3 }); });
    held[0]!.answer();
    await eventually(() => { expect(held).toHaveLength(3); });
    expect(received[2]).toBe('POST /third');
    held[1]!.answer();
    held[2]!.answer();
    for (const count of [4, 5]) {
      await eventually(() => { expect(held).toHaveLength(count); });
      held[count - 1]!.answer();
    }
    await Promise.all([first, second, ...waiting]);
  });
});

describe('a lost connection', () => {
  it('rejects a POST whose connection is lost after sending, and the server saw it once', async () => {
    await read('/before');
    handle = (request) => { request.socket.destroy(); };
    const error = await write('/merge').catch((e: unknown) => e);
    expect(isConnectionFailure(error)).toBe(true);
    handle = (_request, response) => { response.end('ok'); };
    expect(await read('/after')).toBe('ok');
    expect(received).toEqual(['GET /before', 'POST /merge', 'GET /after']);
  });
});

describe('the count', () => {
  it('still counts requests and connections as the server received them', async () => {
    const budget = new GitHubBudget({ startedAt: Date.now(), log: () => undefined });
    setGitHubBudgetDoor(budget);
    const stopCount = startWireCount(GITHUB_API_HOST, (what) => {
      budget.outside({ requests: what === 'request' ? 1 : 0, connections: what === 'connection' ? 1 : 0, estimated: false });
    });
    try {
      await read('/one', 'background');
      await Promise.all([read('/two'), write('/three'), read('/four', 'pulse')]);
      server.closeAllConnections();
      await eventually(() => { expect([open.size, ours.size]).toEqual([0, 0]); });
      await read('/five');
      const report = budget.report();
      expect(report.automatic + report.writes).toBe(received.length);
      expect(report.outsideDoor).toBe(0);
      expect(report.connections).toBe(accepted);
      expect(accepted).toBe(3);
    } finally {
      stopCount();
      setGitHubBudgetDoor(null);
    }
  });
});

describe('without it', () => {
  it('uses plain `fetch` again after the stop, and leaves an injected fetch alone', async () => {
    const injected = (async () => new Response('injected')) as typeof fetch;
    expect(await (await gitHubFetch(injected, URL_OF('/'), {})).text()).toBe('injected');
    await stop();
    const plain = globalThis.fetch;
    globalThis.fetch = (async (_url: string, init: Record<string, unknown>) => new Response(String('dispatcher' in init))) as unknown as typeof fetch;
    try {
      expect(await read('/')).toBe('false');
    } finally {
      globalThis.fetch = plain;
    }
    expect(accepted).toBe(0);
  });
});
