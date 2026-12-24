/**
 * Which messages a server process may have given to an agent (PAN-7275).
 *
 * The receipts (`conversation-message-receipts.ts`) live in memory, so a server
 * that starts after a crash knows nothing about the sends of the one before it.
 * One line per message, written just before the first step that cannot be undone
 * (the paste, a control-channel send, a command), tells it the one thing it needs:
 * no line means that nothing happened yet, so the message can still be delivered.
 *
 * The write is synchronous on purpose. It is one short line, and the step after it
 * must not start before the line is with the operating system. That survives a
 * crash of the server. A crash of the machine ends the agents' terminals as well.
 */
import { appendFileSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { getOverdeckHome } from '../../../lib/paths.js';

/** As long as a receipt lives: an older retry is refused in any case. */
const KEEP_MS = 24 * 60 * 60 * 1_000;

export interface MessageCommits {
  /** Call before the step. Never throws: a full disk must not stop messages. */
  note(key: string): void;
  /** Whether `key` may have been delivered; null when that cannot be read. */
  mayHaveDelivered(key: string): boolean | null;
}

/** `path` is read once, before the first line of this process or on the first question. */
export function createMessageCommits(path: () => string = () => join(getOverdeckHome(), 'conversation-message-commits.jsonl')): MessageCommits {
  let earlier: Set<string> | null = null;

  const load = (): Set<string> | null => {
    let text: string;
    try {
      text = readFileSync(path(), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Set();
      console.error('[message-commits] the list could not be read:', error);
      return null;
    }
    const lines = text.split('\n').filter(Boolean);
    const kept = lines.filter((line) => {
      try {
        return Date.now() - (JSON.parse(line) as [number, string])[0] < KEEP_MS;
      } catch {
        return false; // the end of a line that a crash cut off: its step never started
      }
    });
    if (kept.length < lines.length) {
      // Never in place: a crash halfway would lose lines, and a missing line means "deliver it".
      try {
        const next = `${path()}.next`;
        writeFileSync(next, kept.map((line) => `${line}\n`).join(''));
        renameSync(next, path());
      } catch (error) {
        console.error('[message-commits] the list could not be shortened:', error);
      }
    }
    return new Set(kept.map((line) => (JSON.parse(line) as [number, string])[1]));
  };

  return {
    // The newline first: a line that a crash cut off does not swallow this one.
    note: (key) => {
      earlier ??= load();
      earlier?.add(key); // this process may have dropped the receipt when it is asked again
      try {
        appendFileSync(path(), `\n${JSON.stringify([Date.now(), key])}\n`);
      } catch (error) {
        console.error('[message-commits] a delivery could not be noted:', error);
      }
    },
    mayHaveDelivered: (key) => {
      earlier ??= load();
      return earlier?.has(key) ?? null;
    },
  };
}
