/** Reads the body of a request from outside with a limit, for the webhook routes. */
import { Effect, Stream } from 'effect';
import type { HttpServerRequest } from 'effect/http';

const TOO_LARGE = Symbol('too-large');

/**
 * Read the request body, stopping as soon as it passes `maxBytes`. Returns the
 * bytes, `'too-large'`, or `'unreadable'` when the stream fails.
 */
export const readCappedBody = (
  request: HttpServerRequest.HttpServerRequest,
  maxBytes: number,
): Effect.Effect<Buffer | 'too-large' | 'unreadable'> =>
  Effect.gen(function* () {
    const chunks: Uint8Array[] = [];
    let total = 0;
    // Failing with TOO_LARGE ends the stream at once. (Stream.runForEachWhile is
    // not used: in this Effect version it stops after the first chunk array.)
    yield* Stream.runForEach(request.stream, (chunk) => {
      total += chunk.length;
      if (total > maxBytes) return Effect.fail(TOO_LARGE);
      chunks.push(chunk);
      return Effect.void;
    });
    return Buffer.concat(chunks);
  }).pipe(Effect.catch((error) => Effect.succeed(error === TOO_LARGE ? ('too-large' as const) : ('unreadable' as const))));
