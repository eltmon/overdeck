/**
 * PAN-7439: the connections of this process to GitHub: one, and a second one while a live read or a write
 * would otherwise wait behind a busy first one.
 *
 * Each is an undici `Agent` that opens one connection and keeps it alive. One `Agent` with two connections would
 * open the second one for requests in a row, because a socket is not free yet when the body ends.
 *
 * A call holds its connection until the answer's body is here, also when its caller never reads it. Nothing is
 * sent again: a connection lost after sending is an error of the call.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

import { Agent, type buildConnector } from 'undici';

import { settleWithin } from '../time-limit.js';
import { setGitHubTransport, type SendRequest } from './github-door.js';

/** GitHub closes an idle connection after 30 s, measured on 2026-12-26. */
const KEEP_ALIVE_MS = 25_000;
/** How long a call waits for the rest of a body that its caller did not read. */
const BODY_LIMIT_MS = 30_000;

interface Connection { agent: Agent; busy: boolean; closed: boolean }

interface Lease {
  connection: Connection;
  /** A timer keeps this context after the call is over, so it says whether it still counts. */
  live: boolean;
  bodies: Set<ReadAhead>;
}

/** A body that is read into memory as it arrives, whether or not somebody asks for it. */
interface ReadAhead { ended: Promise<void>; drop: () => void }

const leases = new AsyncLocalStorage<Lease>();
let connections: readonly [Connection, Connection] | null = null;
let waiting: Array<{ onlyFirst: boolean; start: (connection: Connection) => void }> = [];

function startWaiting(): void {
  if (!connections) return;
  const [first, second] = connections;
  for (const connection of [first, second]) {
    if (connection.busy) continue;
    const index = waiting.findIndex(({ onlyFirst }) => connection === first || !onlyFirst);
    if (index === -1) continue;
    const [next] = waiting.splice(index, 1);
    connection.busy = true;
    next!.start(connection);
  }
}

/** Takes a free connection for the whole call, the first one if it is free. `onlyFirst`: this call never uses the second one. */
export async function withGitHubConnection<T>(run: () => Promise<T>, options: { onlyFirst?: boolean } = {}): Promise<T> {
  // A call inside another one is part of it.
  if (!connections || leases.getStore()?.live) return run();
  const connection = await new Promise<Connection>((start) => {
    waiting.push({ onlyFirst: options.onlyFirst ?? false, start });
    startWaiting();
  });
  const lease: Lease = { connection, live: true, bodies: new Set() };
  try {
    const result = await leases.run(lease, run);
    await settleWithin(Promise.all([...lease.bodies].map(({ ended }) => ended)), BODY_LIMIT_MS, () => new Error('the body did not end')).catch(() => undefined);
    return result;
  } finally {
    lease.live = false;
    // What is left belongs to a call that failed or ran out of time.
    for (const body of lease.bodies) body.drop();
    connection.busy = false;
    startWaiting();
  }
}

/** The same answer with a body that does not wait for its reader: an unread one would keep the connection busy. */
function readAhead(response: Response, lease: Lease): Response {
  if (!response.body) return response;
  const reader = response.body.getReader();
  const drop = (): void => { void reader.cancel().catch(() => undefined); };
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const read = async (): Promise<void> => {
        try {
          for (let part = await reader.read(); !part.done; part = await reader.read()) controller.enqueue(part.value);
          controller.close();
        } catch (error) {
          controller.error(error);
        }
      };
      const entry: ReadAhead = { drop, ended: read().finally(() => { lease.bodies.delete(entry); }) };
      lease.bodies.add(entry);
    },
    cancel: drop,
  });
  const { status, statusText, headers, url } = response;
  // Octokit reads `url`, which the constructor cannot set.
  return Object.defineProperty(new Response(body, { status, statusText, headers }), 'url', { value: url });
}

/** Fetch over the connection taken around it; without one, plain `fetch`. */
export const connectedFetch: SendRequest = async (input, init) => {
  const lease = leases.getStore();
  if (!lease?.live || lease.connection.closed) return fetch(input, init);
  return readAhead(await fetch(input, Object.assign({}, init, { dispatcher: lease.connection.agent })), lease);
};

/** From now on this process asks GitHub over these connections. Returns the stop function, which waits for running requests. */
export function startGitHubConnection(options: { connect?: buildConnector.connector } = {}): () => Promise<void> {
  const open = (): Connection => ({
    agent: new Agent({
      connections: 1, pipelining: 1, keepAliveTimeout: KEEP_ALIVE_MS, keepAliveMaxTimeout: KEEP_ALIVE_MS,
      ...(options.connect ? { connect: options.connect } : {}),
    }),
    busy: false,
    closed: false,
  });
  const own = [open(), open()] as const;
  connections = own;
  setGitHubTransport({ send: connectedFetch, around: withGitHubConnection });
  let closing: Promise<unknown> | null = null;
  return async () => {
    if (connections === own) {
      setGitHubTransport(null);
      connections = null;
      // They have their turn already, and send over a connection of their own.
      const left = waiting;
      waiting = [];
      for (const connection of own) connection.closed = true;
      for (const { start } of left) start(own[0]);
    }
    closing ??= Promise.all(own.map(({ agent }) => agent.close()));
    await closing;
  };
}
