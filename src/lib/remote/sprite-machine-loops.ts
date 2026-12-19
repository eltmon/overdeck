/**
 * Delete Sprites that are gone, idle, or never finished provisioning
 * (PAN-5838 WI-10, FR-7, D-7).
 *
 * `sweepSpriteMachines` runs every 60 s in the deacon child's hygiene
 * scheduler, outside the deacon freeze, over the records in
 * `sprite-machines.json`. It deletes a Sprite, removes its link and forgets its
 * record when:
 *
 * - provisioning never linked it within 30 minutes;
 * - the Sprites API answers 404 (already gone: nothing to delete);
 * - no linked conversation on it has been active for
 *   `remote.sprites.machine_idle_minutes` (default 30, 0 disables).
 *
 * Any other API error keeps the record; a rejected Sprites token is reported
 * per Sprite. A Sprite that hosts a linked work agent which is `starting` or
 * `running` is never removed for idleness. A failed delete keeps the link and
 * the record so the next sweep retries.
 *
 * There is no heartbeat and no watchdog: a Sprite stops billing compute by
 * itself when nothing runs (D-7; the WI-1 spike saw an idle Sprite go `cold`).
 * With no record the sweep builds no Sprites client (NFR-1). The idle clock
 * lives in memory: after a deacon restart the window starts again.
 */
import type { ActivityAudience } from '@overdeck/contracts';
import { emitActivityEntry } from '../activity-logger.js';
import type { SpriteMachineRecord } from '../anywhere/sprites/machine-store.js';
import { listSpriteMachines, removeSpriteMachine } from '../anywhere/sprites/machine-store.js';
import { removeLink } from '../anywhere/link-store.js';
import { loadConfig } from '../config.js';
import { listLinkedConversations } from '../overdeck/linked-conversations.js';
import { hasActiveLinkedConversation, type LinkedConversationActivity } from './fly-machine-loops.js';
import { listActiveRemoteAgentStates } from './remote-agents.js';
import { createSpritesApiClient, isSpritesAuthError, SpritesApiError, type SpritesApiClient } from './sprites-api.js';

const DEFAULT_IDLE_MINUTES = 30;
const UNLINKED_LIMIT_MS = 30 * 60_000;

type LoopApi = Pick<SpritesApiClient, 'getSprite' | 'deleteSprite'>;

export interface SpriteMachineLoopDeps {
  listRecords: () => Promise<SpriteMachineRecord[]>;
  /** Called only when there is at least one record (NFR-1). */
  api: () => Promise<LoopApi>;
  listConversations: () => LinkedConversationActivity[];
  idleMinutes: () => Promise<number>;
  removeLink: (linkId: string) => Promise<unknown>;
  removeRecord: (id: string) => Promise<unknown>;
  activity: (message: string, details: Record<string, unknown>, audience: ActivityAudience) => void;
  now: () => number;
  /** Environments hosting a linked work agent that is `starting` or `running`. */
  activeLinkedAgentEnvironmentIds: () => Set<string>;
}

const defaultDeps: SpriteMachineLoopDeps = {
  listRecords: listSpriteMachines,
  api: async () => createSpritesApiClient((await loadConfig()).remote),
  listConversations: () => listLinkedConversations({ readOnly: true }).map((record) => ({
    environmentId: record.environmentId,
    releasedTo: record.row.releasedTo,
    status: record.row.status,
    lastActivityAt: record.row.lastActivityAt,
  })),
  idleMinutes: async () => (await loadConfig()).remote?.sprites?.machine_idle_minutes ?? DEFAULT_IDLE_MINUTES,
  removeLink,
  removeRecord: removeSpriteMachine,
  activity: (message, details, audience) => emitActivityEntry({ source: 'cloister', level: 'info', audience, message, details: JSON.stringify(details) }),
  now: Date.now,
  activeLinkedAgentEnvironmentIds: () => new Set(listActiveRemoteAgentStates()
    .filter((state) => state.linked === true && state.environmentId)
    .map((state) => state.environmentId!)),
};

/** Record id → when its Sprite was first seen with no active conversation. */
const idleSince = new Map<string, number>();

