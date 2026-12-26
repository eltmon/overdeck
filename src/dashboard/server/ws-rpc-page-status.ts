/**
 * The page status RPC handler (PAN-7177), spread into `PanRpcGroup.of({...})` in
 * ws-rpc.ts. While a client holds `pan.subscribePageStatus`, services/page-status.ts
 * checks its answers; the stream carries the revision of the last change and the
 * names of what changed (PAN-7355). Only a visible page holds it, so it also keeps
 * the Needs you list current (PAN-7283).
 */
import { Effect, Queue, Stream } from 'effect';
import { PanRpcGroup, WS_METHODS } from '@overdeck/contracts';

import { retainNeedsYouList } from './services/needs-you-list.js';
import { type PageStatusChange, subscribePageStatus } from './services/page-status.js';

export const pageStatusRpcHandlers = {
  [WS_METHODS.subscribePageStatus]: () =>
    Stream.callback<PageStatusChange>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const releases = [subscribePageStatus((change) => { Queue.offerUnsafe(queue, change); }), retainNeedsYouList()];
          return () => { for (const release of releases) release(); };
        }),
        (unsubscribe) => Effect.sync(unsubscribe),
      )),
} satisfies Pick<Parameters<typeof PanRpcGroup.of>[0], typeof WS_METHODS.subscribePageStatus>;
