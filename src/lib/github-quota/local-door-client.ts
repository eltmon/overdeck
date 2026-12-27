/**
 * PAN-7439: the Deacon and the verification workers send their GitHub requests through the dashboard server, over its
 * one connection. The server answers with what GitHub said, so budget, ledger and callers of this process work as before.
 *
 * Without the server, or with one that does not know this protocol, a request goes directly. A write does so only when
 * the server could not be reached at all: after that nobody knows whether it was sent, and it must not be sent twice.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

import { Agent } from 'undici';

import { NetworkPausedError, type NetworkLane } from '../network/network-call.js';
import { addToWireTally } from '../network/wire-count.js';
import { msUntilRequestLimit } from '../time-limit.js';
import { GITHUB_API_HOST, isWriteMethod, setGitHubTransport, type SendRequest } from './github-door.js';
import { gitHubSocketPath, LOCAL_DOOR, type LocalDoorAsker } from './local-door-protocol.js';

const REASONS: ReadonlySet<string> = new Set<NetworkPausedError['reason']>(['offline', 'low-data', 'busy', 'budget', 'not-yet']);
/** The server may look at 20 pull requests for one answer, each with several pages. */
const LOOKS_LIMIT_MS = 120_000;

/** `paused`: the server did not send a request of this call. */
const currentCall = new AsyncLocalStorage<{ lane: NetworkLane; paused?: NetworkPausedError }>();
let door: { agent: Agent; from: LocalDoorAsker } | null = null;

const toServer = (path: string, init: RequestInit, { agent, from }: NonNullable<typeof door>, lane: NetworkLane): Promise<Response> => {
  const headers = new Headers(init.headers);
  headers.set(LOCAL_DOOR.from, from);
  headers.set(LOCAL_DOOR.lane, lane);
  const limit = msUntilRequestLimit();
  if (limit !== undefined) headers.set(LOCAL_DOOR.limit, String(limit));
  return fetch(`http://${LOCAL_DOOR.host}${path}`, { ...init, headers, dispatcher: agent } as RequestInit);
};

/** Nobody listens there: nothing was sent. */
const notReached = (error: unknown): boolean => ((error as { cause?: { syscall?: unknown } } | null)?.cause?.syscall) === 'connect';

/** What the server says about the call, as the error that a direct request would have given. */
function throwUnlessAnswered({ headers }: Response): void {
  const [reason = '', until] = (headers.get(LOCAL_DOOR.paused) ?? '').split(',');
  if (REASONS.has(reason)) {
    const paused = new NetworkPausedError(GITHUB_API_HOST, reason as NetworkPausedError['reason'], Number(until) || Date.now());
    const call = currentCall.getStore();
    if (call) call.paused = paused;
    throw paused;
  }
  const code = headers.get(LOCAL_DOOR.failed);
  if (code !== null) throw new TypeError('fetch failed', { cause: Object.assign(new Error('the dashboard server got no answer from GitHub'), { code }) });
}

const localDoorFetch: SendRequest = async (input, init = {}) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (door === null || input instanceof Request || url.host !== GITHUB_API_HOST) return fetch(input, init);
  let response: Response;
  try {
    response = await toServer(`${url.pathname}${url.search}`, init, door, currentCall.getStore()?.lane ?? 'background');
  } catch (error) {
    if (init.signal?.aborted || !(notReached(error) || !isWriteMethod(init.method))) throw error;
    return fetch(input, init);
  }
  const [requests, connections] = (response.headers.get(LOCAL_DOOR.sent) ?? '').split(',').map(Number);
  if (requests !== undefined && connections !== undefined) addToWireTally({ requests, connections, estimated: false });
  else if (!response.headers.has(LOCAL_DOOR.paused)) {
    void response.body?.cancel().catch(() => undefined);
    if (isWriteMethod(init.method)) throw new Error('the dashboard server did not say whether it sent the write to GitHub');
    return fetch(input, init);
  }
  throwUnlessAnswered(response);
  // Octokit reads `url`.
  return Object.defineProperty(response, 'url', { value: url.href });
};

/** Some callers wrap what `fetch` throws as "no connection". The door would then take a pause of the server for a silent GitHub. */
async function inLane<T>(run: () => Promise<T>, { lane }: { lane: NetworkLane }): Promise<T> {
  const call: { lane: NetworkLane; paused?: NetworkPausedError } = { lane };
  try {
    return await currentCall.run(call, run);
  } catch (error) {
    throw call.paused ?? error;
  }
}

/** From now on this process asks GitHub through the dashboard server. Returns the stop function. */
export function useLocalGitHubDoor(from: LocalDoorAsker): () => Promise<void> {
  const socketPath = gitHubSocketPath();
  if (socketPath === null) return async () => undefined;
  const own = { agent: new Agent({ connect: { socketPath } }), from };
  door = own;
  setGitHubTransport({ send: localDoorFetch, around: inLane });
  return async () => {
    if (door === own) {
      door = null;
      setGitHubTransport(null);
    }
    await own.agent.close();
  };
}

/** The server's own looks at these pull requests, one entry for each, or null without an answer. */
export async function askServerForLooks(pullRequests: ReadonlyArray<{ repository: string; number: number }>): Promise<unknown[] | null> {
  if (door === null) return null;
  try {
    const response = await toServer(LOCAL_DOOR.looksPath, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ pullRequests }), signal: AbortSignal.timeout(LOOKS_LIMIT_MS),
    }, door, 'background');
    const answer = response.ok ? await response.json() as unknown : null;
    return Array.isArray(answer) && answer.length === pullRequests.length ? answer : null;
  } catch {
    return null;
  }
}