/** Test seam: no production caller; tests use it to reset the in-memory idle clocks. */
export function _resetSpriteMachineLoopsForTests(): void {
  idleSince.clear();
}

type Verdict = { remove: false } | { remove: true; reason: string; gone: boolean };

/** Why a linked record should go now. Throws only a rejected Sprites token; any other API error keeps it. */
async function verdictFor(
  record: SpriteMachineRecord,
  api: LoopApi,
  deps: SpriteMachineLoopDeps,
  idleMs: number,
  conversations: LinkedConversationActivity[],
  busy: Set<string>,
): Promise<Verdict> {
  try {
    await api.getSprite(record.spriteName);
  } catch (error) {
    if (error instanceof SpritesApiError && error.statusCode === 404) return { remove: true, reason: 'Sprite gone (404)', gone: true };
    if (isSpritesAuthError(error)) throw error;
    return { remove: false };
  }

  if (record.environmentId && busy.has(record.environmentId)) {
    idleSince.delete(record.id);
    return { remove: false };
  }
  if (idleMs <= 0) return { remove: false };
  const now = deps.now();
  if (hasActiveLinkedConversation(record.environmentId, conversations, now, idleMs)) {
    idleSince.delete(record.id);
    return { remove: false };
  }
  const since = idleSince.get(record.id) ?? now;
  idleSince.set(record.id, since);
  return now - since >= idleMs
    ? { remove: true, reason: `no active conversation for ${Math.round(idleMs / 60_000)} min`, gone: false }
    : { remove: false };
}

/** Delete the Sprite (unless already gone), then remove its link and forget its record. */
async function deleteAndForget(
  record: SpriteMachineRecord,
  reason: string,
  gone: boolean,
  api: LoopApi,
  deps: SpriteMachineLoopDeps,
): Promise<string> {
  if (!gone) {
    try {
      await api.deleteSprite(record.spriteName, { org: record.org, spriteId: record.spriteId });
    } catch (error) {
      const detail = isSpritesAuthError(error) ? 'Sprites token rejected' : (error as Error).message;
      return `could not delete ${record.label} (${reason}): ${detail}; will retry`;
    }
  }
  if (record.linkId !== null) await deps.removeLink(record.linkId);
  await deps.removeRecord(record.id);
  idleSince.delete(record.id);
  deps.activity(`Destroyed Sprite ${record.label}: ${reason}`, { spriteName: record.spriteName, org: record.org, linkId: record.linkId, reason }, 'feed');
  return `destroyed ${record.label}: ${reason}`;
}

/** FR-7: delete, unlink and forget Sprites that are gone, idle, or never finished provisioning. */
export async function sweepSpriteMachines(overrides: Partial<SpriteMachineLoopDeps> = {}): Promise<string[]> {
  const deps = { ...defaultDeps, ...overrides };
  const records = await deps.listRecords();
  if (records.length === 0) return [];
  let api: LoopApi;
  try {
    api = await deps.api();
  } catch (error) {
    return [`could not check ${records.length} Sprite(s): ${(error as Error).message}`];
  }
  const idleMs = Math.max(0, await deps.idleMinutes()) * 60_000;
  const conversations = idleMs > 0 ? deps.listConversations() : [];
  const busy = deps.activeLinkedAgentEnvironmentIds();
  const lines: string[] = [];

  for (const record of records) {
    let verdict: Verdict;
    if (record.linkId === null) {
      verdict = deps.now() - Date.parse(record.createdAt) >= UNLINKED_LIMIT_MS
        ? { remove: true, reason: 'provisioning never linked it', gone: false }
        : { remove: false };
    } else {
      try {
        verdict = await verdictFor(record, api, deps, idleMs, conversations, busy);
      } catch (error) {
        if (!isSpritesAuthError(error)) throw error;
        lines.push(`could not check ${record.label}: Sprites token rejected`);
        continue;
      }
    }
    if (!verdict.remove) continue;
    lines.push(await deleteAndForget(record, verdict.reason, verdict.gone, api, deps));
  }
  return lines;
}
