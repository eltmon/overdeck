/**
 * `pan.sendConversationMessage` (PAN-7164): a message over the socket that is
 * already open. Over HTTP/1.1 a browser has six connections for all its tabs,
 * and reads that hang can take them all; the socket is not one of them.
 *
 * Only the operator's own browser session may use it. A socket is judged when
 * it opens, but a session can end while it stays open, so every send is judged
 * again, from the headers of the upgrade, which Effect's server puts on each
 * request of that socket. Anyone else, and anyone whose session has ended, gets
 * `answered: false` and nothing is sent: the client then uses the POST route,
 * which answers as it always did.
 */
import { Effect } from 'effect';
import { HttpServerResponse } from 'effect/unstable/http';
import type { PanRpcGroup, SendConversationMessageResult } from '@overdeck/contracts';
import { WS_METHODS } from '@overdeck/contracts';

import type { HeaderMap } from './routes/origin-validation.js';
import { sendConversationMessageAs } from './services/conversation-message-door.js';
import { RECEIPTS_BOOT_ID } from './services/conversation-message-receipts.js';
import { authorizeDashboardUpgrade } from './ws-auth.js';

const NOT_ANSWERED: SendConversationMessageResult = { answered: false, status: 0, body: '', boot: RECEIPTS_BOOT_ID };

export async function sendMessageFromSocket(
  headers: HeaderMap,
  input: { readonly name: string; readonly body: Readonly<Record<string, unknown>> },
  send: typeof sendConversationMessageAs = sendConversationMessageAs,
): Promise<SendConversationMessageResult> {
  // The scope and the method of the POST route. `null`: a session cookie never counts inside a link channel.
  const auth = authorizeDashboardUpgrade(headers, 'POST', 'tell', null);
  if (!auth.ok || auth.credential.kind !== 'root-session') return NOT_ANSWERED;
  // A linked machine's conversation: `linkedConversationProxyLayer` forwards it, on the HTTP path only.
  if (input.name.startsWith('@')) return NOT_ANSWERED;
  const response = HttpServerResponse.toWeb(await send(auth.credential, input.name, { ...input.body }));
  return { answered: true, status: response.status, body: await response.text(), boot: RECEIPTS_BOOT_ID };
}

export const messageRpcHandlers = {
  [WS_METHODS.sendConversationMessage]: (input, { headers }) => Effect.promise(() => sendMessageFromSocket(headers as HeaderMap, input).catch((error: unknown) => {
    // A rejection here would end every stream on the socket. The route then answers; the receipt keeps it to one delivery.
    console.error('[ws-rpc] sending a message failed:', error);
    return NOT_ANSWERED;
  })),
} satisfies Pick<Parameters<typeof PanRpcGroup.of>[0], typeof WS_METHODS.sendConversationMessage>;
