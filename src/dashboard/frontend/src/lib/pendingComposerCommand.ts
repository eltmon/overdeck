/**
 * PAN-6034 (FR-2): carries a `/pan` command typed on Home into the new
 * conversation's composer across the hard navigation to `/conv/<name>`, the
 * way `components/home/pendingTerminal.ts` carries a terminal command. Home
 * saves the command as the conversation's composer draft and writes this
 * record; the conversation composer sends its draft through its own submit
 * path once the session is alive, so results, confirmations and `ui` actions
 * behave as if the command were typed there.
 */

import { saveDraft } from './composerDraft';

export const PENDING_COMPOSER_COMMAND_KEY = 'overdeck:pending-composer-command';
export const PENDING_COMPOSER_COMMAND_MAX_AGE_MS = 120_000;

interface PendingComposerCommandRecord {
  conversationName: string;
  command: string;
  at: number;
}

function readRecord(): PendingComposerCommandRecord | null {
  try {
    const raw = sessionStorage.getItem(PENDING_COMPOSER_COMMAND_KEY);
    if (!raw) return null;
    return JSON.parse(raw) as PendingComposerCommandRecord;
  } catch {
    return null;
  }
}

function clearRecord(): void {
  try {
    sessionStorage.removeItem(PENDING_COMPOSER_COMMAND_KEY);
  } catch {
    // ignore
  }
}

/** Store the hand-off. Returns false when storage is unavailable. */
export function writePendingComposerCommand(entry: { conversationName: string; command: string }): boolean {
  try {
    const record: PendingComposerCommandRecord = { conversationName: entry.conversationName, command: entry.command, at: Date.now() };
    sessionStorage.setItem(PENDING_COMPOSER_COMMAND_KEY, JSON.stringify(record));
    return true;
  } catch {
    return false;
  }
}

/** PAN-7493: leave a `/pan` command to a new conversation. Call it before the conversation opens: its composer reads the draft once. */
export function handOverComposerCommand(conversationName: string, command: string): void {
  saveDraft(conversationName, command);
  writePendingComposerCommand({ conversationName, command });
}

/** Read and delete the hand-off for `conversationName`. A record for another
 * conversation is left untouched; a stale record is deleted but not returned. */
export function takePendingComposerCommand(conversationName: string): string | null {
  const record = readRecord();
  if (!record || record.conversationName !== conversationName) return null;
  clearRecord();
  if (Date.now() - record.at >= PENDING_COMPOSER_COMMAND_MAX_AGE_MS) return null;
  return record.command;
}
