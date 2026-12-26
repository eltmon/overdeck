// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/server/src/preview/DesktopBrowserChannel.ts @ 1773b175cbc
//
// PAN-6050 (browser epic PAN-6035, pillar P14 D-3): the server end of the desktop
// channel. In local mode the desktop app spawns this server with two extra pipes:
// it writes events on fd 3 (`OVERDECK_DESKTOP_BROWSER_EVENTS_FD`) and reads commands
// on fd 4 (`OVERDECK_DESKTOP_BROWSER_COMMANDS_FD`), one JSON object per line. Per
// native tab the server opens a secret loopback WebSocket (the relay endpoint) that
// Playwright's `connectOverCDP` uses; each frame rides the channel as a `cdp` command.
//
// Adaptations: tabs are keyed by `tabId` only; Node `net`/`readline` and the `ws`
// server replace t3code's platform-node streams and socket server; added `hello`,
// `hostReady`, `send`, `request(listCookies)` and an `events` stream for the rest of
// the P14 events. Without the env fds the service is `available: false`: every
// method is a no-op and `endpoint` fails.
import { randomBytes, randomUUID } from 'node:crypto';
import { Socket } from 'node:net';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';

import {
  decodeDesktopBrowserEventLine,
  encodeDesktopBrowserLine,
  type DesktopBrowserCommand,
  type DesktopBrowserCookie,
  type DesktopBrowserDetachReason,
  type DesktopBrowserEvent,
  type DesktopBrowserPartition,
} from '@overdeck/contracts';
import * as Context from 'effect/Context';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as PubSub from 'effect/PubSub';
import * as Schema from 'effect/Schema';
import type * as Scope from 'effect/Scope';
import * as Semaphore from 'effect/Semaphore';
import * as Stream from 'effect/Stream';
import { WebSocketServer, type WebSocket } from 'ws';

import { guardSocket } from '../../connection-guard.js';

export const DESKTOP_BROWSER_EVENTS_FD_ENV = 'OVERDECK_DESKTOP_BROWSER_EVENTS_FD';
export const DESKTOP_BROWSER_COMMANDS_FD_ENV = 'OVERDECK_DESKTOP_BROWSER_COMMANDS_FD';
/** How long `request(listCookies)` waits for the desktop's `cookieList`. */
export const DESKTOP_COOKIE_LIST_TIMEOUT_MS = 5_000;

export class DesktopChannelError extends Schema.TaggedErrorClass<DesktopChannelError>()('DesktopChannelError', {
  message: Schema.String,
}) {}

export interface DesktopTabDetached {
  readonly tabId: string;
  readonly reason: DesktopBrowserDetachReason;
}

export interface DesktopLoadFailure {
  readonly url: string;
  readonly code: number;
  readonly description: string;
}

export interface DesktopBrowserChannelShape {
  /** The server was spawned with the channel's fds (desktop app, local mode). */
  readonly available: boolean;
  /** The desktop sent `hello` on this channel and the channel is still open (D-2 condition 1). */
  readonly isConnected: () => boolean;
  /** D-15: the desktop said Touch ID passkeys are configured for native tabs. */
  readonly hasTouchIdPasskeys: () => boolean;
  /** The main window's webview host layer reported ready (D-2 condition 2). */
  readonly isHostReady: () => boolean;
  /** True once the host layer is ready, or false on timeout. */
  readonly awaitHostReady: (timeoutMs: number) => Effect.Effect<boolean>;
  /** Subscribes before checking, so an attach between the two is not missed. */
  readonly awaitAttached: (tabId: string, timeoutMs: number) => Effect.Effect<boolean>;
  readonly isAttached: (tabId: string) => boolean;
  readonly attached: Stream.Stream<string>;
  readonly detached: Stream.Stream<DesktopTabDetached>;
  /** Whether a desktop window draws the tab; tabs with no report count as shown. */
  readonly isShown: (tabId: string) => boolean;
  /** A load failure the desktop saw, possibly before the server connected to the tab. */
  readonly loadFailure: (tabId: string) => DesktopLoadFailure | undefined;
  /** The tab's relay endpoint for one Playwright connection; closing the scope sends `release`. */
  readonly endpoint: (tabId: string) => Effect.Effect<string, DesktopChannelError, Scope.Scope>;
  /** Never fails: a failed write is logged; the channel is broken and the next server starts afresh. */
  readonly send: (command: DesktopBrowserCommand) => Effect.Effect<void>;
  /** Asks for a partition's cookie jar. */
  readonly request: (
    command: { readonly type: 'listCookies'; readonly partition: DesktopBrowserPartition },
  ) => Effect.Effect<ReadonlyArray<DesktopBrowserCookie>, DesktopChannelError>;
  /** Every decoded event except `cdp` frames, for the P14 modules (downloads, cookies, permissions, ...). */
  readonly events: Stream.Stream<DesktopBrowserEvent>;
}

