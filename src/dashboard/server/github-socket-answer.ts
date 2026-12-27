/** PAN-7439: what both kinds of askers of the local door to GitHub share (`github-socket.ts`, `github-socket-agents.ts`). */
import type { IncomingMessage } from 'node:http';

import { GITHUB_API_HOST } from '../../lib/github-quota/github-door.js';
import { NetworkPausedError } from '../../lib/network/network-call.js';

const WAIT_FOR_TURN_MAX_MS = 20_000;
const BUSY_RETRY_MS = 30_000;
/** They belong to one connection, or `fetch` sets them itself. */
const OWN_HEADERS = /^(?:x-overdeck-.*|host|connection|keep-alive|transfer-encoding|content-length|content-encoding|accept-encoding|expect|sec-fetch-.*)$/;

export interface GitHubAnswer { status: number; headers: Array<[name: string, value: string]>; body: Buffer }

/** The whole answer. `fetch` has unpacked the body, so its length and encoding are not GitHub's. */
export async function wholeAnswer(response: Response): Promise<GitHubAnswer> {
  const headers: GitHubAnswer['headers'] = [];
  response.headers.forEach((value, name) => { if (!OWN_HEADERS.test(name)) headers.push([name, value]); });
  return { status: response.status, headers, body: Buffer.from(await response.arrayBuffer()) };
}

/**
 * Gives the call up, unsent, when its turn does not come in time. `call` runs `atTurn` as soon as it has its turn.
 * The limit of an asker runs while its call waits here. Its end would look like a GitHub that does not answer, so the
 * call waits for half of it at most, and GitHub has the other half.
 */
export async function withinTurnLimit<T>(call: (signal: AbortSignal, atTurn: () => void) => Promise<T>, askerLimitMs = Infinity): Promise<T> {
  const wait = new AbortController();
  const timer = setTimeout(() => wait.abort(new NetworkPausedError(GITHUB_API_HOST, 'busy', Date.now() + BUSY_RETRY_MS)), Math.min(WAIT_FOR_TURN_MAX_MS, askerLimitMs / 2));
  try {
    return await call(wait.signal, () => { clearTimeout(timer); });
  } finally {
    clearTimeout(timer);
  }
}

export async function bodyOf(request: IncomingMessage): Promise<Buffer | null> {
  const parts: Buffer[] = [];
  for await (const part of request) parts.push(part as Buffer);
  return parts.length === 0 ? null : Buffer.concat(parts);
}

/** The headers that go on to GitHub. */
export const headersOf = (request: IncomingMessage): Record<string, string> => Object.fromEntries(
  Object.entries(request.headers).flatMap(([name, value]) => (value === undefined || OWN_HEADERS.test(name) ? [] : [[name, [value].flat().join(', ')]])),
);
