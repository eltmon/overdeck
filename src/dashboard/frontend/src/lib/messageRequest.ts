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
 * - the server says `received` at once, and answers when the delivery is settled,
 *   which takes seconds (PAN-7275). No `received` in three seconds: the `POST` goes
 *   out beside the socket. The first answer counts. Both carry the same id, and the
 *   server delivers one id once;
 * - the socket closes before its answer: whether the message arrived is not
 *   known. The `POST` goes out as a retry that names the server process the page
 *   last heard from. The same process has a receipt if the message arrived, so
 *   without one it delivers now. A later process delivers it when the earlier one
 *   had not begun to, and refuses when it had. While the server restarts, the page
 *   keeps the message and asks again. A message that was a retry already names no
 *   process, and is refused without a receipt. No message is delivered twice.
 */
import { Effect, Stream } from 'effect';
import { WS_METHODS, bucketRequestStatus, type ConversationMessageUpdate } from '@overdeck/contracts';
import { probeServerHealth } from './connectionState';
import { reportRequestFailure } from './requestFailures';
import { messageSocketBoot, noteMessageSocketBoot } from './messageSocket';
import { getTransport } from './wsTransport';

export const SOCKET_ANSWER_MS = 3_000;
export const SERVER_BACK_POLL_MS = 1_000;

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

/** True for a proxy's page instead of an answer of the server, whose errors are JSON. */
function serverIsAway({ status, body }: MessageAnswer): boolean {
  return status >= 502 && status <= 504 && !body.trimStart().startsWith('{');
}

/** Asks until a server answers. Safe, because every try is a retry that names the process the message went to. */
async function postUntilAnswered(endpoint: string, payload: Payload, signal: AbortSignal): Promise<MessageAnswer> {
  for (;;) {
    try {
      const answer = await post(endpoint, payload, signal);
      if (!serverIsAway(answer)) return answer;
    } catch (error) {
      if (signal.aborted) throw error;
    }
    do {
      await new Promise((resolve) => setTimeout(resolve, SERVER_BACK_POLL_MS));
      signal.throwIfAborted();
    } while (!(await probeServerHealth()));
  }
}

type OnReceived = (boot: string) => void;

/** The send on the open socket, or null when it cannot go there. Rejects when the socket closes before the answer. */
function sendOnSocket(name: string, payload: Payload, signal: AbortSignal, onReceived: OnReceived): Promise<ConversationMessageUpdate> | null {
  if (messageSocketBoot() === null || name.startsWith('@')) return null;
  return getTransport().requestOnOpenSocket((client) => {
    let last: ConversationMessageUpdate | null = null;
    const updates = client[WS_METHODS.deliverConversationMessage]({ name, body: payload }) as unknown as Stream.Stream<ConversationMessageUpdate, Error>;
    return updates.pipe(
      Stream.runForEach((update) => Effect.sync(() => {
        last = update;
        if (update.kind === 'received') onReceived(update.boot);
      })),
      Effect.flatMap(() => (last && last.kind !== 'received' ? Effect.succeed(last) : Effect.fail(new Error('The server ended without an answer')))),
    );
  }, signal);
}

/**
 * Sends one message and gives the server's answer. `conversationName` is null
 * for a message to an agent, which has a route of its own and no message ids.
 * `onReceived` runs when a server has the message, before it is delivered.
 */
export function requestMessage(
  endpoint: string,
  conversationName: string | null,
  payload: Payload,
  signal: AbortSignal,
  { onReceived, onSocket = sendOnSocket }: { onReceived?: () => void; onSocket?: typeof sendOnSocket } = {},
): Promise<MessageAnswer> {
  const hasId = conversationName !== null && typeof payload['clientMessageId'] === 'string';
  const stopSocket = new AbortController();
  // The process this message goes to. Read now: a sign-in before the socket closes would name a newer one.
  // Null for the user's own retry, whose first try may have gone to an older process: then no process may
  // deliver without a receipt.
  const isUserRetry = payload['retry'] === true;
  let sentToBoot = isUserRetry ? null : messageSocketBoot();
  let received = false;
  let noteReceived: OnReceived = () => {};
  const socket = hasId ? onSocket(conversationName, payload, stopSocket.signal, (boot) => noteReceived(boot)) : null;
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

    const startPost = (body: Payload, ask: typeof post = post): void => {
      clearTimeout(timer);
      const controller = new AbortController();
      beside = controller;
      ask(endpoint, body, controller.signal).then(
        (answer) => settle(() => resolve(answer)),
        (error: unknown) => {
          if (beside !== controller) return; // replaced by the retry
          beside = null;
          if (!socketPending) settle(() => reject(error)); // else the socket may still answer
        },
      );
    };
    const timer = setTimeout(() => startPost(payload), SOCKET_ANSWER_MS);
    noteReceived = (boot) => {
      if (settled || received) return;
      received = true;
      clearTimeout(timer);
      noteMessageSocketBoot(boot);
      if (!isUserRetry) sentToBoot = boot;
      onReceived?.();
    };

    signal.addEventListener('abort', cancel, { once: true });
    socket.then(
      ({ kind, status, body, boot }) => {
        socketPending = false;
        if (kind === 'answered') {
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
        if (sentToBoot === null) startPost({ ...payload, retry: true });
        else startPost({ ...payload, retry: true, sentToBoot }, postUntilAnswered);
      },
    );
  });
}
