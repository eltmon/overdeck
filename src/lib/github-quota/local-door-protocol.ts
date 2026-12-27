/** PAN-7439: what the two ends of the local door to GitHub agree on. `github-socket.ts` serves it, `local-door-client.ts` asks. */
import { join } from 'node:path';

import { getOverdeckHome } from '../paths.js';

/** macOS allows 104 bytes for the path of a socket, Linux 108. */
const PATH_BYTES_MAX = 100;

/** Outside `agent-api/`, whose socket isolated agents are given; their policy masks `sockets/`. Null: the path is too long to bind. */
export function gitHubSocketPath(): string | null {
  const path = join(getOverdeckHome(), 'sockets', 'github.sock');
  return Buffer.byteLength(path) > PATH_BYTES_MAX ? null : path;
}

/** What the `gh` of an agent hears when it must ask GitHub itself. The shim looks for it. */
export const ASK_DIRECTLY = 'overdeck-ask-directly';
/** An agent id that may become part of a token and the name of a file. */
export const AGENT_ID = /^[A-Za-z0-9_-]+$/;
/** How old the answer is that this agent just got, in seconds. The server writes it, the shim shows and removes it. */
export const askedAgeFile = (agent: string): string => join(getOverdeckHome(), 'github-quota', 'asks', agent);

export type LocalDoorAsker = 'deacon' | 'worker';

export const LOCAL_DOOR = {
  /** The host of an Overdeck process; not GitHub's name, so that `wire-count.ts` does not take the socket for GitHub. `gh` says `api.github.com`. */
  host: 'overdeck-github',
  /** Request: who asks, and in which lane. */
  from: 'x-overdeck-from',
  lane: 'x-overdeck-lane',
  /** Request: how long the asker still waits, in ms, when it has a limit. */
  limit: 'x-overdeck-limit',
  /** Answer: `<requests>,<connections>` that this call sent to GitHub. On every answer of a call that was sent. */
  sent: 'x-overdeck-sent',
  /** Answer 503: not sent. `<reason>,<until in ms>` of the `NetworkPausedError`. */
  paused: 'x-overdeck-paused',
  /** Answer 502: sent, and no answer came. The code of the error. */
  failed: 'x-overdeck-failed',
  /** `POST` with `{ pullRequests: [{ repository, number }] }`, at most 20. */
  looksPath: '/overdeck/pull-requests',
} as const;
