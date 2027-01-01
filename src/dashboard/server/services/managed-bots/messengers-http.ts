/**
 * PAN-8195: one request to Telegram or Discord, through the network door and under a time limit that covers the body. The apps of the
 * bots (PAN-8197) go to Composio and Google through it too.
 *
 * A request to Telegram has the token in its address, and one to Discord in a header. So no failure here keeps what caused it: an
 * error has a fixed sentence and a code, and nothing of the request or of the answer.
 */
import { hostOf } from '../../../../lib/network/outbound.js';
import { networkCall, type NetworkLane, NetworkPausedError } from '../../../../lib/network/network-call.js';
import { withRequestLimit } from '../../../../lib/time-limit.js';
import { MessengerError } from './messengers-door.js';

/** The request never left, so nothing can have arrived. */
const NOT_SENT: readonly unknown[] = ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH', 'ENETDOWN', 'EHOSTUNREACH', 'EHOSTDOWN', 'UND_ERR_CONNECT_TIMEOUT'];

export interface MessengerRequest {
  /** Names the service in an error. */
  readonly label: string;
  readonly method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string | FormData;
  readonly limitMs: number;
  /** It changes something there, so a missing answer leaves it open whether it did. */
  readonly isWrite: boolean;
  /** It waits for messages for up to a minute, and holds up no other request. */
  readonly isPatient?: boolean;
  readonly signal?: AbortSignal;
  /** `foreground` when a person or a bot waits for it, which is the usual case. */
  readonly lane?: NetworkLane;
  /** The most bytes that are read. */
  readonly maxBytes?: number;
}

export interface MessengerResponse {
  readonly status: number;
  readonly headers: Headers;
  readonly bytes: Buffer;
}

async function readBody(response: Response, maxBytes: number): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    if (size > maxBytes) throw new Error('the answer is too long');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** Rejects only with a `MessengerError`: `offline` when nothing was sent, `unsure` when a write got no answer. */
export async function messengerRequest(fetchFn: typeof fetch, url: string, request: MessengerRequest): Promise<MessengerResponse> {
  const { label, method, headers, body, limitMs, isWrite, isPatient, signal: outer, lane = 'foreground', maxBytes = 8 * 1024 * 1024 } = request;
  try {
    return await withRequestLimit(label, limitMs, (limit) => {
      const signal = outer === undefined ? limit : AbortSignal.any([limit, outer]);
      return networkCall({ host: hostOf(url), lane, signal, ...(isPatient ? { slots: 'patient', maxWaitMs: Infinity } : {}) }, async () => {
        // No redirect: the token goes to the service and to nobody it names.
        const response = await fetchFn(url, { method, headers, body, signal, redirect: 'error' });
        return { status: response.status, headers: response.headers, bytes: await readBody(response, maxBytes) };
      });
    });
  } catch (error) {
    const { code, cause } = (error ?? {}) as { code?: unknown; cause?: { code?: unknown } };
    const wasSent = !(error instanceof NetworkPausedError) && !NOT_SENT.includes(code) && !NOT_SENT.includes(cause?.code);
    throw isWrite && wasSent ? new MessengerError('unsure', `${label} did not answer in time`) : new MessengerError('offline', `${label} could not be reached`);
  }
}
