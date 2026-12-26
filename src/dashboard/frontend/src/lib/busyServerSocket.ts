/**
 * Keep the RPC socket open while the server is busy (PAN-7155).
 *
 * The Effect RPC client sends a ping every 5 s and closes the socket when the reply to one ping has not
 * arrived by the next. The dashboard answers on its main thread, so a main thread busy for that long
 * dropped every client, and each one subscribed again and made the server busier.
 *
 * This wrapper answers a ping itself while the server was heard from in the last
 * `BUSY_SERVER_GRACE_MS`. After that the real reply decides, so a dead socket still closes, and one that
 * slept through the grace (a laptop waking up) closes as fast as before.
 */
import { Effect } from 'effect'
import { RpcSerialization } from 'effect/unstable/rpc'
import { constPing, constPong } from 'effect/unstable/rpc/RpcMessage'
import * as Socket from 'effect/unstable/socket/Socket'

export const BUSY_SERVER_GRACE_MS = 20_000

const codec = RpcSerialization.json.makeUnsafe()
const PING = codec.encode(constPing)
const PONG = codec.encode(constPong) as string

export function tolerateBusyServer(socket: Socket.Socket): Socket.Socket {
  let lastHeardAt = 0
  let answerPing: Effect.Effect<void> = Effect.void
  return Socket.make({
    runRaw: (handler, options) =>
      Effect.context<never>().pipe(Effect.flatMap((context) => {
        answerPing = Effect.suspend(() => handler(PONG) ?? Effect.void).pipe(
          Effect.provideContext(context),
          Effect.ignore,
        ) as unknown as Effect.Effect<void>
        return socket.runRaw((data) => {
          lastHeardAt = Date.now()
          return handler(data)
        }, {
          onOpen: Effect.suspend(() => {
            lastHeardAt = Date.now()
            return options?.onOpen ?? Effect.void
          }),
        })
      })),
    // The client builds its ping write once and runs it for every ping, so the choice is made at run time.
    writer: Effect.map(socket.writer, (write) => (chunk) => chunk !== PING ? write(chunk) : Effect.suspend(() =>
      Date.now() - lastHeardAt < BUSY_SERVER_GRACE_MS ? Effect.andThen(write(chunk), answerPing) : write(chunk))),
  })
}
