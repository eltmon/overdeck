/**
 * PAN-8411: who ends the process when the dashboard stops.
 *
 * Effect's `runMain` has its own SIGINT and SIGTERM listeners: it interrupts the server fiber and then calls
 * `process.exit(130)`. That cut the shutdown handler of `main.ts` off at its first `await`. So the handler calls
 * `beginShutdown()` first, and `runMain` gets `shutdownTeardown`, which leaves the exit to the handler.
 *
 * The flag lives here and not in `main.ts`, where the teardown could run before the handler's variables exist.
 */
import * as Runtime from 'effect/Runtime';

/** Less than the 5 s grace of the stop door (`platform-lifecycle.ts`), so a hanging step still ends by itself. */
export const SHUTDOWN_LIMIT_MS = 4_000;

let handlerOwnsExit = false;

/** The shutdown handler ends the process from now on, at the latest {@link SHUTDOWN_LIMIT_MS} from now. */
export function beginShutdown(): void {
  handlerOwnsExit = true;
  setTimeout(() => {
    console.warn(`[overdeck] shutdown did not finish within ${SHUTDOWN_LIMIT_MS} ms — ending the process now`);
    process.exit(0);
  }, SHUTDOWN_LIMIT_MS);
}

/**
 * The teardown of `runMain`. Without a shutdown signal, such as after a failed port bind, it is Effect's default.
 * It decides one turn later, because the signal reaches `runMain`'s listener before the handler of `main.ts`.
 */
export const shutdownTeardown: Runtime.Teardown = (exit, onExit) => {
  setImmediate(() => {
    if (!handlerOwnsExit) Runtime.defaultTeardown(exit, onExit);
  });
};
