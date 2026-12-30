/**
 * PAN-4551: two rules of Effect's HTTP server that a type check does not see, read from a real socket.
 * A route that sets its own Content-Type or Content-Length keeps them, and an exact route is served
 * although a wildcard for the same path was registered before it.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import * as NodeHttpServer from '@effect/platform-node/NodeHttpServer';
import { Effect, Exit, Layer, Scope } from 'effect';
import { HttpRouter, HttpServerResponse } from 'effect/http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { captureName, writeCapture } from '../../../lib/browser/captures/capture-store.js';
import { ServerBrowser } from '../../../lib/browser/server-browser.js';
import { INTERNAL_TOKEN_HEADER, _resetInternalTokenCacheForTests } from '../../../lib/internal-token.js';
import { makeBrowserCapturesRouteLayer } from '../routes/browser-captures.js';
import { PanOpen } from '../services/open.js';

const NOW = Date.parse('2026-12-30T12:00:00Z');
const BYTES = '0123456789abcdef';

let home: string;
let capture: string;
let server: Server;
const scope = Scope.makeUnsafe();

const text = (body: string) => Effect.succeed(HttpServerResponse.text(body));

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'pan-4551-wire-'));
  process.env.OVERDECK_INTERNAL_TOKEN = 'test-token';
  _resetInternalTokenCacheForTests();
  capture = `/api/browser/captures/${(await writeCapture(home, captureName('screenshot', 'a.test', NOW, 'png'), Buffer.from(BYTES))).name}`;
  const app = Layer.mergeAll(
    // The wildcards first: the order must not matter.
    HttpRouter.add('GET', '*', text('page')),
    HttpRouter.add('GET', '/api/things/*', text('things wildcard')),
    HttpRouter.add('GET', '/api/things/:id', text('one thing')),
    HttpRouter.add('GET', '/api/things/list', text('list')),
    HttpRouter.add('GET', '/own-type', Effect.succeed(HttpServerResponse.text('a,b', { headers: { 'Content-Type': 'text/csv; charset=utf-8' } }))),
    makeBrowserCapturesRouteLayer({
      home: () => home,
      now: () => NOW,
      settings: () => ({ retentionDays: 30, frameRate: 30, showInput: true }),
      warn: () => undefined,
    }),
  );
  const services = Layer.mergeAll(Layer.succeed(ServerBrowser, {} as never), Layer.succeed(PanOpen, {} as never));
  server = createServer();
  await Effect.runPromise(Layer.buildWithScope(
    HttpRouter.serve(app, { disableLogger: true }).pipe(
      Layer.provide(services),
      Layer.provide(NodeHttpServer.layer(() => server, { host: '127.0.0.1', port: 0 })),
    ),
    scope,
  ));
});

afterAll(async () => {
  server.closeAllConnections();
  await Effect.runPromise(Scope.close(scope, Exit.void));
  delete process.env.OVERDECK_INTERNAL_TOKEN;
  _resetInternalTokenCacheForTests();
  await rm(home, { recursive: true, force: true });
});

function ask(path: string, method = 'GET', headers: Record<string, string> = {}): Promise<{ status: number; headers: IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    httpRequest({ port: (server.address() as AddressInfo).port, host: '127.0.0.1', path, method, headers: { [INTERNAL_TOKEN_HEADER]: 'test-token', ...headers } }, (res) => {
      let body = '';
      res.on('data', (chunk: Buffer) => { body += chunk.toString(); });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    }).on('error', reject).end();
  });
}

describe('own headers of a route on the wire', () => {
  it('HEAD of a capture names the size and the type of the file, without a body', async () => {
    const answer = await ask(capture, 'HEAD');
    expect(answer).toMatchObject({ status: 200, body: '' });
    expect(answer.headers).toMatchObject({ 'content-length': '16', 'content-type': 'image/png' });
  });

  it('a whole capture and a range have their exact length', async () => {
    const whole = await ask(capture);
    expect(whole).toMatchObject({ status: 200, body: BYTES });
    expect(whole.headers).toMatchObject({ 'content-length': '16', 'content-type': 'image/png' });

    const part = await ask(capture, 'GET', { range: 'bytes=4-9' });
    expect(part).toMatchObject({ status: 206, body: '456789' });
    expect(part.headers).toMatchObject({ 'content-length': '6', 'content-range': 'bytes 4-9/16' });
  });

  it('a Content-Type in the headers wins over the one of the body', async () => {
    const answer = await ask('/own-type');
    expect(answer.body).toBe('a,b');
    expect(answer.headers).toMatchObject({ 'content-type': 'text/csv; charset=utf-8', 'content-length': '3' });
  });
});

describe('route precedence', () => {
  it('serves the exact route, then the parameter, then the wildcard, in any order of registration', async () => {
    expect((await ask('/api/things/list')).body).toBe('list');
    expect((await ask('/api/things/7')).body).toBe('one thing');
    expect((await ask('/api/things/7/more')).body).toBe('things wildcard');
    expect((await ask('/anything/else')).body).toBe('page');
  });
});
