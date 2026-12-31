/**
 * Reading and writing of the browser sockets: `/ws/browser`, `/ws/browser-devtools` and
 * `/ws/browser-extension` (PAN-4551).
 */
import { Effect, FiberSet, type Scope } from 'effect';
import type * as Socket from 'effect/socket/Socket';

type Frame = Uint8Array | string;

/**
 * Upgrades the connection, and returns the loop that hands every frame of the client to `receive`,
 * in the order they arrive. Run this before the first write: the socket is not open until then.
 *
 * An effect that `receive` returns starts at once in its own fiber, so an input that waits (for the
 * page, for a dialog) does not hold up the frames behind it. The loop never succeeds. It fails when
 * the socket closes, also after a normal close, and when one of those fibers fails.
 */
export const receiveLoop = <E = never, R = never>(
  socket: Socket.Socket,
  receive: (frame: Frame) => Effect.Effect<void, E, R> | void,
): Effect.Effect<Effect.Effect<never, E | Socket.SocketError>, Socket.SocketError, R | Scope.Scope> =>
  Effect.gen(function* () {
    const fibers = yield* FiberSet.make<void, E>();
    const run = yield* FiberSet.runtime(fibers)<R>();
    const { pull } = yield* socket.reader;
    const read = Effect.forever(
      Effect.map(pull, (frames) => {
        for (const frame of frames) {
          const effect = receive(frame);
          if (effect) run(effect);
        }
      }),
    );
    return Effect.raceFirst(read, Effect.andThen(FiberSet.join(fibers), Effect.never));
  });

/**
 * A `write` that puts the message into the buffer of the connection and does not wait until the
 * client has taken it. The writer of Effect waits, and then the routes would not see that a client
 * reads too slowly: they compare `writableLength` of the connection with their limit before each
 * write. A failed write is ignored, because the read loop reports the closed socket.
 */
export const queueingWriter = (
  socket: Socket.Socket,
): Effect.Effect<(chunk: Frame | Socket.CloseEvent) => Effect.Effect<void>, never, Scope.Scope> =>
  Effect.gen(function* () {
    const { write } = yield* socket.writer;
    const scope = yield* Effect.scope;
    return (chunk) => Effect.asVoid(Effect.forkIn(Effect.ignore(write(chunk)), scope, { startImmediately: true }));
  });
