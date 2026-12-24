/**
 * The token rate RPC handler (PAN-7208), spread into `PanRpcGroup.of({...})` in
 * ws-rpc.ts. `pan.subscribeTokenRate` streams one complete snapshot a minute
 * from services/token-rate-service.ts, only while a client is subscribed.
 */
import { Effect, Queue, Stream } from 'effect';
import { PanRpcGroup, WS_METHODS, type TokenRateSnapshot } from '@overdeck/contracts';

import { subscribeTokenRate } from './services/token-rate-service.js';

export const tokenRateRpcHandlers = {
  [WS_METHODS.subscribeTokenRate]: () =>
    Stream.callback<TokenRateSnapshot>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => subscribeTokenRate((snapshot) => { Queue.offerUnsafe(queue, snapshot); })),
        (unsubscribe) => Effect.sync(unsubscribe),
      )),
} satisfies Pick<Parameters<typeof PanRpcGroup.of>[0], typeof WS_METHODS.subscribeTokenRate>;