export class DesktopBrowserChannel extends Context.Service<DesktopBrowserChannel, DesktopBrowserChannelShape>()(
  'overdeck/browser/DesktopBrowserChannel',
) {}

const unavailableError = new DesktopChannelError({ message: 'No desktop app is attached to this server.' });

/** The service for a server the desktop app did not spawn. */
export const unavailableDesktopBrowserChannel: DesktopBrowserChannelShape = {
  available: false,
  isConnected: () => false,
  hasTouchIdPasskeys: () => false,
  isHostReady: () => false,
  awaitHostReady: () => Effect.succeed(false),
  awaitAttached: () => Effect.succeed(false),
  isAttached: () => false,
  attached: Stream.empty,
  detached: Stream.empty,
  isShown: () => false,
  loadFailure: () => undefined,
  endpoint: () => Effect.fail(unavailableError),
  send: () => Effect.void,
  request: () => Effect.fail(unavailableError),
  events: Stream.empty,
};

export interface DesktopChannelStreams {
  /** fd 3: desktop → server events. */
  readonly input: Readable;
  /** fd 4: server → desktop commands. */
  readonly output: Writable;
  readonly warn?: (message: string) => void;
}

type Change = { readonly kind: 'attached'; readonly tabId: string } | ({ readonly kind: 'detached' } & DesktopTabDetached);

