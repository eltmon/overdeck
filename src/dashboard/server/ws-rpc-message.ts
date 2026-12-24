/**
 * `pan.deliverConversationMessage` (PAN-7164): a message over the socket that is
 * already open. Over HTTP/1.1 a browser has six connections for all its tabs,
 * and reads that hang can take them all; the socket is not one of them.
 *
 * It answers twice (PAN-7275): `received` at once, because a delivery needs
 * seconds, and `answered` when the delivery is settled.
 *
 * Only the operator's own browser session may use it. A socket is judged when
 * it opens, but a session can end while it stays open, so every send is judged
 * again, from the headers of the upgrade, which Effect's server puts on each
 * request of that socket. Anyone else, and anyone whose session has ended, gets
 * `refused` and nothing is sent: the client then uses the POST route, which
 * answers as it always did.
 */
import { Effect, Stream } from 'effect';
import { HttpServerResponse } from 'effect/unstable/http';
import type { ConversationMessageUpdate, PanRpcGroup } from '@overdeck/contracts';
import { WS_METHODS } from '@overdeck/contracts';

import type { HeaderMap } from './routes/origin-validation.js';
import { sendConversationMessageAs } from './services/conversation-message-door.js';
import { RECEIPTS_BOOT_ID } from './services/conversation-message-receipts.js';
import { authorizeDashboardUpgrade } from './ws-auth.js';

const update = (kind: ConversationMessageUpdate['kind'], status = 0, body = ''): ConversationMessageUpdate =>
  ({ kind, status, body, boot: RECEIPTS_BOOT_ID });

/** Never throws: an error here would end every stream on the socket. */
export async function* messageUpdates(
  headers: HeaderMap,
  input: { readonly name: string; readonly body: Readonly<Record<string, unknown>> },
  send: typeof sendConversationMessageAs = sendConversationMessageAs,
): AsyncGenerator<ConversationMessageUpdate, void> {
  // The scope and the method of the POST route. `null`: a session cookie never counts inside a link channel.
  const auth = authorizeDashboardUpgrade(headers, 'POST', 'tell', null);
  // A linked machine's conversation: `linkedConversationProxyLayer` forwards it, on the HTTP path only.
  if (!auth.ok || auth.credential.kind !== 'root-session' || input.name.startsWith('@')) {
    yield update('refused');
    return;
  }
  // The call has set the receipt when it returns, so `received` is true from here on. The page may stop
  // listening at any time; the delivery goes on.
  const answer = send(auth.credential, input.name, { ...input.body })
    .then(async (result) => {
      const response = HttpServerResponse.toWeb(result);
      return update('answered', response.status, await response.text());
    })
    .catch((error: unknown) => {
      // The route then answers; the receipt keeps it to one delivery.
      console.error('[ws-rpc] sending a message failed:', error);
      return update('refused');
    });
  yield update('received');
  yield await answer;
}

export const messageRpcHandlers = {
  [WS_METHODS.deliverConversationMessage]: (input, { headers }) =>
    Stream.fromAsyncIterable(messageUpdates(headers as HeaderMap, input), (error) => error).pipe(Stream.orDie),
  // A page from before PAN-7275 then sends its message over the route. See `SendConversationMessageResult`.
  [WS_METHODS.sendConversationMessage]: () => Effect.succeed({ answered: false, status: 0, body: '', boot: RECEIPTS_BOOT_ID }),
} satisfies Pick<Parameters<typeof PanRpcGroup.of>[0], typeof WS_METHODS.deliverConversationMessage | typeof WS_METHODS.sendConversationMessage>;
