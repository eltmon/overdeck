/**
 * `GET /ws/browser-extension?tabId=&surfaceId=` (PAN-6048 §5.10): streams one extension popup or
 * side panel to the pane. Auth is the dashboard's upgrade gate with the `admin` scope, as
 * `/ws/browser`; `route-scopes.ts` has no row, so it falls to the table's `admin` default.
 *
 * Out: binary JPEG frames (the client sends `{ type: "ack" }` for each), and JSON
 * `{ type: "size", width, height }` and `{ type: "closed", reason }`. In: `mouse`, `wheel`, `key`
 * and `text` (the `BrowserStreamInput` schemas), `{ type: "resize", width, height }` (side panels)
 * and `{ type: "close" }`. Input applies only while the viewer that opened the surface still
 * controls the tab. Close codes: `BROWSER_EXTENSION_SURFACE_CLOSE` (4401 revoked, 4403 not the
 * controller, 4404 surface gone). A popup closes when its socket closes; a side panel stays.
 */
import { BROWSER_EXTENSION_SURFACE_CLOSE } from '@overdeck/contracts';
import { Effect, Layer, Queue } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';
import * as Socket from 'effect/socket/Socket';

import { parseSurfaceMessage } from '../../../lib/browser/extensions/surface-input.js';
import { findSurface, type ExtensionSurface } from '../../../lib/browser/extensions/surfaces.js';
import { jsonResponse } from '../http-helpers.js';
import { authorizeDashboardUpgrade, channelOfRequest } from '../ws-auth.js';
import { withRpcRevocation } from '../ws-rpc-auth.js';
import { queueingWriter, receiveLoop } from './browser-socket-loop.js';
import type { HeaderMap } from './origin-validation.js';

type Outgoing = string | Uint8Array | { readonly close: readonly [number, string] };

/** Serves one surface until it closes or the socket does. */
const serveSurface = (request: HttpServerRequest.HttpServerRequest, surface: ExtensionSurface) =>
  Effect.scoped(
    Effect.gen(function* () {
      const socket = yield* request.upgrade;
      const write = yield* queueingWriter(socket);
      const outgoing = yield* Queue.unbounded<Outgoing>();
      const unsubscribe = surface.subscribe({
        frame: (jpeg) => Queue.offerUnsafe(outgoing, new Uint8Array(jpeg)),
        size: (width, height) => Queue.offerUnsafe(outgoing, JSON.stringify({ type: 'size', width, height })),
        closed: (reason) => {
          Queue.offerUnsafe(outgoing, JSON.stringify({ type: 'closed', reason }));
          Queue.offerUnsafe(outgoing, { close: [BROWSER_EXTENSION_SURFACE_CLOSE.gone, reason] });
        },
      });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          unsubscribe();
          if (surface.kind === 'popup') void surface.close('socket_closed');
        }),
      );
      const decoder = new TextDecoder();
      const receive = (chunk: Uint8Array | string) => {
        const message = parseSurfaceMessage(typeof chunk === 'string' ? chunk : decoder.decode(chunk));
        if (message === null) return;
        if (message.kind === 'ack') surface.ackFrame();
        else if (message.kind === 'close') void surface.close('dismissed');
        else if (message.kind === 'resize') void surface.resize(message.width, message.height).catch(() => undefined);
        else void surface.input(message.input).catch(() => undefined);
      };
      const drain = Effect.forever(
        Queue.take(outgoing).pipe(
          Effect.flatMap((item) =>
            typeof item === 'object' && 'close' in item
              ? write(new Socket.CloseEvent(item.close[0], item.close[1])).pipe(Effect.andThen(Effect.never))
              : write(item),
          ),
        ),
      );
      yield* receiveLoop(socket, receive).pipe(
        Effect.flatMap((reading) => Effect.raceFirst(reading, drain)),
        Effect.ignore,
      );
      return HttpServerResponse.empty();
    }),
  );

/** Upgrades and closes at once with `code` (an unknown surface, or a tab mismatch). */
const closeAtOnce = (request: HttpServerRequest.HttpServerRequest, code: number, reason: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const socket = yield* request.upgrade;
      const write = yield* queueingWriter(socket);
      yield* Effect.gen(function* () {
        const reading = yield* receiveLoop(socket, () => undefined);
        yield* write(new Socket.CloseEvent(code, reason));
        return yield* reading;
      }).pipe(Effect.ignore);
      return HttpServerResponse.empty();
    }),
  );

const socketRoute = HttpRouter.add(
  'GET',
  '/ws/browser-extension',
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const auth = authorizeDashboardUpgrade(request.headers as HeaderMap, request.method, 'admin', channelOfRequest(request));
    if (!auth.ok) return jsonResponse({ error: auth.message }, { status: auth.status });
    if (request.headers['upgrade']?.toLowerCase() !== 'websocket') return HttpServerResponse.text('Not Found', { status: 404 });
    const query = new URL(request.url, 'http://localhost').searchParams;
    const surface = findSurface(query.get('surfaceId') ?? '');
    const session =
      surface === null || surface.tabId !== query.get('tabId')
        ? closeAtOnce(request, BROWSER_EXTENSION_SURFACE_CLOSE.gone, 'surface gone')
        : serveSurface(request, surface);
    const guarded = session.pipe(
      Effect.catch((error: unknown) =>
        Effect.succeed(jsonResponse({ error: 'browser_error', message: error instanceof Error ? error.message : String(error) }, { status: 500 })),
      ),
    );
    return yield* withRpcRevocation(guarded, auth.credential, request);
  }),
);

export const browserExtensionSurfaceRouteLayer = Layer.mergeAll(socketRoute);
