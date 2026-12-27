/**
 * PAN-7439: the local door to GitHub, `<OVERDECK_HOME>/sockets/github.sock`. The Deacon and the verification workers
 * send their requests here, and they leave over the one connection of this process.
 *
 * It answers plain HTTP for `api.github.com`. The asker brings its own token, has asked the budget and writes its own
 * ledger line; here the request only takes its turn. The answer says how many requests and connections it cost.
 * An answer goes out whole or not at all. The socket has mode 0600: who can open it could also run `gh`.
 */
import { chmod, mkdir, unlink } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { connect } from 'node:net';
import { dirname } from 'node:path';

import { lookAtPullRequests } from '../../lib/cloister/pr-facts-preview.js';
import { PULL_REQUESTS_PER_QUERY, type PullRequestRef } from '../../lib/cloister/pull-request-batch.js';
import { connectedFetch, withGitHubConnection } from '../../lib/github-quota/connection.js';
import { GITHUB_API_HOST } from '../../lib/github-quota/github-door.js';
import { gitHubSocketPath, LOCAL_DOOR } from '../../lib/github-quota/local-door-protocol.js';
import { isCertificateFailure, isConnectionFailure } from '../../lib/network/failure.js';
import { networkCall, NetworkPausedError, type NetworkLane } from '../../lib/network/network-call.js';
import { addToWireTally, newWireTally, withWireTally, type WireTally } from '../../lib/network/wire-count.js';

/** Shorter than the time limits of the askers: waiting here must not look like a GitHub that does not answer. */
const WAIT_FOR_TURN_MS = 20_000;
const BUSY_RETRY_MS = 30_000;
const LANES: ReadonlySet<unknown> = new Set<NetworkLane>(['foreground', 'pulse', 'background']);
/** They belong to one connection, or `fetch` sets them itself. */
const OWN_HEADERS = /^(?:x-overdeck-.*|host|connection|keep-alive|transfer-encoding|content-length|content-encoding|accept-encoding|expect|sec-fetch-.*)$/;

export interface GitHubAnswer { status: number; headers: Array<[name: string, value: string]>; body: Buffer }
interface GitHubQuestion { method: string; path: string; headers: Record<string, string>; body: Buffer | null; lane: NetworkLane; signal: AbortSignal }

/** Sends it when its turn comes. `NetworkPausedError`: it was not sent. */
async function askGitHub({ method, path, headers, body, lane, signal }: GitHubQuestion): Promise<GitHubAnswer> {
  const wait = new AbortController();
  const timer = setTimeout(() => wait.abort(new NetworkPausedError(GITHUB_API_HOST, 'busy', Date.now() + BUSY_RETRY_MS)), WAIT_FOR_TURN_MS);
  try {
    return await networkCall({ host: GITHUB_API_HOST, lane, signal: AbortSignal.any([signal, wait.signal]), slots: 'connection', maxWaitMs: Infinity }, () => {
      clearTimeout(timer);
      return withGitHubConnection(async () => {
        const answer = await connectedFetch(`https://${GITHUB_API_HOST}${path}`, { method, headers, signal, ...(body ? { body: new Uint8Array(body) } : {}) });
        // `fetch` has unpacked the body, so its length and encoding are not GitHub's.
        return { status: answer.status, headers: [...answer.headers].filter(([name]) => !OWN_HEADERS.test(name)), body: Buffer.from(await answer.arrayBuffer()) };
      }, { onlyFirst: lane !== 'foreground' });
    });
  } finally {
    clearTimeout(timer);
  }
}

async function bodyOf(request: IncomingMessage): Promise<Buffer | null> {
  const parts: Buffer[] = [];
  for await (const part of request) parts.push(part as Buffer);
  return parts.length === 0 ? null : Buffer.concat(parts);
}

/** Aborts when the asker leaves before it has its answer. */
function whenGone(response: ServerResponse): AbortSignal {
  const gone = new AbortController();
  response.once('close', () => { if (!response.writableFinished) gone.abort(); });
  return gone.signal;
}

