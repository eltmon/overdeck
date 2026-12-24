/**
 * messageRequest — how a conversation message reaches the server (PAN-7164).
 *
 * Over HTTP/1.1 a browser opens six connections for all its tabs together, and
 * reads that hang can take them all; a `POST` then waits in the browser. The
 * WebSocket is already open and is not one of the six, so a message goes over
 * it when it can, and over the `POST` route otherwise:
 *
 * - no open socket, a session that may not send on it, a message without a
 *   `clientMessageId`, or a conversation of a linked machine (`@machine/name`,
 *   which the server forwards on its HTTP path only): the `POST`, as always;
 * - no answer on the socket in three seconds: the `POST` goes out beside it. The
 *   first answer counts. Both carry the same id, and the server delivers one id
 *   once;
 * - the socket closes before its answer: whether the message arrived is not
 *   known. The `POST` goes out as a retry that names the server process the page
 *   last heard from. The same process has a receipt if the message arrived, so
 *   without one it delivers now. Another process has lost the receipts and
 *   refuses, and so does any process for a message that was a retry already.
 *   No message is delivered twice.
 */
import { WS_METHODS, bucketRequestStatus, type SendConversationMessageResult } from '@overdeck/contracts';
import { reportRequestFailure } from './requestFailures';
import { messageSocketBoot, noteMessageSocketBoot } from './messageSocket';
import { getTransport } from './wsTransport';

export const SOCKET_ANSWER_MS = 3_000;

export interface MessageAnswer {
  readonly status: number;
  readonly body: string;
}

/** The answer began and broke off; the message may have been delivered. */
export class InterruptedAnswerError extends Error {}

type Payload = Readonly<Record<string, unknown>>;

async function post(endpoint: string, payload: Payload, signal: AbortSignal): Promise<MessageAnswer> {
  const response = await fetch(endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, signal, body: JSON.stringify(payload),
  });
  const body = await response.text().catch(() => { throw new InterruptedAnswerError('the response was interrupted.'); });
  return { status: response.status, body };
}

/** The send on the open socket, or null when it cannot go there. Rejects when the socket closes before the answer. */
function sendOnSocket(name: string, payload: Payload, signal: AbortSignal): Promise<SendConversationMessageResult> | null {
  if (messageSocketBoot() === null || name.startsWith('@')) return null;
  return getTransport().requestOnOpenSocket(
    (client) => client[WS_METHODS.sendConversationMessage]({ name, body: payload }), signal);
}

/**
 * Sends one message and gives the server's answer. `conversationName` is null
 * for a message to an agent, which has a route of its own and no message ids.
 */
export function requestMessage(
  endpoint: string,
  conversationName: string | null,
  payload: Payload,
  signal: AbortSignal,
  onSocket: typeof sendOnSocket = sendOnSocket,
): Promise<MessageAnswer> {
  const hasId = conversationName !== null && typeof payload['clientMessageId'] === 'string';
  const stopSocket = new AbortController();
  // The process this message goes to. Read now: a sign-in before the socket closes would name a newer one.
  // Null for the user's own retry, whose first try may have gone to an older process: then no process may
  // deliver without a receipt.
  const sentToBoot = payload['retry'] === true ? null : messageSocketBoot();
  const socket = hasId ? onSocket(conversationName, payload, stopSocket.signal) : null;
  if (!socket) return post(endpoint, payload, signal);

  return new Promise((resolve, reject) => {
    let settled = false;
    let socketPending = true;
    /** The `POST` under way, or null. */
    let beside: AbortController | null = null;

    const settle = (done: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      stopSocket.abort();
      beside?.abort();
      done();
    };
    const cancel = (): void => settle(() => reject(signal.reason));

    const startPost = (body: Payload): void => {
      clearTimeout(timer);
      const controller = new AbortController();
      beside = controller;
      post(endpoint, body, controller.signal).then(
        (answer) => settle(() => resolve(answer)),
        (error: unknown) => {
          if (beside !== controller) return; // replaced by the retry
          beside = null;
          if (!socketPending) settle(() => reject(error)); // else the socket may still answer
        },
      );
    };
    const timer = setTimeout(() => startPost(payload), SOCKET_ANSWER_MS);

    signal.addEventListener('abort', cancel, { once: true });
    socket.then(
      ({ answered, status, body, boot }) => {
        socketPending = false;
        if (answered) {
          noteMessageSocketBoot(boot);
          // The failure observer sees only `fetch` (PAN-5100).
          if (status >= 400) reportRequestFailure(endpoint, 'POST', bucketRequestStatus(status));
          settle(() => resolve({ status, body }));
        } else if (!beside) startPost(payload); // the session ended: nothing was sent, and the route says so
      },
      () => {
        socketPending = false;
        if (settled) return;
        const unsure = beside;
        beside = null;
        unsure?.abort();
        startPost({ ...payload, retry: true, ...(sentToBoot === null ? {} : { sentToBoot }) });
      },
    );
  });
}
