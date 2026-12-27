/**
 * Gzip for what crosses a secure channel (PAN-7186).
 *
 * A linked machine and a paired phone reach this server through a link-mode
 * channel, often over a slow connection. Their clients parse HTTP themselves
 * and can unpack gzip, so this global middleware compresses a large JSON or
 * text answer for them. Every other caller gets it plain, whatever its
 * `Accept-Encoding` says: Node's `fetch` asks for gzip by itself and can lose
 * such an answer when a time limit fires (PAN-7164). A pairing-mode channel
 * stays plain too, because its answer carries a new access token.
 *
 * Only a body that is whole in memory is compressed. Buffering a stream would
 * stop the heartbeat between two machines.
 *
 * A layer wraps the ones below it: this one stands above the linked
 * conversation proxy, whose answers do not come from the router, and below the
 * deployment coherence layer, which reads error bodies as text.
 */
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';

import { Effect } from 'effect';
import { HttpBody, HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/unstable/http';

import { channelOfRequest } from './channel-peer.js';
import { acceptsGzip } from './static-file.js';

const gzipAsync = promisify(gzip);

/** Below this the gzip header and the work outweigh the saving. */
const MIN_BYTES = 1024;
const COMPRESSIBLE = /^(application\/json|text\/)/i;

export function makeChannelCompressionLayer(channelOf: typeof channelOfRequest = channelOfRequest) {
  return HttpRouter.middleware(
    (httpEffect) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const response = yield* httpEffect;
        if (channelOf(request)?.mode !== 'link' || request.method === 'HEAD' || !acceptsGzip(request.headers['accept-encoding'])) return response;

        const { body } = response;
        if (response.status !== 200 || body._tag !== 'Uint8Array' || body.contentLength < MIN_BYTES) return response;
        if (!COMPRESSIBLE.test(body.contentType) || response.headers['content-encoding'] !== undefined) return response;

        const packed = yield* Effect.promise(() => gzipAsync(body.body));
        return HttpServerResponse.setBody(response, HttpBody.uint8Array(packed, body.contentType)).pipe(
          HttpServerResponse.setHeader('Content-Encoding', 'gzip'),
        );
      }),
    { global: true },
  );
}

export const channelCompressionLayer = makeChannelCompressionLayer();