const headersOf = (request: IncomingMessage): Record<string, string> => Object.fromEntries(
  Object.entries(request.headers).flatMap(([name, value]) => (value === undefined || OWN_HEADERS.test(name) ? [] : [[name, [value].flat().join(', ')]])),
);

const codeOf = (error: unknown): string => {
  for (let current = error; typeof current === 'object' && current !== null; current = (current as { cause?: unknown }).cause) {
    const { code } = current as { code?: unknown };
    if (typeof code === 'string' && /^\w+$/.test(code)) return code;
  }
  return 'UND_ERR_SOCKET';
};

const sentHeader = ({ requests, connections }: WireTally): Record<string, string> => ({ [LOCAL_DOOR.sent]: `${requests},${connections}` });

/** A request of the Deacon or a worker. */
async function forward(request: IncomingMessage, response: ServerResponse, lane: NetworkLane): Promise<void> {
  const signal = whenGone(response);
  const body = await bodyOf(request);
  const tally = newWireTally();
  try {
    const answer = await withWireTally(tally, () => askGitHub({ method: request.method!, path: request.url!, headers: headersOf(request), body, lane, signal }));
    response.writeHead(answer.status, [...answer.headers, ...Object.entries(sentHeader(tally))].flat()).end(answer.body);
  } catch (error) {
    if (signal.aborted) {
      // The asker cannot count it any more.
      if (tally.requests > 0) addToWireTally(tally);
    } else if (error instanceof NetworkPausedError) {
      response.writeHead(503, { [LOCAL_DOOR.paused]: `${error.reason},${Date.parse(error.until)}` }).end();
    } else if (isConnectionFailure(error) || isCertificateFailure(error)) {
      response.writeHead(502, { [LOCAL_DOOR.failed]: codeOf(error), ...sentHeader(tally) }).end();
    } else throw error;
  }
}

/** The looks of this process at pull requests, for the Deacon. */
async function answerLooks(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const { pullRequests } = JSON.parse(String(await bodyOf(request))) as { pullRequests: PullRequestRef[] };
  if (pullRequests.length > PULL_REQUESTS_PER_QUERY) throw new Error(`more than ${PULL_REQUESTS_PER_QUERY} pull requests`);
  response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(await lookAtPullRequests(pullRequests)));
}

async function answer(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const lane = request.headers[LOCAL_DOOR.lane];
  if (request.headers.host !== LOCAL_DOOR.host || !LANES.has(lane)) response.writeHead(503).end();
  else if (request.url === LOCAL_DOOR.looksPath) await answerLooks(request, response);
  else await forward(request, response, lane as NetworkLane);
}

function isServed(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = connect(path);
    probe.once('connect', () => { probe.destroy(); resolve(true); });
    probe.once('error', () => resolve(false));
  });
}

/** Serves the socket. Returns the stop function, which lets running requests end. Without a socket every asker asks GitHub itself. */
export async function startGitHubSocket(): Promise<() => Promise<void>> {
  const path = gitHubSocketPath();
  if (path === null) {
    console.warn('[github-socket] the path of the socket is too long; the Deacon and the agents ask GitHub themselves');
    return async () => undefined;
  }
  // Others keep their sockets there too, so its mode stays as it is.
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  if (await isServed(path)) {
    console.warn(`[github-socket] ${path} is served by another process; not binding it`);
    return async () => undefined;
  }
  await unlink(path).catch(() => undefined);
  const server = createServer((request, response) => {
    answer(request, response).catch((error: unknown) => {
      console.warn(`[github-socket] ${request.method} failed: ${error instanceof Error ? error.message : String(error)}`);
      if (response.headersSent) response.destroy();
      else response.writeHead(500).end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, resolve);
  });
  await chmod(path, 0o600);
  server.on('error', (error) => console.warn(`[github-socket] ${error.message}`));
  // Node removes the file when it closes the server.
  return () => new Promise((resolve) => {
    server.close(() => resolve());
    server.closeIdleConnections();
  });
}
