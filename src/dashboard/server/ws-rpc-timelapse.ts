/**
 * The codebase timelapse live RPC handler (PAN-6669 WI-11, PRD D13).
 *
 * `timelapseRpcHandlers` is spread into `PanRpcGroup.of({...})` in ws-rpc.ts.
 * `pan.subscribeTimelapseLive` streams `append`/`reset` batches for one
 * workspace from services/timelapse-live.ts. It has no RPC_METHOD_SCOPES
 * row, so it needs `admin` like the other session-tree streams.
 */
import { Effect, Queue, Stream } from 'effect';
import { PanRpcError, PanRpcGroup, WS_METHODS, type TimelapseLiveBatch } from '@overdeck/contracts';

import { getTimelapseLiveHub, UnknownTimelapseWorkspaceError } from './services/timelapse-live.js';

function toRpcError(error: unknown): PanRpcError {
  if (error instanceof UnknownTimelapseWorkspaceError) return new PanRpcError({ message: error.message, code: 'unknown-workspace' });
  return new PanRpcError({ message: error instanceof Error ? error.message : String(error) });
}

export const timelapseRpcHandlers = {
  [WS_METHODS.subscribeTimelapseLive]: (input) =>
    Stream.callback<TimelapseLiveBatch, PanRpcError>((queue) =>
      Effect.acquireRelease(
        Effect.tryPromise({
          try: () =>
            getTimelapseLiveHub().subscribe(input.workspaceId, input.fromSha, (batch) => {
              Queue.offerUnsafe(queue, batch);
            }),
          catch: toRpcError,
        }),
        (unsubscribe) => Effect.sync(unsubscribe),
        // Stream.callback forks this effect and drops its failure, which would
        // leave the stream open with nothing in it; fail the queue instead.
      ).pipe(Effect.catch((error) => Queue.fail(queue, error))),
    ),
} satisfies Pick<Parameters<typeof PanRpcGroup.of>[0], typeof WS_METHODS.subscribeTimelapseLive>;
