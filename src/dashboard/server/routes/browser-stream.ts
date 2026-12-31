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
 * service. `receiveLoop` performs the WebSocket handshake, so it comes before the first write
 * (browser-socket-loop.ts). Auth is the dashboard's
 * upgrade gate with the `admin` scope, and a revoked credential closes the socket with 4401.
 * Every client message is decoded with the contract schema; anything else is dropped. Overdeck
 * adds the `unavailable` message (then 4503) and the `stats` latency message.
 *
 * Query: `tabId` (required), `maxWidth` (default 1280, ≤ 7680), `maxHeight` (default 800,
 * ≤ 4320), `quality` (default 70, ≤ 100), `frames` (`0`: every output but no frames, for a native
 * desktop tab's own pane, PAN-6050 WI-10). Close codes: `BROWSER_STREAM_CLOSE`.
 *
 * `POST /api/browser/tabs/:tabId/file-chooser/:chooserId` (WI-10, t3code `receiveUpload`) answers
 * the page's file chooser with a multipart upload: at most 20 files and 100 MiB. Parts stream
 * into memory (never to disk; PAN-6257) and are given to the page as buffers. 204 answered (an
 * empty form cancels), 409 `chooser_gone`, 404 `tab_not_found`, 413 `upload_too_large`.
 */
import { join } from 'node:path';

import * as NodeHttpServerRequest from '@effect/platform-node/NodeHttpServerRequest';
import {
  BROWSER_STREAM_CLOSE,
  BROWSER_UPLOAD_MAX_FILE_BYTES,
  BROWSER_UPLOAD_MAX_FILES,
  BrowserStreamInput,
} from '@overdeck/contracts';
import { Clock, Effect, Layer, Option, Queue, Schema, type Scope, Stream } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';
import * as Multipart from 'effect/http/Multipart';
import * as Socket from 'effect/socket/Socket';

import type { BrowserUploadFile } from '../../../lib/browser/file-chooser.js';
import { makePreviewFrameWindow } from '../../../lib/browser/frame-window.js';
import type { ViewerOutput } from '../../../lib/browser/host-types.js';
import { ownerTabsOutput } from '../../../lib/browser/owner-tabs.js';
import {
  BrowserTabNotFoundError,
  BrowserTabNotLiveError,
  BrowserUnavailableError,
  BrowserExecutionHostError,
  ServerBrowser,
  type ServerBrowserError,
} from '../../../lib/browser/server-browser.js';
import { createStagedFile } from '../../../lib/browser/upload-staging.js';
import type { BrowserViewer } from '../../../lib/browser/viewer.js';
import { jsonResponse } from '../http-helpers.js';
import { isPersonCredential } from '../person-credential.js';
import { type DashboardCredential, rejectUnsafeDashboardMutationRequest } from './dashboard-auth.js';
import { authorizeBrowserViewerUpgrade, channelOfRequest } from '../ws-auth.js';
import { withRpcRevocation } from '../ws-rpc-auth.js';
import { queueingWriter, receiveLoop } from './browser-socket-loop.js';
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
  | { readonly _tag: 'unavailable'; readonly error: BrowserUnavailableError }
  | { readonly _tag: 'stopped'; readonly error: BrowserTabNotLiveError };

const attachOutcome = (error: ServerBrowserError | BrowserTabNotLiveError) =>
  error instanceof BrowserTabNotFoundError
    ? Effect.succeed<Attached>({ _tag: 'gone' })
    : error instanceof BrowserUnavailableError
      ? Effect.succeed<Attached>({ _tag: 'unavailable', error })
      : error instanceof BrowserTabNotLiveError
        ? Effect.succeed<Attached>({ _tag: 'stopped', error })
        : Effect.fail(error);

const stream = (
  browser: ServerBrowser['Service'],
  request: HttpServerRequest.HttpServerRequest,
  params: URLSearchParams,
  credential: DashboardCredential,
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
          // PAN-6046 (D-8): only a person's session gets saved-password outputs.
          person: isPersonCredential(credential),
          frames: params.get('frames') !== '0',
        })
        .pipe(
          Effect.map((viewer): Attached => ({ _tag: 'attached', viewer })),
          // PAN-6047 §5.8: a tab whose machine was unlinked is shown as it is, like a stopped tab.
          Effect.catch((error) =>
            error instanceof BrowserExecutionHostError
              ? browser.getTab(params.get('tabId') ?? '').pipe(
                  Effect.map((snapshot): Attached => ({ _tag: 'stopped', error: new BrowserTabNotLiveError({ snapshot }) })),
                  Effect.catch(() => Effect.succeed<Attached>({ _tag: 'gone' })),
                )
              : attachOutcome(error),
          ),
        );
      const incoming = NodeHttpServerRequest.toIncomingMessage(request);
      // JPEGs are already compressed. Disabling deflate also keeps all pending writes in the
      // socket buffer bounded below, not a zlib queue.
      delete incoming.headers['sec-websocket-extensions'];
      const transport = incoming.socket;
      const socket = yield* request.upgrade;
      const write = yield* queueingWriter(socket);
      /** Sends the close frame, then waits for the read loop to end with the close handshake. */
      const closeWith = (code: number, reason: string) =>
        write(new Socket.CloseEvent(code, reason)).pipe(Effect.andThen(Effect.never));
      const serve = (
        receive: (chunk: Uint8Array | string) => Effect.Effect<void, unknown, Scope.Scope> | void,
        send: Effect.Effect<void, unknown, Scope.Scope>,
      ) =>
        receiveLoop(socket, receive).pipe(
          Effect.flatMap((reading) => Effect.raceFirst(reading, send)),
          Effect.ignore,
        );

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

      if (attached._tag === 'stopped') {
        // FR-12: a crashed or unavailable tab is shown as it is (the pane draws its notice) and
        // never relaunched by viewing. Its next lifecycle change (a manual load) reconnects the
        // viewer; a close ends it.
        const tabId = attached.error.snapshot.tabId;
        const next = browser.events.pipe(
          Stream.filter((event) => event.tabId === tabId && (event.type === 'lifecycle' || event.type === 'closed')),
          Stream.runHead,
        );
        // PAN-6039 D-3: the strip still lists the owner's tabs beside a crashed one.
        const tabs = yield* ownerTabsOutput(attached.error.snapshot, browser.listTabs);
        yield* serve(
          () => undefined,
          write(JSON.stringify({ type: 'tab', snapshot: attached.error.snapshot })).pipe(
            Effect.andThen(write(JSON.stringify(tabs))),
            Effect.andThen(next),
            Effect.flatMap((event) =>
              Option.isSome(event) && event.value.type === 'closed'
                ? closeWith(BROWSER_STREAM_CLOSE.tabGone, 'tab closed')
                : closeWith(BROWSER_STREAM_CLOSE.reconnect, 'reconnect'),
            ),
          ),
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

const streamRoute = HttpRouter.add(
  'GET',
  '/ws/browser',
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    // D-3: trusted Origin, then an admin credential or a paired phone with operate (PAN-6051 D-1; channel-aware).
    const auth = authorizeBrowserViewerUpgrade(request.headers as HeaderMap, request.method, channelOfRequest(request));
    if (!auth.ok) return jsonResponse({ error: auth.message }, { status: auth.status });
    if (request.headers['upgrade']?.toLowerCase() !== 'websocket') return HttpServerResponse.text('Not Found', { status: 404 });
    const params = new URL(request.url, 'http://localhost').searchParams;
    if (!params.get('tabId')) return jsonResponse({ error: 'bad_request', message: 'tabId is required.' }, { status: 400 });
    const browser = yield* ServerBrowser;
    const streaming = stream(browser, request, params, auth.credential).pipe(
      Effect.catch((error) => Effect.succeed(jsonResponse({ error: 'browser_error', message: error.message }, { status: 500 }))),
    );
    return yield* withRpcRevocation(streaming, auth.credential, request);
  }),
);

