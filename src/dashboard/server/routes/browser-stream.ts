// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/server/src/preview/ServerBrowserStream.ts @ c60c07ab2a1
/**
 * `GET /ws/browser?tabId=<id>` (PAN-6038, FR-1, FR-2, PRD §6.3, D-1..D-3): streams one
 * server-owned tab to a viewer. Binary messages are frames (raw JPEG bytes, or a 0-byte latency
 * probe the client acks like a frame); text messages are the JSON of `@overdeck/contracts`
 * `browser-stream.ts`. Frames go through the frame window: one on the wire, more on a link
 * measured as fast, only the newest waiting. The socket buffer is bounded at 8 MiB.
 *
 * Adapted from t3code: the route is an Effect route because it needs the `ServerBrowser`
 * service. Effect beta.73 has no `socket.reader`, so the read loop is `socket.runRaw`, which
 * also performs the WebSocket handshake; writes wait for it (CP-A). Auth is the dashboard's
 * upgrade gate with the `admin` scope, and a revoked credential closes the socket with 4401.
 * Every client message is decoded with the contract schema; anything else is dropped. Overdeck
 * adds the `unavailable` message (then 4503) and the `stats` latency message.
 *
 * Query: `tabId` (required), `maxWidth` (default 1280, ≤ 7680), `maxHeight` (default 800,
 * ≤ 4320), `quality` (default 70, ≤ 100). Close codes: `BROWSER_STREAM_CLOSE`.
 */
import * as NodeHttpServerRequest from '@effect/platform-node/NodeHttpServerRequest';
import { BROWSER_STREAM_CLOSE, BrowserStreamInput } from '@overdeck/contracts';
import { Clock, Effect, Option, Queue, Schema, type Scope } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/unstable/http';
import * as Socket from 'effect/unstable/socket/Socket';

import { makePreviewFrameWindow } from '../../../lib/browser/frame-window.js';
import type { ViewerOutput } from '../../../lib/browser/host-types.js';
import {
  BrowserTabNotFoundError,
  BrowserUnavailableError,
  ServerBrowser,
  type ServerBrowserError,
} from '../../../lib/browser/server-browser.js';
import type { BrowserViewer } from '../../../lib/browser/viewer.js';
import { jsonResponse } from '../http-helpers.js';
import { authorizeDashboardUpgrade, channelOfRequest } from '../ws-auth.js';
import { withRpcRevocation } from '../ws-rpc-auth.js';
import type { HeaderMap } from './origin-validation.js';

const DEFAULT_QUALITY = 70;
const MAX_SOCKET_BUFFER_BYTES = 8 * 1024 * 1024;
const LATENCY_PROBE = new Uint8Array(0);
/** `stats` at most this often, and only when the latency moved by at least `STATS_MIN_CHANGE_MS`. */
const STATS_INTERVAL_MS = 1_000;
const STATS_MIN_CHANGE_MS = 5;
/** `ws` throws on a close reason over 123 bytes. */
const MAX_CLOSE_REASON_BYTES = 123;

const decodeInput = Schema.decodeUnknownOption(BrowserStreamInput);

type Frame = Extract<ViewerOutput, { readonly type: 'frame' }>;

const intParam = (params: URLSearchParams, name: string, fallback: number, max: number) => {
  const value = Number(params.get(name));
  return Number.isFinite(value) && value > 0 ? Math.min(Math.round(value), max) : fallback;
};

const parseMessage = (chunk: Uint8Array | string): unknown => {
  try {
    return JSON.parse(typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk));
  } catch {
    return null;
  }
};

const isAck = (message: unknown) =>
  typeof message === 'object' && message !== null && (message as { type?: unknown }).type === 'ack';

const closeReason = (reason: string) => {
  const json = JSON.stringify({ reason });
  return Buffer.byteLength(json) <= MAX_CLOSE_REASON_BYTES ? json : JSON.stringify({ reason: 'unavailable' });
};

type Attached =
  | { readonly _tag: 'attached'; readonly viewer: BrowserViewer }
  | { readonly _tag: 'gone' }
  | { readonly _tag: 'unavailable'; readonly error: BrowserUnavailableError };

