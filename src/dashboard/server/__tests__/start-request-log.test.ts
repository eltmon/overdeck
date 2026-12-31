import { EventEmitter } from 'node:events';
import { createServer, get, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import * as NodeHttpServer from '@effect/platform-node/NodeHttpServer';
import { Effect, Exit, Layer, Scope } from 'effect';
import { HttpRouter, HttpServer, HttpServerResponse } from 'effect/http';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { eventually } from '../../../../tests/helpers/eventually.js';
import { holdRequestsUntilServed } from '../server-bind.js';
import { recordStartRequests, startRequestRouteLayer } from '../start-request-log.js';

const PAGE = { 'sec-fetch-site': 'same-origin' };

/** Moves only when a route of the test moves it. */
let clock = 0;
let served: string[] = [];

function route(path: '*' | `/${string}`, ms: number) {
  return HttpRouter.add('GET', path, (request) => Effect.sync(() => {
    clock += ms;
    served.push(request.url);
    return HttpServerResponse.text('ok');
  }));
}

const testRoutes = Layer.mergeAll(
  route('/api/agents/:id/has-session', 100),
  route('/api/settings/codex-auth', 6_000),
  HttpRouter.add('GET', '/api/never/:id', Effect.never),
  route('*', 10),
).pipe(Layer.provide(startRequestRouteLayer));

/** A bound server with the record and the hold in the order of HttpServerLive; the app attaches on `serve`. */
async function bindServer() {
  clock = 0;
  served = [];
  const lines: string[] = [];
  const closes: Array<Promise<void>> = [];
  let markListening!: () => void;
  let heldCount!: () => number;
  let server!: Server;
  const scope = Scope.makeUnsafe();
  const context = await Effect.runPromise(Layer.buildWithScope(Layer.mergeAll(
    Layer.effect(HttpServer.HttpServer)(NodeHttpServer.make(() => {
      server = createServer();
      server.on('request', (_req, res) => closes.push(new Promise((resolve) => { res.once('close', resolve); })));
      recordStartRequests(server, {
        windowMs: 0,
        log: (line) => lines.push(line),
        now: () => clock,
        listening: new Promise((resolve) => { markListening = resolve; }),
      });
      heldCount = holdRequestsUntilServed(server);
      return server;
    }, { host: '127.0.0.1', port: 0 })),
    NodeHttpServer.layerHttpServices,
  ), scope));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    base,
    server,
    lines,
    heldCount: () => heldCount(),
    serve: () => Effect.runPromise(Layer.buildWithScope(HttpRouter.serve(testRoutes, { disableLogger: true }), scope).pipe(Effect.provide(context))),
    /** One finished request, closed on the server as well. */
    ask: async (path: string, headers: Record<string, string> = {}) => {
      const seen = closes.length;
      // Not fetch: it sets sec-fetch-* headers of its own.
      await new Promise<void>((resolve, reject) => {
        get(`${base}${path}`, { headers }, (res) => { res.resume(); res.on('end', resolve); }).on('error', reject);
      });
      await closes[seen];
    },
    /** The server listens; resolves when the window is over and the lines are there. */
    endWindow: async () => {
      markListening();
      await eventually(() => expect(lines.length).toBeGreaterThan(0));
    },
    close: () => {
      server.closeAllConnections();
      return Effect.runPromise(Scope.close(scope, Exit.void));
    },
  };
}

describe('start request log (PAN-7369)', () => {
  let started: Awaited<ReturnType<typeof bindServer>> | undefined;

  afterEach(async () => {
    vi.useRealTimers();
    await started?.close();
    started = undefined;
  });

  it('logs the sums per caller and per route template, longest wait first', async () => {
    started = await bindServer();
    await started.serve();
    await started.ask('/assets/index-abc.js', PAGE);
    await started.ask('/api/agents/agent-pan-7369/has-session', PAGE);
    await started.ask('/api/agents/flywheel-orchestrator/has-session?fresh=1');
    await started.ask('/api/settings/codex-auth', PAGE);
    await started.endWindow();

    expect(started.lines).toEqual([
      '[start-requests] 0 s after listening: 4 requests (files 1, api 3), pages 3, others 1, still open 0',
      '[start-requests] files x1 longest 10 ms sum 10 ms first -6.2 s',
      '[start-requests] GET /api/settings/codex-auth x1 longest 6000 ms sum 6000 ms first -6.0 s',
      '[start-requests] GET /api/agents/:id/has-session x2 longest 100 ms sum 200 ms first -6.2 s',
    ]);
  });

  it('counts a request without an answer as still open', async () => {
    started = await bindServer();
    await started.serve();
    const { base, server } = started;
    const arrived = new Promise((resolve) => server.once('request', resolve));
    const pending = get(`${base}/api/never/PAN-7369`).on('error', () => {});
    await arrived;
    await started.endWindow();
    pending.destroy();

    expect(started.lines).toEqual(['[start-requests] 0 s after listening: 1 requests (files 0, api 1), pages 0, others 1, still open 1']);
  });

  it('covers a request from before the app attached, which the app answers once', async () => {
    started = await bindServer();
    const { heldCount } = started;
    const early = started.ask('/api/agents/agent-pan-1/has-session', PAGE);
    await eventually(() => expect(heldCount()).toBe(1));
    await started.serve();
    await early;
    await started.endWindow();

    expect(served).toEqual(['/api/agents/agent-pan-1/has-session']);
    expect(started.lines[0]).toContain('1 requests (files 0, api 1), pages 1');
    expect(started.lines[1]).toContain('GET /api/agents/:id/has-session x1');
  });

  it('removes its listener after the window and counts nothing more', async () => {
    started = await bindServer();
    await started.serve();
    const before = started.server.listenerCount('request');
    await started.ask('/a.js');
    await started.endWindow();
    const lines = [...started.lines];

    expect(started.server.listenerCount('request')).toBe(before - 1);
    await started.ask('/b.js');
    expect(served).toEqual(['/a.js', '/b.js']);
    expect(started.lines).toEqual(lines);
  });
});

describe('start request log window', () => {
  afterEach(() => { vi.useRealTimers(); });

  function record(listening: boolean) {
    const server = Object.assign(new EventEmitter(), { listening }) as unknown as Server;
    const lines: string[] = [];
    recordStartRequests(server, { log: (line) => lines.push(line), listening: Promise.resolve() });
    return { server, lines };
  }

  it('ends 60 s after listening', async () => {
    vi.useFakeTimers();
    const { server, lines } = record(true);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(lines).toEqual([]);
    expect(server.listenerCount('request')).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(lines).toEqual(['[start-requests] 60 s after listening: 0 requests (files 0, api 0), pages 0, others 0, still open 0']);
    expect(server.listenerCount('request')).toBe(0);
  });

  it('logs nothing for a server whose bind failed', async () => {
    vi.useFakeTimers();
    const { server, lines } = record(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(lines).toEqual([]);
    expect(server.listenerCount('request')).toBe(0);
  });

  it('logs the 15 API routes with the longest wait', async () => {
    vi.useFakeTimers();
    const { server, lines } = record(true);
    for (let i = 1; i <= 17; i++) {
      const res = new EventEmitter();
      server.emit('request', { method: `M${i}`, url: '/api/x', headers: {} }, res);
      vi.advanceTimersByTime(i);
      res.emit('close');
    }
    await vi.advanceTimersByTimeAsync(60_000);
    expect(lines).toHaveLength(16);
    expect(lines[1]).toContain('M17 other x1');
    expect(lines[15]).toContain('M3 other x1');
  });
});
