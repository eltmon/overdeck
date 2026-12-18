/**
 * Team presence of shared projects (PRD PAN-6521 D-10): who is looking at a project right now, and which tasks.
 *
 * In memory only, in the primary dashboard process; never on disk, and a restart forgets every entry. An entry is
 * keyed by (principal key, project key, issue id or null) and holds the principal's login and the time of its last
 * heartbeat. Clients send `here` every 20 s while a Team panel is visible and `gone` when it unmounts; a closed tab,
 * a lost network or a sleeping laptop sends nothing, so an entry older than PRESENCE_TTL_MS is deleted on the next
 * read. Who may see whom (opt-in, access) is decided by `factory-social.ts`, not here.
 *
 * Not to be confused with agent session presence (`session-presence.ts`), Shared Sessions room presence
 * (`PresencePayload`) or machine presence in the overdeck.ai directory.
 *
 * Pure: no I/O, no timers. Every call takes the current time.
 */
import type { SocialPrincipalKey } from '../../../lib/teams/team-social.js';

export const PRESENCE_TTL_MS = 60_000;

export interface PresencePeer {
  key: SocialPrincipalKey;
  login: string | null;
  /** The principal's visible tasks in the project: the non-null issue ids, sorted. */
  issueIds: string[];
  lastSeenMs: number;
}

export interface TeamPresence {
  here(key: SocialPrincipalKey, login: string | null, projectKey: string, issueId: string | null, nowMs: number): void;
  gone(key: SocialPrincipalKey, projectKey: string, issueId: string | null): void;
  clearPrincipal(key: SocialPrincipalKey): void;
  /** Fresh entries of the project grouped by principal (issueIds: the non-null issue ids, sorted), minus `exclude`. Deletes entries older than PRESENCE_TTL_MS. */
  peers(projectKey: string, nowMs: number, exclude?: SocialPrincipalKey): PresencePeer[];
}

interface PresenceEntry {
  key: SocialPrincipalKey;
  projectKey: string;
  issueId: string | null;
  login: string | null;
  lastSeenMs: number;
}

function entryKey(key: SocialPrincipalKey, projectKey: string, issueId: string | null): string {
  // JSON keeps the three parts apart whatever characters they hold.
  return JSON.stringify([key, projectKey, issueId]);
}

export function createTeamPresence(): TeamPresence {
  const entries = new Map<string, PresenceEntry>();
  return {
    here(key, login, projectKey, issueId, nowMs) {
      entries.set(entryKey(key, projectKey, issueId), { key, projectKey, issueId, login, lastSeenMs: nowMs });
    },
    gone(key, projectKey, issueId) {
      entries.delete(entryKey(key, projectKey, issueId));
    },
    clearPrincipal(key) {
      for (const [id, entry] of entries) if (entry.key === key) entries.delete(id);
    },
    peers(projectKey, nowMs, exclude) {
      const byPrincipal = new Map<SocialPrincipalKey, PresencePeer>();
      for (const [id, entry] of entries) {
        if (entry.projectKey !== projectKey) continue;
        if (nowMs - entry.lastSeenMs > PRESENCE_TTL_MS) {
          entries.delete(id);
          continue;
        }
        if (entry.key === exclude) continue;
        const peer = byPrincipal.get(entry.key);
        if (!peer) {
          byPrincipal.set(entry.key, { key: entry.key, login: entry.login, issueIds: entry.issueId === null ? [] : [entry.issueId], lastSeenMs: entry.lastSeenMs });
          continue;
        }
        if (entry.issueId !== null) peer.issueIds.push(entry.issueId);
        if (entry.lastSeenMs >= peer.lastSeenMs) {
          peer.lastSeenMs = entry.lastSeenMs;
          peer.login = entry.login;
        }
      }
      const peers = [...byPrincipal.values()];
      for (const peer of peers) peer.issueIds.sort();
      return peers.sort((a, b) => (a.login ?? '').localeCompare(b.login ?? '') || a.key.localeCompare(b.key));
    },
  };
}

let singleton: TeamPresence | undefined;

/** The process singleton. */
export function teamPresence(): TeamPresence {
  singleton ??= createTeamPresence();
  return singleton;
}
