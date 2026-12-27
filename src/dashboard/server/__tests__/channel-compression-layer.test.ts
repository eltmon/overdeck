/** PAN-7186: a caller inside a link-mode channel gets a gzip answer; every other caller a plain one. */
import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gunzipSync } from 'node:zlib';

import * as NodeHttpServer from '@effect/platform-node/NodeHttpServer';
import { Effect, Exit, Layer, Scope, Stream } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/unstable/http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { makeChannelCompressionLayer } from '../channel-compression-layer.js';
import type { ChannelMarker } from '../channel-peer.js';
import { jsonResponse } from '../http-helpers.js';

const rows = Array.from({ length: 60 }, (_, index) => ({ name: `row-${index}`, title: 'Größe ✓' }));
const bytes = new TextEncoder().encode(JSON.stringify(rows));

/** Answers without calling the router, as the linked conversation proxy does. */
const answeringLayer = HttpRouter.middleware(
  (httpEffect) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      return request.url === '/api/proxied' ? jsonResponse(rows) : yield* httpEffect;
    }),
  { global: true },
);

const app = Layer.mergeAll(
  // The test names the channel of a request in a header; a real one is on its socket.
  makeChannelCompressionLayer((request) => {
    const mode = request.headers['x-test-channel'];
    return mode ? { mode, remoteKeyHex: 'ab'.repeat(32), pairingId: null } as ChannelMarker : null;
  }),
  answeringLayer,
  HttpRouter.add('GET', '/api/rows', Effect.succeed(jsonResponse(rows, { headers: { 'x-overdeck-list-mark': 'run-1' } }))),
  HttpRouter.add('GET', '/api/small', Effect.succeed(jsonResponse({ ok: true }))),
  HttpRouter.add('GET', '/api/failed', Effect.succeed(jsonResponse(rows, 500))),
  HttpRouter.add('GET', '/api/image', Effect.succeed(HttpServerResponse.uint8Array(bytes, { contentType: 'image/png' }))),
  HttpRouter.add('GET', '/api/encoded', Effect.succeed(HttpServerResponse.uint8Array(bytes, { contentType: 'application/json', headers: { 'Content-Encoding': 'br' } }))),
  HttpRouter.add('GET', '/api/stream', Effect.succeed(HttpServerResponse.stream(Stream.make(bytes), { contentType: 'text/event-stream' }))),
);

let server: Server;
const scope = Scope.makeUnsafe();

beforeAll(async () => {
  server = createServer();
  await Effect.runPromise(Layer.buildWithScope(
    HttpRouter.serve(app, { disableLogger: true }).pipe(Layer.provide(NodeHttpServer.layer(() => server, { host: '127.0.0.1', port: 0 }))),
    scope,
  ));
});

afterAll(async () => {
  server.closeAllConnections();
  await Effect.runPromise(Scope.close(scope, Exit.void));
});

function ask(path: string, headers: Record<string, string>, method = 'GET'): Promise<{ status: number; headers: IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    httpRequest({ port: (server.address() as AddressInfo).port, host: '127.0.0.1', path, method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
    }).on('error', reject).end();
  });
}

const LINK = { 'x-test-channel': 'link', 'accept-encoding': 'gzip' };

describe('channel compression layer (PAN-7186)', () => {
  it('compresses an answer inside a link-mode channel and keeps its other headers', async () => {
    const answer = await ask('/api/rows', LINK);
    expect(answer.status).toBe(200);
    expect(answer.headers).toMatchObject({
      'content-encoding': 'gzip',
      'content-type': 'application/json',
      'content-length': String(answer.body.length),
      'x-overdeck-list-mark': 'run-1',
    });
    expect(answer.body.length).toBeLessThan(bytes.length / 4);
    expect(JSON.parse(gunzipSync(answer.body).toString('utf8'))).toEqual(rows);
  });

  it('compresses an answer that a layer below gives without the router', async () => {
    const answer = await ask('/api/proxied', LINK);
    expect(answer.headers['content-encoding']).toBe('gzip');
    expect(JSON.parse(gunzipSync(answer.body).toString('utf8'))).toEqual(rows);
  });

  it.each<[string, Record<string, string>]>([
    ['no channel, although it asks for gzip', { 'accept-encoding': 'gzip' }],
    ['a pairing-mode channel', { 'x-test-channel': 'pairing', 'accept-encoding': 'gzip' }],
    ['a channel whose caller asks for identity', { 'x-test-channel': 'link', 'accept-encoding': 'identity' }],
    ['a channel whose caller asks for nothing', { 'x-test-channel': 'link' }],
  ])('answers plainly to %s', async (_who, headers) => {
    const answer = await ask('/api/rows', headers);
    expect(answer.headers['content-encoding']).toBeUndefined();
    expect(answer.body.equals(bytes)).toBe(true);
  });

  it.each([
    ['a small body', '/api/small', 200, undefined],
    ['a failure', '/api/failed', 500, undefined],
    ['an image', '/api/image', 200, undefined],
    ['a stream', '/api/stream', 200, undefined],
    ['an answer that is encoded already', '/api/encoded', 200, 'br'],
  ])('leaves %s as it is', async (_what, path, status, encoding) => {
    const answer = await ask(path, LINK);
    expect(answer.status).toBe(status);
    expect(answer.headers['content-encoding']).toBe(encoding);
    const plain = path === '/api/small' ? Buffer.from('{"ok":true}') : Buffer.from(bytes);
    expect(answer.body.equals(plain)).toBe(true);
  });

  it('leaves the answer to a HEAD request alone', async () => {
    const answer = await ask('/api/rows', LINK, 'HEAD');
    expect(answer.headers['content-encoding']).toBeUndefined();
    expect(answer.headers['content-length']).toBe(String(bytes.length));
  });
});
