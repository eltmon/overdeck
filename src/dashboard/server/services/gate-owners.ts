/**
 * Who the owner of this Overdeck is in GitHub, Jira and Rally, for the approval gate (PAN-7892, PAN-7881 D-4).
 *
 * The owner is known by id and never by name: in GitHub the account signed in to overdeck.ai, else the `gh` login;
 * in Jira and Rally the user whose key Overdeck uses. Nothing here throws. When an id cannot be read it is null,
 * and then everybody waits, the owner too.
 *
 * A Jira or Rally id is kept in memory for one hour, so a key of another user counts at the latest after that
 * hour. A failure is never kept. `ghLogin` keeps its own answer.
 *
 * This file imports nothing from its folder: `approval-gate-facts.ts` imports it, and the services import the gate.
 */
import { Effect } from 'effect';

import { readAccount } from '../../../lib/account/store.js';
import { ghLogin } from '../../../lib/github-quota/gh-login.js';
import type { JiraTracker } from '../../../lib/tracker/jira.js';

export const OWNER_KEPT_MS = 3_600_000;

export interface GateOwner {
  /** Null when it cannot be read. */
  readonly id: string | null;
  readonly name: string | null;
}

type OwnerKey = 'rally' | `jira:${string}`;

const UNREAD: GateOwner = { id: null, name: null };
const kept = new Map<OwnerKey, { readonly owner: GateOwner & { readonly id: string }; readonly at: number }>();

async function keptOwner(key: OwnerKey, read: () => Promise<GateOwner>): Promise<GateOwner> {
  const known = kept.get(key);
  if (known !== undefined && Date.now() - known.at < OWNER_KEPT_MS) return known.owner;
  try {
    const { id, name } = await read();
    if (id === null || id === '') return UNREAD;
    const owner = { id, name };
    kept.set(key, { owner, at: Date.now() });
    return owner;
  } catch {
    return UNREAD;
  }
}

export async function githubOwner(): Promise<GateOwner> {
  try {
    const account = await readAccount();
    if (account !== null && account.githubId !== null) return { id: String(account.githubId), name: account.githubLogin };
    const login = await ghLogin({ caller: 'app-rest' });
    return login === null ? UNREAD : { id: String(login.id), name: login.login };
  } catch {
    return UNREAD;
  }
}

/** `site` is the site of the trigger's project, which the tracker belongs to. */
export function jiraOwner(site: string, tracker: Pick<JiraTracker, 'currentUser'>): Promise<GateOwner> {
  return keptOwner(`jira:${site}`, () => Effect.runPromise(tracker.currentUser()));
}

export function rallyOwner(port: { currentUser(): Promise<string | null> }): Promise<GateOwner> {
  return keptOwner('rally', async () => ({ id: await port.currentUser(), name: null }));
}

/** The id that was read last, however long ago. Null when none was read since the start. */
export function lastKnownOwnerId(key: OwnerKey): string | null {
  return kept.get(key)?.owner.id ?? null;
}

/** Forgets every id (tests only). */
export function resetGateOwnersForTests(): void {
  kept.clear();
}