const attachOutcome = (error: ServerBrowserError) =>
  error instanceof BrowserTabNotFoundError
    ? Effect.succeed<Attached>({ _tag: 'gone' })
    : error instanceof BrowserUnavailableError
      ? Effect.succeed<Attached>({ _tag: 'unavailable', error })
      : Effect.fail(error);

const stream = (
  browser: ServerBrowser['Service'],
  request: HttpServerRequest.HttpServerRequest,
  params: URLSearchParams,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const attached = yield* browser
        .attachViewer({
          tabId: params.get('tabId') ?? '',
          canOperate: true,
          maxWidth: intParam(params, 'maxWidth', 1280, 7680),
          maxHeight: intParam(params, 'maxHeight', 800, 4320),
          quality: intParam(params, 'quality', DEFAULT_QUALITY, 100),
        })
        .pipe(
          Effect.map((viewer): Attached => ({ _tag: 'attached', viewer })),
          Effect.catch(attachOutcome),
        );
      const incoming = NodeHttpServerRequest.toIncomingMessage(request);
      // JPEGs are already compressed. Disabling deflate also keeps all pending writes in the
      // socket buffer bounded below, not a zlib queue.
      delete incoming.headers['sec-websocket-extensions'];
      const transport = incoming.socket;
      const socket = yield* request.upgrade;
      const write = yield* socket.writer;
      /** Sends the close frame, then waits for the read loop to end with the close handshake. */
      const closeWith = (code: number, reason: string) =>
        write(new Socket.CloseEvent(code, reason)).pipe(Effect.andThen(Effect.never));
      const serve = (
        receive: (chunk: Uint8Array | string) => Effect.Effect<void, unknown, Scope.Scope> | void,
        send: Effect.Effect<void, unknown, Scope.Scope>,
      ) =>
        Effect.raceFirst(socket.runRaw(receive), send).pipe(Effect.ignore);

      if (attached._tag === 'gone') {
        yield* serve(() => undefined, closeWith(BROWSER_STREAM_CLOSE.tabGone, 'tab closed'));
        return HttpServerResponse.empty();
      }
      if (attached._tag === 'unavailable') {
        const { error } = attached;
        const message = JSON.stringify({
          type: 'unavailable',
          reason: error.reason,
          message: error.message,
          fixCommand: error.fixCommand,
          ...(error.libraries === undefined ? {} : { libraries: error.libraries }),
        });
        yield* serve(
          () => undefined,
          write(message).pipe(Effect.andThen(closeWith(BROWSER_STREAM_CLOSE.unavailable, closeReason(error.reason)))),
        );
        return HttpServerResponse.empty();
      }

      const viewer = attached.viewer;
      // `write` returns once the frame is queued, so the viewer's `ack` messages say when the
      // link is done with it. One frame is on the wire and only the newest waits behind it, so
      // replies never queue behind stale images on a slow link. Only a link measured as fast
      // carries several unacked frames.
      const window = makePreviewFrameWindow();
      let pending: Frame | null = null;
      // Chromium's ack for each unacked frame, or null once it has been released.
      const held: Array<Effect.Effect<void> | null> = [];
      // Overdeck: when each probe went out, for the `stats` latency.
      const probesSentAt: number[] = [];
      let lastStats: { readonly at: number; readonly latencyMs: number } | null = null;
      const disconnectSlowViewer = Effect.sync(() => transport.destroy()).pipe(Effect.andThen(Effect.interrupt));
      const writeAll = (messages: ReadonlyArray<Uint8Array | string>) =>
        Effect.suspend(() => {
          let bytes = 0;
          for (const data of messages) bytes += (typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength) + 14;
          if (transport.writableLength + bytes > MAX_SOCKET_BUFFER_BYTES) return disconnectSlowViewer;
          return Effect.forEach(messages, write, { discard: true });
        });
      const sendFrame = Effect.fnUntraced(function* (frame: Frame, now: number) {
        // Viewers ack every binary message and paint no empty one, so its ack times the link
        // without an image on it.
        const probing = window.idle();
        if (probing) {
          window.sent(now, true);
          probesSentAt.push(now);
        }
        window.sent(now, false);
        // On a fast link Chromium is released at once: waiting for the viewer would cap capture
        // at the frames Chromium leaves unacked per round trip.
        const release = window.fast();
        held.push(release ? null : frame.ack);
        // One write, so no other frame can come between the empty message and its image.
        yield* writeAll(probing ? [LATENCY_PROBE, frame.data] : [frame.data]);
        if (release) yield* Effect.forkScoped(frame.ack);
      });
      const sendOutput = Effect.zip(Queue.take(viewer.output), Clock.currentTimeMillis).pipe(
        Effect.flatMap(([output, now]) => {
          switch (output.type) {
            case 'frame': {
              // A waiting frame is older, so a newer one replaces it and never follows it.
              const superseded = pending;
              const sending = window.canSend(now);
              pending = sending ? null : output;
              // Never sent, but Chromium still waits for its ack.
              return Effect.andThen(
                superseded ? Effect.forkScoped(superseded.ack) : Effect.void,
                sending ? sendFrame(output, now) : Effect.void,
              );
            }
            case 'gone':
              return closeWith(BROWSER_STREAM_CLOSE.tabGone, 'tab closed');
            case 'reconnect':
              return closeWith(BROWSER_STREAM_CLOSE.reconnect, 'reconnect');
            default:
              return writeAll([JSON.stringify(output)]);
          }
        }),
      );
      const stats = (now: number) => {
        const sentAt = probesSentAt.shift();
        if (sentAt === undefined) return Effect.void;
        const latencyMs = Math.max(0, Math.round(now - sentAt));
        if (lastStats && (now - lastStats.at < STATS_INTERVAL_MS || Math.abs(latencyMs - lastStats.latencyMs) < STATS_MIN_CHANGE_MS)) {
          return Effect.void;
        }
        lastStats = { at: now, latencyMs };
        return writeAll([JSON.stringify({ type: 'stats', latencyMs })]);
      };
      const receive = (chunk: Uint8Array | string): Effect.Effect<void, unknown, Scope.Scope> => {
        const message = parseMessage(chunk);
        if (!isAck(message)) {
          // Ownership orders actions in the host; each input runs in its own fiber, so dialog
          // replies and takeover can unblock an action already waiting on the page.
          const input = decodeInput(message);
          return Option.isSome(input) ? viewer.input(input.value) : Effect.void;
        }
        return Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const acked = window.acked(now);
          if (acked === 'probe') yield* stats(now);
          const ack = acked === 'frame' ? held.shift() : null;
          const next = window.canSend(now) ? pending : null;
          if (next !== null) pending = null;
          // Forked: Chromium acks are paced and must not hold up input.
          if (ack) yield* Effect.forkScoped(ack);
          if (next) yield* sendFrame(next, now);
        });
      };
      yield* serve(receive, Effect.forever(sendOutput)).pipe(Effect.onInterrupt(() => Effect.sync(() => transport.destroy())));
      return HttpServerResponse.empty();
    }),
  );

export const browserStreamRouteLayer = HttpRouter.add(
  'GET',
  '/ws/browser',
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    // D-3: trusted Origin, then a credential with the admin scope (channel-aware).
    const auth = authorizeDashboardUpgrade(request.headers as HeaderMap, request.method, 'admin', channelOfRequest(request));
    if (!auth.ok) return jsonResponse({ error: auth.message }, { status: auth.status });
    if (request.headers['upgrade']?.toLowerCase() !== 'websocket') return HttpServerResponse.text('Not Found', { status: 404 });
    const params = new URL(request.url, 'http://localhost').searchParams;
    if (!params.get('tabId')) return jsonResponse({ error: 'bad_request', message: 'tabId is required.' }, { status: 400 });
    const browser = yield* ServerBrowser;
    const streaming = stream(browser, request, params).pipe(
      Effect.catch((error) => Effect.succeed(jsonResponse({ error: 'browser_error', message: error.message }, { status: 500 }))),
    );
    return yield* withRpcRevocation(streaming, auth.credential, request);
  }),
);
