/**
 * PAN-7968: the bridge for Docker commands whose failure has a fallback.
 *
 * `Effect.promise` turns a rejection into a defect, which neither a `try/catch`
 * around `yield*` nor `Effect.catch` sees. Run such a command through
 * `dockerCommand` and recover with `Effect.catch` or `Effect.match`.
 *
 * Import only `effect` here: `routes/workspaces.ts` and `container-ops.ts`
 * import each other, and `lint:circular` refuses a new cycle.
 */
import { Data, Effect } from 'effect';

/** A rejected Docker command. Its own `message` is empty: read `cause`. */
export class DockerCommandFailure extends Data.TaggedError('DockerCommandFailure')<{
  readonly cause: unknown;
}> {}

export function dockerCommand<A>(run: () => Promise<A>): Effect.Effect<A, DockerCommandFailure> {
  return Effect.tryPromise({ try: run, catch: (cause) => new DockerCommandFailure({ cause }) });
}

/** `false` for any failed `docker info`. The caller passes its own `execAsync`. */
export function dockerIsRunning(
  execAsync: (command: string, options: { encoding: 'utf-8' }) => Promise<unknown>,
): Effect.Effect<boolean> {
  return dockerCommand(() => execAsync('docker info >/dev/null 2>&1', { encoding: 'utf-8' })).pipe(
    Effect.match({ onSuccess: () => true, onFailure: () => false }),
  );
}