/** Builds the channel over two streams; the scope's end stops reading and fails pending requests. */
export const makeDesktopBrowserChannel = (
  streams: DesktopChannelStreams,
): Effect.Effect<DesktopBrowserChannelShape, never, Scope.Scope> =>
  Effect.gen(function* () {
    // PAN-7249: a command written just after the app has left fails here; the events pipe ends the channel.
    guardSocket(streams.output);
    guardSocket(streams.input);
    const warn = streams.warn ?? ((message: string) => console.warn(message));
    const changes = yield* PubSub.unbounded<Change>();
    const hostReadyChanges = yield* PubSub.unbounded<boolean>();
    const events = yield* PubSub.unbounded<DesktopBrowserEvent>();
    const writeLock = yield* Semaphore.make(1);
    const attachedTabs = new Set<string>();
    const shownTabs = new Map<string, boolean>();
    const loadFailures = new Map<string, DesktopLoadFailure>();
    /** Per tab, where its guest's CDP frames go while a relay endpoint is connected. */
    const inbound = new Map<string, { readonly deliver: (message: string) => void; readonly end: () => void }>();
    const cookieRequests = new Map<string, Deferred.Deferred<ReadonlyArray<DesktopBrowserCookie>, DesktopChannelError>>();
    let connected = false;
    let touchIdPasskeys = false;
    let hostReady = false;
    let open = true;
    let dropped = 0;

    const write = (line: string) =>
      Effect.callback<void, DesktopChannelError>((resume) => {
        if (!open || streams.output.destroyed) {
          resume(Effect.fail(new DesktopChannelError({ message: 'the desktop channel is closed' })));
          return;
        }
        streams.output.write(line, (error) =>
          resume(error ? Effect.fail(new DesktopChannelError({ message: error.message })) : Effect.void),
        );
      });

    const send = (command: DesktopBrowserCommand): Effect.Effect<void> =>
      writeLock.withPermits(1)(write(encodeDesktopBrowserLine(command))).pipe(
        Effect.catch((error) => Effect.sync(() => warn(`desktop browser command ${command.type} failed: ${error.message}`))),
      );

    const detach = (tabId: string, reason: DesktopBrowserDetachReason) => {
      attachedTabs.delete(tabId);
      shownTabs.delete(tabId);
      loadFailures.delete(tabId);
      inbound.get(tabId)?.end();
      return PubSub.publish(changes, { kind: 'detached', tabId, reason });
    };

    const handle = (event: DesktopBrowserEvent): Effect.Effect<void> => {
      switch (event.type) {
        case 'cdp':
          return Effect.sync(() => inbound.get(event.tabId)?.deliver(event.message));
        case 'hello':
          return Effect.sync(() => {
            connected = true;
            touchIdPasskeys = event.touchIdPasskeys === true;
          });
        case 'hostReady':
          return Effect.suspend(() => {
            hostReady = event.ready;
            return PubSub.publish(hostReadyChanges, event.ready);
          }).pipe(Effect.andThen(PubSub.publish(events, event)), Effect.asVoid);
        case 'attached':
          return Effect.suspend(() => {
            attachedTabs.add(event.tabId);
            return PubSub.publish(changes, { kind: 'attached', tabId: event.tabId });
          }).pipe(Effect.asVoid);
        case 'detached':
          return detach(event.tabId, event.reason).pipe(Effect.asVoid);
        case 'loadFailed':
          return Effect.sync(() => {
            loadFailures.set(event.tabId, { url: event.url, code: event.code, description: event.description });
          }).pipe(Effect.andThen(PubSub.publish(events, event)), Effect.asVoid);
        case 'shown':
          return Effect.sync(() => {
            shownTabs.set(event.tabId, event.shown);
          }).pipe(Effect.andThen(PubSub.publish(events, event)), Effect.asVoid);
        case 'cookieList': {
          const pending = cookieRequests.get(event.requestId);
          cookieRequests.delete(event.requestId);
          if (!pending) return Effect.void;
          // A read the desktop could not make fails the request, so the mirror skips this join.
          return (
            event.error === undefined
              ? Deferred.succeed(pending, event.cookies)
              : Deferred.fail(pending, new DesktopChannelError({ message: `The desktop could not read the partition's cookies: ${event.error}` }))
          ).pipe(Effect.asVoid);
        }
        default:
          return PubSub.publish(events, event).pipe(Effect.asVoid);
      }
    };

    // The channel ends when the desktop closes fd 3 (its main process went away).
    const ended = Effect.gen(function* () {
      open = false;
      connected = false;
      hostReady = false;
      yield* PubSub.publish(hostReadyChanges, false);
      for (const tabId of [...attachedTabs]) yield* detach(tabId, 'renderer-gone');
      for (const pending of cookieRequests.values()) {
        yield* Deferred.fail(pending, new DesktopChannelError({ message: 'The desktop channel closed.' }));
      }
      cookieRequests.clear();
    });

    const lines = createInterface({ input: streams.input, crlfDelay: Infinity });
    const services = yield* Effect.context<never>();
    const run = Effect.runForkWith(services);
    lines.on('line', (line) => {
      if (line.trim() === '') return;
      const event = decodeDesktopBrowserEventLine(line);
      if (event === null) {
        dropped += 1;
        warn(`desktop browser channel dropped an invalid line (${dropped} so far)`);
        return;
      }
      run(handle(event));
    });
    // PAN-7249: readline raises an error of its input again on itself, and does not close. The app is gone.
    lines.on('error', () => lines.close());
    lines.once('close', () => run(ended));
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        lines.removeAllListeners('close');
        lines.close();
      }).pipe(Effect.andThen(ended)),
    );

    const awaitChange = <A>(
      pubsub: PubSub.PubSub<A>,
      ready: () => boolean,
      matches: (value: A) => boolean,
      timeoutMs: number,
    ): Effect.Effect<boolean> =>
      Effect.scoped(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(pubsub);
          if (ready()) return true;
          const found = yield* Stream.fromSubscription(subscription).pipe(
            Stream.filter(matches),
            Stream.runHead,
            Effect.timeoutOption(timeoutMs),
          );
          return found._tag === 'Some' && found.value._tag === 'Some';
        }),
      );

    const endpoint = (tabId: string): Effect.Effect<string, DesktopChannelError, Scope.Scope> =>
      Effect.gen(function* () {
        if (!attachedTabs.has(tabId)) {
          return yield* Effect.fail(new DesktopChannelError({ message: 'The desktop tab detached before the server connected.' }));
        }
        const secret = randomBytes(24).toString('base64url');
        const server = yield* Effect.acquireRelease(
          Effect.callback<WebSocketServer, DesktopChannelError>((resume) => {
            const created = new WebSocketServer({ host: '127.0.0.1', port: 0, path: `/${secret}` });
            created.once('listening', () => resume(Effect.succeed(created)));
            created.once('error', (error) => resume(Effect.fail(new DesktopChannelError({ message: error.message }))));
          }),
          (created) =>
            Effect.sync(() => {
              for (const client of created.clients) client.terminate();
              created.close();
            }),
        );
        let socket: WebSocket | null = null;
        const route = {
          deliver: (message: string) => socket?.send(message),
          // A detach ends the connection, so Playwright's pending commands fail instead of hanging.
          end: () => socket?.close(1001, 'desktop tab detached'),
        };
        inbound.set(tabId, route);
        yield* Effect.addFinalizer(() =>
          Effect.suspend(() => {
            if (inbound.get(tabId) === route) inbound.delete(tabId);
            return send({ type: 'release', tabId });
          }),
        );
        // The relay serves one Playwright connection; a second would see the first's sessions.
        server.on('connection', (client: WebSocket) => {
          guardSocket(client); // PAN-7249
          if (socket !== null) {
            client.close(1008, 'one connection per desktop tab');
            return;
          }
          socket = client;
          client.on('message', (data) => run(send({ type: 'cdp', tabId, message: data.toString() })));
        });
        const address = server.address();
        if (typeof address !== 'object' || address === null) {
          return yield* Effect.fail(new DesktopChannelError({ message: 'The relay endpoint has no address.' }));
        }
        return `ws://127.0.0.1:${address.port}/${secret}`;
      });

    const request: DesktopBrowserChannelShape['request'] = (command) =>
      Effect.gen(function* () {
        if (!open) return yield* Effect.fail(new DesktopChannelError({ message: 'The desktop channel is closed.' }));
        const requestId = randomUUID();
        const answer = yield* Deferred.make<ReadonlyArray<DesktopBrowserCookie>, DesktopChannelError>();
        cookieRequests.set(requestId, answer);
        yield* send({ type: 'listCookies', requestId, partition: command.partition });
        const result = yield* Deferred.await(answer).pipe(Effect.timeoutOption(DESKTOP_COOKIE_LIST_TIMEOUT_MS));
        cookieRequests.delete(requestId);
        if (result._tag === 'None') {
          return yield* Effect.fail(new DesktopChannelError({ message: 'The desktop app did not answer listCookies.' }));
        }
        return result.value;
      });

    return {
      available: true,
      isConnected: () => connected && open,
      hasTouchIdPasskeys: () => connected && open && touchIdPasskeys,
      isHostReady: () => hostReady && open,
      awaitHostReady: (timeoutMs) => awaitChange(hostReadyChanges, () => hostReady && open, (ready) => ready, timeoutMs),
      awaitAttached: (tabId, timeoutMs) =>
        awaitChange(changes, () => attachedTabs.has(tabId), (change) => change.kind === 'attached' && change.tabId === tabId, timeoutMs),
      isAttached: (tabId) => attachedTabs.has(tabId),
      attached: Stream.fromPubSub(changes).pipe(
        Stream.filter((change) => change.kind === 'attached'),
        Stream.map((change) => change.tabId),
      ),
      detached: Stream.fromPubSub(changes).pipe(
        Stream.filter((change): change is Extract<Change, { kind: 'detached' }> => change.kind === 'detached'),
        Stream.map(({ tabId, reason }) => ({ tabId, reason })),
      ),
      isShown: (tabId) => shownTabs.get(tabId) ?? true,
      loadFailure: (tabId) => loadFailures.get(tabId),
      endpoint,
      send,
      request,
      events: Stream.fromPubSub(events),
    } satisfies DesktopBrowserChannelShape;
  });