/** Multipart failures that mean "too many or too large" (413); PAN-6039's drop route shares them. */
export const TOO_LARGE: ReadonlySet<string> = new Set(['TooManyParts', 'FileTooLarge', 'BodyTooLarge']);

const MULTIPART_ENVELOPE_BYTES = 1024 * 1024;
const MULTIPART_PART_HEADER_BYTES = 64 * 1024;

/** Upload limits, enforced while parts stream in (the parser's own limits are a second line). Tests lower them. */
export const browserUploadLimits = {
  maxFiles: BROWSER_UPLOAD_MAX_FILES,
  maxFileBytes: BROWSER_UPLOAD_MAX_FILE_BYTES,
  maxTotalBytes: BROWSER_UPLOAD_MAX_FILE_BYTES,
};

export interface ReceivedFile {
  readonly name: string;
  readonly mimeType: string;
  readonly path: string;
}

/** Where one file part's bytes go while it streams in. */
interface PartReceiver<A> {
  readonly write: (chunk: Uint8Array) => Promise<void>;
  /** After the last chunk: the part's entry in the result. */
  readonly finish: () => Promise<A>;
  /** Always called last, whether or not `finish` ran. */
  readonly close: () => Promise<void>;
}

/**
 * Streams every file part of a multipart request through `openPart` (bounded memory), enforcing
 * the limits while parts arrive. Shared by the file chooser upload and the PAN-6039 drop route.
 */
