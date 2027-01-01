/**
 * PAN-7143: the browser's copy of a new conversation's first message, kept until the transcript contains it.
 *
 * Every local create path that sends a first message stores a record under the new
 * conversation's name. The panel shows it as the first timeline row until the transcript
 * has the message. The record lives in memory and in localStorage, so it survives a
 * page load, a reload and the hand-off from a pane window. It is separate from the
 * composer outbox (composerStore): it has no timer and no resend, so it can never send
 * the message a second time.
 */
import { useSyncExternalStore } from 'react';
import { attachmentMention, sentSkillForms } from '@overdeck/contracts';

export interface FirstMessageRecord {
  /** The submitted text, without attachment lines. */
  body: string;
  /** Attachment paths after the create moved them. */
  attachments: string[];
  createdAt: string;
  /** The server keeps the first message of this conversation, so a missing kept text means a cancelled one (PAN-8248). */
  kept?: true;
}

const KEY_PREFIX = 'overdeck:first-message:';
export const FIRST_MESSAGE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const records = new Map<string, FirstMessageRecord>();
const listeners = new Set<() => void>();

function storageKey(name: string): string {
  return `${KEY_PREFIX}${name}`;
}

function notify(): void {
  for (const listener of listeners) listener();
}

function parseRecord(raw: string | null): FirstMessageRecord | null {
  if (raw === null) return null;
  try {
    const value = JSON.parse(raw) as Partial<FirstMessageRecord> | null;
    if (
      !value
      || typeof value.body !== 'string'
      || typeof value.createdAt !== 'string'
      || !Array.isArray(value.attachments)
      || !value.attachments.every((path) => typeof path === 'string')
    ) {
      return null;
    }
    return { body: value.body, attachments: value.attachments, createdAt: value.createdAt, ...(value.kept === true ? { kept: true } : {}) };
  } catch {
    return null;
  }
}

/** Delete stored records older than FIRST_MESSAGE_MAX_AGE_MS, and any that do not parse. */
function sweepStoredRecords(now: number): void {
  try {
    const stale: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key?.startsWith(KEY_PREFIX)) continue;
      const record = parseRecord(localStorage.getItem(key));
      const created = record ? Date.parse(record.createdAt) : Number.NaN;
      if (!record || !Number.isFinite(created) || now - created > FIRST_MESSAGE_MAX_AGE_MS) stale.push(key);
    }
    for (const key of stale) {
      localStorage.removeItem(key);
      records.delete(key.slice(KEY_PREFIX.length));
    }
  } catch {
    // Storage unavailable
  }
}

export function rememberFirstMessage(
  /** The create answer. Every server that keeps first messages sends `startWait`, also as null. */
  created: { name: string; createdAt?: string; attachments?: string[]; startWait?: unknown },
  sent: { text?: string; attachments?: readonly string[] },
): void {
  const moved = created.attachments ?? [];
  let body = (sent.text ?? '').trim();
  // Browser notes name their screenshots by draft path; the server makes the same replacement.
  (sent.attachments ?? []).forEach((draftPath, i) => {
    const movedPath = moved[i];
    if (movedPath && draftPath && draftPath !== movedPath) body = body.split(draftPath).join(movedPath);
  });
  if (!body && moved.length === 0) return;
  sweepStoredRecords(Date.now());
  const record: FirstMessageRecord = {
    body,
    attachments: [...moved],
    createdAt: created.createdAt ?? new Date().toISOString(),
    ...('startWait' in created ? { kept: true } : {}),
  };
  records.set(created.name, record);
  try {
    localStorage.setItem(storageKey(created.name), JSON.stringify(record));
  } catch {
    // Storage full or unavailable: the in-memory record still works in this page.
  }
  notify();
}

/** The record for one conversation, or null. Returns the same object on every call. */
export function readFirstMessage(name: string): FirstMessageRecord | null {
  if (!name) return null;
  const cached = records.get(name);
  if (cached) return cached;
  let stored: FirstMessageRecord | null = null;
  try {
    stored = parseRecord(localStorage.getItem(storageKey(name)));
  } catch {
    return null;
  }
  // A miss is not cached: a pane window may write the record later.
  if (stored) records.set(name, stored);
  return stored;
}

export function forgetFirstMessage(name: string): void {
  let removed = records.delete(name);
  try {
    if (localStorage.getItem(storageKey(name)) !== null) {
      localStorage.removeItem(storageKey(name));
      removed = true;
    }
  } catch {
    // Storage unavailable
  }
  if (removed) notify();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useFirstMessageRecord(name: string): FirstMessageRecord | null {
  return useSyncExternalStore(subscribe, () => readFirstMessage(name));
}

/** The text as the server composes it: the `@<path>` lines, then the body. */
export function firstMessageText(record: FirstMessageRecord): string {
  return [...record.attachments.map(attachmentMention), record.body]
    .filter((part) => part.length > 0)
    .join('\n');
}

function collapse(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** True when a user row in the transcript contains the first message, as typed or in a harness's skill form (PAN-7868). */
export function firstMessageSaved(
  record: FirstMessageRecord,
  rows: ReadonlyArray<{ role: string; text: string }>,
): boolean {
  const bodies = sentSkillForms(record.body).map(collapse);
  return rows.some((row) => {
    if (row.role !== 'user') return false;
    const text = collapse(row.text);
    if (bodies[0]) return bodies.some((body) => text.includes(body));
    return record.attachments.some((path) => text.includes(path));
  });
}

/** Test only: clears the in-memory records and listeners, not storage, to imitate a page load. */
export function resetFirstMessages(): void {
  records.clear();
  listeners.clear();
}
