/**
 * Viewer-side cache of linked machines' Needs-You feeds (PAN-4651 WI-20,
 * D-4651-15, NFR-1).
 *
 * Same trigger rule as the project lists: a full fetch of
 * `GET /api/machines/needs-you` when a link comes online, and one more when a
 * heartbeat's `needsYouHash` differs from the cached hash. Nothing polls. The
 * cache is in memory; `GET /api/fleet/needs-you` serves it for online links.
 *
 * PAN-5111: the last failed fetch per link is remembered (`failureFor`) until a
 * later fetch succeeds, the peer answers 404 (it predates the route), or the
 * link is pruned, so `GET /api/fleet/needs-you` can show "Can't reach" rows.
 */
import { linkedConversationName } from '@overdeck/contracts';

import { linkFetch } from '../../../lib/anywhere/link-client.js';
import type { MachineLink } from '../../../lib/anywhere/link-store.js';
import type { HeartbeatPayload } from './link-heartbeat.js';
import type { NeedsYouAgent } from './agent-snapshots-access.js';

export const MACHINE_NEEDS_YOU_PATH = '/api/machines/needs-you';

export interface LinkedNeedsYou {
  hash: string;
  conversations: Array<Record<string, unknown>>;
  agents: NeedsYouAgent[];
}

/** PAN-5111: the most recent failed Needs-You fetch of one link (ISO times). */
export interface LinkedNeedsYouFailure {
  since: string;
  lastAttemptAt: string;
  reason: string;
}

export interface LinkedNeedsYouSyncDeps {
  fetch: (environmentId: string, path: string, init: { actor: 'operator' }) => Promise<{ status: number; json: unknown }>;
  log: (message: string) => void;
  now: () => number;
}

export interface LinkedNeedsYouSync {
  onConnect(link: MachineLink): Promise<void>;
  onHeartbeat(link: MachineLink, payload: HeartbeatPayload): Promise<void>;
  prune(activeEnvironmentIds: readonly string[]): void;
  feedFor(environmentId: string): LinkedNeedsYou | null;
  /** PAN-5111: the remembered fetch failure, or null after a success, a 404 or a prune. */
  failureFor(environmentId: string): LinkedNeedsYouFailure | null;
}

const OWNER_NAME = /^[^/]+$/;

function decode(json: unknown): LinkedNeedsYou | null {
  const body = json as Partial<LinkedNeedsYou> | null;
  if (!body || typeof body !== 'object' || typeof body.hash !== 'string' || !Array.isArray(body.conversations) || !Array.isArray(body.agents)) return null;
  return {
    hash: body.hash,
    conversations: body.conversations.filter((row): row is Record<string, unknown> =>
      !!row && typeof row === 'object' && typeof (row as { name?: unknown }).name === 'string' && OWNER_NAME.test((row as { name: string }).name)),
    agents: body.agents.filter((agent): agent is NeedsYouAgent =>
      !!agent && typeof agent.id === 'string' && Array.isArray(agent.pendingInputKinds))
      .map((agent) => ({ id: agent.id, issueId: typeof agent.issueId === 'string' ? agent.issueId : null, pendingInputKinds: agent.pendingInputKinds.filter((kind) => typeof kind === 'string'), ...(typeof agent.approvalWaitingSince === 'string' ? { approvalWaitingSince: agent.approvalWaitingSince } : {}) })),
  };
}

export function createLinkedNeedsYouSync(overrides: Partial<LinkedNeedsYouSyncDeps> = {}): LinkedNeedsYouSync {
  const deps: LinkedNeedsYouSyncDeps = {
    fetch: linkFetch,
    log: (message) => console.warn(`[anywhere] ${message}`),
    now: Date.now,
    ...overrides,
  };
  const cache = new Map<string, LinkedNeedsYou>();
  const running = new Map<string, { again: boolean }>();
  const failures = new Map<string, LinkedNeedsYouFailure>();

  function recordFailure(environmentId: string, reason: string): void {
    const at = new Date(deps.now()).toISOString();
    failures.set(environmentId, { since: failures.get(environmentId)?.since ?? at, lastAttemptAt: at, reason });
  }

  async function fetchOnce(link: MachineLink): Promise<void> {
    let response: { status: number; json: unknown };
    try {
      response = await deps.fetch(link.environmentId, MACHINE_NEEDS_YOU_PATH, { actor: 'operator' });
    } catch (error) {
      deps.log(`could not fetch ${link.label}'s Needs-You: ${(error as Error).message}`);
      recordFailure(link.environmentId, (error as Error).message);
      return;
    }
    if (response.status !== 200) {
      if (response.status === 404) {
        failures.delete(link.environmentId);
      } else {
        deps.log(`${link.label} answered ${response.status} for its Needs-You`);
        recordFailure(link.environmentId, `answered ${response.status}`);
      }
      return;
    }
    const feed = decode(response.json);
    if (!feed) {
      deps.log(`${link.label} sent a malformed Needs-You feed`);
      recordFailure(link.environmentId, 'sent a malformed Needs-You feed');
      return;
    }
    cache.set(link.environmentId, feed);
    failures.delete(link.environmentId);
  }

  async function sync(link: MachineLink): Promise<void> {
    const current = running.get(link.environmentId);
    if (current) {
      current.again = true;
      return;
    }
    const state = { again: false };
    running.set(link.environmentId, state);
    try {
      do {
        state.again = false;
        await fetchOnce(link);
      } while (state.again);
    } finally {
      running.delete(link.environmentId);
    }
  }

  return {
    onConnect: (link) => sync(link),
    async onHeartbeat(link, payload) {
      const hash = payload.needsYouHash;
      if (hash === undefined || cache.get(link.environmentId)?.hash === hash) return;
      await sync(link);
    },
    prune(activeEnvironmentIds) {
      const active = new Set(activeEnvironmentIds);
      for (const environmentId of cache.keys()) if (!active.has(environmentId)) cache.delete(environmentId);
      for (const environmentId of failures.keys()) if (!active.has(environmentId)) failures.delete(environmentId);
    },
    feedFor: (environmentId) => cache.get(environmentId) ?? null,
    failureFor: (environmentId) => {
      const failure = failures.get(environmentId);
      return failure ? { ...failure } : null;
    },
  };
}

let current: LinkedNeedsYouSync | null = null;

export function currentLinkedNeedsYou(): LinkedNeedsYouSync | null {
  return current;
}

export function setLinkedNeedsYouSync(sync: LinkedNeedsYouSync | null): void {
  current = sync;
}

/**
 * PAN-7057: linked conversations that wait for approval, by their name here
 * (`@<environment-id>/<name>`), from each link's cached Needs-You feed.
 */
export function linkedApprovalWaits(environmentIds: Iterable<string>, sync: LinkedNeedsYouSync | null = currentLinkedNeedsYou()): ReadonlyMap<string, string> {
  const waits = new Map<string, string>();
  for (const environmentId of environmentIds) {
    for (const row of sync?.feedFor(environmentId)?.conversations ?? []) {
      const since = (row['pendingPermission'] as { since?: unknown } | undefined)?.since;
      if (typeof since === 'string') waits.set(linkedConversationName(environmentId, String(row['name'])), since);
    }
  }
  return waits;
}