const streamFileParts = <A>(
  request: HttpServerRequest.HttpServerRequest,
  limits: { readonly maxFiles: number; readonly maxFileBytes: number; readonly maxTotalBytes: number },
  openPart: (index: number, name: string, mimeType: string) => Promise<PartReceiver<A>>,
) =>
  Effect.gen(function* () {
    const received: A[] = [];
    let count = 0;
    let totalBytes = 0;
    yield* request.multipartStream.pipe(
      Stream.runForEach((part) => {
        if (!Multipart.isFile(part)) return Effect.void;
        // Counted here: the parser's limits are not applied to file parts reliably (PAN-6038 UAT).
        if (count >= limits.maxFiles) return Effect.fail(Multipart.MultipartError.fromReason('TooManyParts'));
        const index = count++;
        const name = part.name.split(/[\\/]/u).at(-1) || 'upload';
        let fileBytes = 0;
        return Effect.acquireUseRelease(
          Effect.promise(() => openPart(index, name, part.contentType)),
          (receiver) =>
            Stream.runForEach(part.content, (chunk) => {
              fileBytes += chunk.byteLength;
              totalBytes += chunk.byteLength;
              if (fileBytes > limits.maxFileBytes) return Effect.fail(Multipart.MultipartError.fromReason('FileTooLarge'));
              if (totalBytes > limits.maxTotalBytes) return Effect.fail(Multipart.MultipartError.fromReason('BodyTooLarge'));
              return Effect.promise(() => receiver.write(chunk));
            }).pipe(
              Effect.andThen(Effect.promise(() => receiver.finish())),
              Effect.map((entry) => void received.push(entry)),
            ),
          (receiver) => Effect.promise(() => receiver.close()),
        );
      }),
      Effect.provideContext(
        // The parser's sizes also count part headers and boundaries, so it gets an allowance;
        // the byte counts above enforce the exact limits.
        Multipart.limitsServices({
          maxFileSize: limits.maxFileBytes + MULTIPART_PART_HEADER_BYTES,
          maxTotalSize: limits.maxTotalBytes + MULTIPART_ENVELOPE_BYTES,
        }),
      ),
    );
    return received;
  });

/** Drop: streams every file part to `dir/<n>`, each created exclusively (upload-staging.ts). */
export const streamFilesToDir = (
  request: HttpServerRequest.HttpServerRequest,
  dir: string,
  limits: { readonly maxFiles: number; readonly maxFileBytes: number; readonly maxTotalBytes: number },
) =>
  streamFileParts(request, limits, async (index, name, mimeType): Promise<PartReceiver<ReceivedFile>> => {
    const path = join(dir, String(index));
    const handle = await createStagedFile(path);
    return { write: async (chunk) => void (await handle.write(chunk)), finish: async () => ({ name, mimeType, path }), close: () => handle.close() };
  });

/** File chooser: the parts in memory, never on disk (PAN-6257). */
const receiveFiles = (request: HttpServerRequest.HttpServerRequest) =>
  streamFileParts(request, { ...browserUploadLimits }, async (_index, name, mimeType): Promise<PartReceiver<BrowserUploadFile>> => {
    const chunks: Buffer[] = [];
    return {
      // A copy: the parser's chunk may share memory it reuses.
      write: async (chunk) => void chunks.push(Buffer.from(chunk)),
      finish: async () => ({ name, mimeType, buffer: Buffer.concat(chunks) }),
      close: async () => undefined,
    };
  });

const uploadRoute = HttpRouter.add(
  'POST',
  '/api/browser/tabs/:tabId/file-chooser/:chooserId',
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const rejection = rejectUnsafeDashboardMutationRequest(request, { contentType: 'multipart/form-data' });
    if (rejection) return rejection;
    const params = yield* HttpRouter.params;
    const tabId = params['tabId'] ?? '';
    const chooserId = params['chooserId'] ?? '';
    const browser = yield* ServerBrowser;
    return yield* receiveFiles(request).pipe(
      Effect.flatMap((files) => browser.answerFileChooser(tabId, chooserId, files)),
      Effect.map((answered) =>
        answered ? HttpServerResponse.empty({ status: 204 }) : jsonResponse({ error: 'chooser_gone' }, { status: 409 }),
      ),
      Effect.catch((error) => {
        if (error instanceof BrowserTabNotFoundError) return Effect.succeed(jsonResponse({ error: 'tab_not_found', tabId }, { status: 404 }));
        if (error instanceof Multipart.MultipartError) {
          return Effect.succeed(
            TOO_LARGE.has(error.reason._tag)
              ? jsonResponse(
                  { error: 'upload_too_large', maxFiles: browserUploadLimits.maxFiles, maxBytes: browserUploadLimits.maxFileBytes },
                  { status: 413 },
                )
              : jsonResponse({ error: 'bad_request', message: 'The upload is not a valid multipart form.' }, { status: 400 }),
          );
        }
        return Effect.succeed(jsonResponse({ error: 'browser_error', message: error.message }, { status: 500 }));
      }),
    );
  }),
);

export const browserStreamRouteLayer = Layer.mergeAll(streamRoute, uploadRoute);