/** Parses one fd variable; anything but a small non-negative integer is absent. */
export function desktopChannelFd(value: string | undefined): number | undefined {
  if (value === undefined || !/^\d{1,4}$/.test(value)) return undefined;
  return Number(value);
}

/** The channel from the env fds, or the unavailable service when the desktop did not spawn this server. */
export const layer = Layer.effect(
  DesktopBrowserChannel,
  Effect.gen(function* () {
    const eventsFd = desktopChannelFd(process.env[DESKTOP_BROWSER_EVENTS_FD_ENV]);
    const commandsFd = desktopChannelFd(process.env[DESKTOP_BROWSER_COMMANDS_FD_ENV]);
    if (eventsFd === undefined || commandsFd === undefined) return unavailableDesktopBrowserChannel;
    // Sockets, not fs streams: a socket read is cancellable, so the server can still exit.
    const input = yield* Effect.acquireRelease(
      Effect.sync(() => new Socket({ fd: eventsFd, readable: true, writable: false })),
      (socket) => Effect.sync(() => socket.destroy()),
    );
    const output = yield* Effect.acquireRelease(
      Effect.sync(() => new Socket({ fd: commandsFd, readable: false, writable: true })),
      (socket) => Effect.sync(() => socket.destroy()),
    );
    return yield* makeDesktopBrowserChannel({ input, output });
  }),
);
