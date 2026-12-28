/**
 * PAN-7712: takes a settled conversation and the root of its thread out of
 * Settled, whatever settled it (merge, by hand, idle).
 *
 * `withMessageOrigin` loads this module in every process that delivers a
 * message, so it imports nothing that leads back to the delivery code. The
 * conversation list does; the dashboard server therefore registers a listener
 * (services/conversation-sweeps.ts) that refreshes the list and tells clients.
 */
import { displayRootNameOf } from './conversation-groups.js';
import { wakeSettledConversation } from './conversation-triage-store.js';
import { getConversationByAgentId, listConversations } from './conversations.js';

type WokenListener = (names: readonly string[]) => void;

const listeners = new Set<WokenListener>();

/** Calls `listener` with the names each wake changed. Returns the way to stop. */
export function onConversationsWoken(listener: WokenListener): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

function warn(what: string, error: unknown): void {
  console.warn(`[conversation-wake] ${what}: ${error instanceof Error ? error.message : String(error)}`);
}

function tellListeners(names: readonly string[]): void {
  for (const listener of listeners) {
    try {
      listener(names);
    } catch (error) {
      warn(`a listener failed for ${names.join(', ')}`, error);
    }
  }
}

/** Wakes the row a name or session means, and its root. Returns the names that changed. Never throws. */
export function wakeConversation(nameOrSession: string, nowMs: number = Date.now()): string[] {
  let changed: string[];
  try {
    const row = getConversationByAgentId(nameOrSession);
    if (!row) return [];
    const thread = new Set([row.name, displayRootNameOf(row.name, listConversations())]);
    changed = [...thread].filter((name) => wakeSettledConversation(name, nowMs));
  } catch (error) {
    warn(`${nameOrSession} not woken`, error);
    return [];
  }
  if (changed.length > 0) tellListeners(changed);
  return changed;
}

/** Ends exactly the settle of `settledAtMs` on a root: a later one, for example by hand, stays. */
export function wakeSettledRoot(name: string, nowMs: number, settledAtMs: number): boolean {
  if (!wakeSettledConversation(name, nowMs, settledAtMs)) return false;
  tellListeners([name]);
  return true;
}
