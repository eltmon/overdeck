/**
 * The page status RPC handler (PAN-7177), spread into `PanRpcGroup.of({...})` in
 * ws-rpc.ts. While a client holds `pan.subscribePageStatus`, services/page-status.ts
 * checks its answers; the stream carries the revision of the last change.
 */
import { Effect, Queue, Stream } from 'effect';
import { PanRpcGroup, WS_METHODS } from '@overdeck/contracts';

import { subscribePageStatus } from './services/page-status.js';

export const pageStatusRpcHandlers = {
  [WS_METHODS.subscribePageStatus]: () =>
    Stream.callback<{ revision: number }>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => subscribePageStatus((revision) => { Queue.offerUnsafe(queue, { revision }); })),
        (unsubscribe) => Effect.sync(unsubscribe),
      )),
} satisfies Pick<Parameters<typeof PanRpcGroup.of>[0], typeof WS_METHODS.subscribePageStatus>;
