/**
 * PAN-7625: one second between two writes to GitHub of this process, as GitHub asks for.
 *
 * A write keeps its turn until it is sent, so a wait at another place, such as for a connection, does not bring two of them
 * together. What a person or an agent asked for goes before the rest. Several changes in one request are one write.
 */
import { sleepUntil } from './burst-pause.js';

export const BETWEEN_WRITES_MS = 1_000;

interface Waiting { asked: boolean; start: () => void }

const waiting: Waiting[] = [];
let taken = false;
/** When the last write was sent. */
let lastSentAt = -Infinity;

/** Gives the turn on. `sent`: a write that was not sent needs no second after it. */
export type EndWriteTurn = (sent: boolean) => void;

function next(): void {
  const index = Math.max(0, waiting.findIndex(({ asked }) => asked));
  const [first] = waiting.splice(index, 1);
  if (first) first.start();
  else taken = false;
}

/** Resolves when this write may be sent. Rejects, and leaves the queue, when its caller leaves. */
export async function takeWriteTurn(asked: boolean, signal?: AbortSignal | null): Promise<EndWriteTurn> {
  signal?.throwIfAborted();
  if (taken) {
    await new Promise<void>((resolve, reject) => {
      const entry: Waiting = { asked, start: () => { signal?.removeEventListener('abort', onAbort); resolve(); } };
      const onAbort = () => {
        waiting.splice(waiting.indexOf(entry), 1);
        reject(signal!.reason);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      waiting.push(entry);
    });
  }
  taken = true;
  let ended = false;
  const end: EndWriteTurn = (sent) => {
    if (ended) return;
    ended = true;
    if (sent) lastSentAt = Date.now();
    next();
  };
  try {
    // A clock that was set back must not hold the writes until the old time comes again.
    await sleepUntil(Math.min(lastSentAt, Date.now()) + BETWEEN_WRITES_MS, signal);
  } catch (error) {
    end(false);
    throw error;
  }
  return end;
}

export function resetWriteTurnsForTests(): void {
  waiting.length = 0;
  taken = false;
  lastSentAt = -Infinity;
}
