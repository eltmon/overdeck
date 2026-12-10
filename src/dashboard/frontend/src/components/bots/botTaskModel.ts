/**
 * PAN-6365 WI-1: the pure model behind the Bots page's task controls. It picks the one sign-in
 * per client id that carries Send a task and Tasks, checks typed file paths, names the bot, maps
 * a task status to its badge and filters report links to http(s). No React here.
 */
import { knownMcpClient } from '@overdeck/contracts';
import type { BotConnection } from './botAttribution';
import type { BotTaskStatus } from './botTasksApi';

/** D-6: the Expires after choices, value = hours. */
export const EXPIRY_CHOICES: ReadonlyArray<{ hours: number; label: string }> = [
  { hours: 1, label: '1 hour' },
  { hours: 6, label: '6 hours' },
  { hours: 24, label: '1 day' },
  { hours: 72, label: '3 days' },
  { hours: 168, label: '7 days' },
];
export const DEFAULT_EXPIRY_HOURS = 168;

/**
 * D-1: the familyId of the task target of each client id: among its sign-ins, the one with the
 * latest `lastUsedAt ?? createdAt` (the server's `candidatesFrom` rule). Connectors are never targets.
 */
export function taskTargetFamilies(connections: readonly BotConnection[]): Set<string> {
  const best = new Map<string, { familyId: string; at: string }>();
  for (const connection of connections) {
    if (connection.kind !== 'sign-in') continue;
    const { clientId, familyId, lastUsedAt, createdAt } = connection.row;
    const at = lastUsedAt ?? createdAt;
    const current = best.get(clientId);
    if (!current || at > current.at) best.set(clientId, { familyId, at });
  }
  return new Set([...best.values()].map((entry) => entry.familyId));
}

const FULL_PATH = /^(\/|[A-Za-z]:[\\/])/;

/** D-4: the non-blank lines, trimmed, or the first line that is not a full path. */
export function parseFilePaths(text: string): { ok: true; paths: string[] } | { ok: false; error: string } {
  const paths: string[] = [];
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (line === '') continue;
    if (!FULL_PATH.test(line)) return { ok: false, error: `Line ${index + 1} is not a full path. Start it with /.` };
    paths.push(line);
  }
  return { ok: true, paths };
}

/** D-10: the name the server stores as `bot_name`. */
export function botDisplayName(clientName: string): string {
  return knownMcpClient(clientName)?.product ?? clientName.trim();
}

/** D-12: badge tone (a BADGE_CLASS key of BotRow.tsx) and text per status. A live task is never green. */
export const STATUS_BADGE: Record<BotTaskStatus, { tone: 'neutral' | 'done' | 'bad'; text: string }> = {
  queued: { tone: 'neutral', text: 'Queued' },
  claimed: { tone: 'neutral', text: 'Claimed' },
  done: { tone: 'done', text: 'Done' },
  failed: { tone: 'bad', text: 'Failed' },
  expired: { tone: 'neutral', text: 'Expired' },
};

/** D-12: the href for an http(s) link, else null. */
export function safeLinkHref(link: string): string | null {
  try {
    const url = new URL(link);
    return url.protocol === 'http:' || url.protocol === 'https:' ? link : null;
  } catch {
    return null;
  }
}
