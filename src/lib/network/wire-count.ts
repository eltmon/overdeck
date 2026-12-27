/**
 * PAN-7438: counts what really leaves for one host, at the transport.
 *
 * Node's own `fetch` publishes `undici:request:create` once per HTTP attempt (each redirect hop, and an attempt
 * that never connects) and `undici:client:beforeConnect` once per connection it opens. Both run in the async
 * context of the caller, so the tally around the running code says who asked. A `gh` process sends its requests
 * itself; `run-gh.ts` reads them from its trace and adds them here.
 *
 * Nothing in here may fail or delay the request it counts.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';

/** `estimated`: a program did not say how many requests it sent. */
export interface WireTally { requests: number; connections: number; estimated: boolean }

/** A timer keeps this context after `run` ended, so each tally says whether it still counts. */
interface OpenTally { tally: WireTally; live: boolean; outer: OpenTally | undefined }

type Sent = 'request' | 'connection';

const openTallies = new AsyncLocalStorage<OpenTally>();
let toOutside: ((what: Sent) => void) | null = null;
let stopCounting: (() => void) | null = null;

/** Whether this process watches what its `fetch` sends. The requests of a `gh` process are counted in any case. */
export function countsWire(): boolean {
  return stopCounting !== null;
}

export function newWireTally(): WireTally {
  return { requests: 0, connections: 0, estimated: false };
}

/** Counts what `run` sends into `tally`, and into every tally around it. */
export async function withWireTally<T>(tally: WireTally, run: () => Promise<T>): Promise<T> {
  const open: OpenTally = { tally, live: true, outer: openTallies.getStore() };
  try {
    return await openTallies.run(open, run);
  } finally {
    open.live = false;
  }
}

/** Adds what a child process sent, to the tallies around the running code; without one, it counts as outside. */
export function addToWireTally(sent: WireTally): void {
  let counted = false;
  for (let open = openTallies.getStore(); open; open = open.outer) {
    if (!open.live) continue;
    counted = true;
    open.tally.requests += sent.requests;
    open.tally.connections += sent.connections;
    open.tally.estimated ||= sent.estimated;
  }
  if (counted) return;
  try {
    for (let i = 0; i < sent.requests; i += 1) toOutside?.('request');
    for (let i = 0; i < sent.connections; i += 1) toOutside?.('connection');
  } catch {
    // An error in counting never fails the call.
  }
}

/**
 * Subscribes to undici once per process: a second call replaces the first. `host` is compared exactly, with its
 * port when that is not the default one. `outside` gets a request or connection to `host` with no tally around it.
 */
export function startWireCount(host: string, outside: (what: Sent) => void): () => void {
  stopCounting?.();
  const onRequest = (message: unknown): void => {
    // A subscriber that throws ends the process: Node reports it as an uncaught exception.
    try {
      const { origin } = (message as { request: { origin: string | URL } }).request;
      if (new URL(origin).host === host) addToWireTally({ requests: 1, connections: 0, estimated: false });
    } catch {
      // An error in counting never fails the request.
    }
  };
  const onConnect = (message: unknown): void => {
    try {
      const { connectParams } = message as { connectParams: { host: string } };
      if (connectParams.host === host) addToWireTally({ requests: 0, connections: 1, estimated: false });
    } catch {
      // See above.
    }
  };
  subscribe('undici:request:create', onRequest);
  subscribe('undici:client:beforeConnect', onConnect);
  toOutside = outside;
  const stop = (): void => {
    if (stopCounting !== stop) return;
    stopCounting = null;
    toOutside = null;
    unsubscribe('undici:request:create', onRequest);
    unsubscribe('undici:client:beforeConnect', onConnect);
  };
  stopCounting = stop;
  return stop;
}
