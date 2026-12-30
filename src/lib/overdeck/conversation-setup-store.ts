/**
 * PAN-8132: the messages of a conversation that waits until setup is done. Non-null `setup_wait`
 * means it waits. Ending or archiving the row clears the column (`conversations.ts`,
 * `conversation-lifecycle-rows.ts`), so a message of a stopped conversation is never sent.
 */
import type { InstallableCodingAgent } from '../coding-agent-install.js';
import { getOverdeckDatabase } from './infra.js';

export interface SetupBlocker {
  blocker: 'tools' | 'coding-agent' | 'sign-in';
  /** The coding agent the person has to install or sign in to; null for `tools`. */
  agent: InstallableCodingAgent | null;
}
/** What a list row says of the wait: never the text. */
export interface SetupWait extends SetupBlocker {
  /** ISO time. */
  since: string;
}
interface StoredSetupWait extends SetupWait {
  messages: string[];
}

const WAITS = "setup_wait IS NOT NULL AND status = 'active' AND archived_at IS NULL";

function readStored(name: string): StoredSetupWait | null {
  const row = getOverdeckDatabase()
    .prepare(`SELECT setup_wait FROM conversations WHERE name = ? AND ${WAITS}`)
    .get<{ setup_wait: string }>(name);
  return row ? JSON.parse(row.setup_wait) as StoredSetupWait : null;
}

const write = (name: string, wait: StoredSetupWait | null): void => {
  getOverdeckDatabase().prepare('UPDATE conversations SET setup_wait = ? WHERE name = ?').run(wait && JSON.stringify(wait), name);
};

const withoutText = ({ blocker, agent, since }: StoredSetupWait): SetupWait => ({ blocker, agent, since });

export function keepForSetup(name: string, { blocker, agent }: SetupBlocker, message: string, since = new Date()): void {
  write(name, { blocker, agent, messages: message ? [message] : [], since: since.toISOString() });
}

export function readSetupWait(name: string): SetupWait | null {
  const wait = readStored(name);
  return wait && withoutText(wait);
}

/** False when the conversation does not wait (any more). */
export function appendSetupMessage(name: string, message: string): boolean {
  return changeStored(name, (wait) => ({ ...wait, messages: [...wait.messages, message] }));
}

/** The next thing in the way. False when it is the same one, or the conversation does not wait any more. */
export function updateSetupBlocker(name: string, { blocker, agent }: SetupBlocker): boolean {
  return changeStored(name, (wait) => (wait.blocker === blocker && wait.agent === agent ? null : { ...wait, blocker, agent }));
}

function changeStored(name: string, change: (wait: StoredSetupWait) => StoredSetupWait | null): boolean {
  return getOverdeckDatabase().transaction((): boolean => {
    const wait = readStored(name);
    const next = wait && change(wait);
    if (!next) return false;
    write(name, next);
    return true;
  })();
}

/** Atomic: returns the messages and clears them, or null when the conversation does not wait. */
export function claimSetupMessages(name: string): string[] | null {
  return getOverdeckDatabase().transaction((): string[] | null => {
    const wait = readStored(name);
    if (!wait) return null;
    write(name, null);
    return wait.messages;
  })();
}

/** Every conversation that waits, by name. */
export function listSetupWaits(): Map<string, SetupWait> {
  const rows = getOverdeckDatabase()
    .prepare(`SELECT name, setup_wait FROM conversations WHERE ${WAITS}`)
    .all<{ name: string; setup_wait: string }>();
  return new Map(rows.map((row) => [row.name, withoutText(JSON.parse(row.setup_wait) as StoredSetupWait)]));
}
