/**
 * The records of a chat provider's threads (PAN-6601 WI-4, shared since PAN-7718 WI-1).
 *
 * One record per connection and thread. It holds, side by side, an optional issue run and an
 * optional conversation, so "fix PAN-123" after a question works in one thread and the question's
 * answer still arrives. `starting` marks work that was claimed but has not started yet: one that a
 * restart left behind is reported, never repeated. `choice` is the open project question.
 * The handler (`chat-delegation.ts`) writes what a message led to; the relay
 * (`chat-thread-relay.ts`) reads `pending()` and writes what it posted.
 *
 * A provider adds the fields that say where its thread is, and the reader that checks them. Nothing
 * here knows a provider.
 *
 * A record is live with `starting`, an `issue` or a waiting `conversation.turn`. The others are
 * dropped 30 days after their last change. At most 1000 are kept, live ones first and then the
 * newest.
 *
 * Persistence copies `jira-delegations.ts`: directory 0700, a temp file written 0600 then renamed
 * into place, every operation on one promise queue, and memory replaced only after the rename, so a
 * failed write leaves the previous state. Only a missing file starts empty: one that does not parse,
 * or is not version 1, is moved aside to `<file>.corrupt-<ms>`, and any other read error rejects.
 * Invalid records are dropped on read.
 *
 * The file holds ids, names of conversations, states and times only: never a message, a person's
 * name or a token.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import type { ConversationTurn } from './delegation-conversations.js';

export const CHAT_THREADS_MAX = 1000;
export const CHAT_THREADS_RETAIN_MS = 30 * 24 * 3_600_000;
export const CHAT_POSTED_KEYS_MAX = 50;

export interface ChatIssueRun {
  /** The Overdeck issue id, upper case. */
  readonly issueId: string;
  /** Replaced when the thread turns to another issue, or to the same one after its run ended. */
  readonly runId: string;
  /** Who started or last resumed the agent from this thread; null when the thread only joined it (PAN-6602 D-3). */
  readonly startedBy: { readonly user: string; readonly at: number } | null;
  /** The last derived state seen in this run. */
  readonly lastState: string | null;
  /** `pr:<number>`, `failed`, `noAgent` and a provider's own marks: what was posted for this run. Newest 50 kept. */
  readonly postedKeys: readonly string[];
}

/**
 * A waiting turn. `waitedUntil`: a person was still needed until then, so the 30 minutes count from there
 * (PAN-6602). `entryIds`: the entries of "To approve" that its answer may answer, absent when only the owner
 * asked (PAN-7881).
 */
export type ChatConversationTurn = ConversationTurn & { readonly waitedUntil?: number; readonly entryIds?: readonly string[] };

export interface ChatThreadRecord {
  /** `<installation id>|<the provider's name of the thread>`. */
  readonly key: string;
  readonly installationId: string;
  /** The provider's id of the person of the last start; only their button click counts. */
  readonly requestedBy: string;
  /** The Overdeck project of the last start. */
  readonly projectKey: string | null;
  /** Work that was claimed and has not started yet. */
  readonly starting: { readonly id: string; readonly at: number } | null;
  /** The open project question; its id is in the value of each button. */
  readonly choice: { readonly id: string; readonly at: number } | null;
  readonly issue: ChatIssueRun | null;
  /**
   * `turn` is set while a message in the conversation waits for its answer. `startedBy` is the person
   * whose message opened the conversation; null in a record from before PAN-6602.
   */
  readonly conversation: { readonly name: string; readonly startedBy: string | null; readonly turn: ChatConversationTurn | null } | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

interface ChatThreadsFile<R> {
  readonly v: 1;
  readonly records: Readonly<Record<string, R>>;
}

/** Where the records of one provider live, and what it adds to them. */
export interface ChatThreadStoreOptions<R extends ChatThreadRecord> {
  path(): string;
  /** `slack-agent`: names the provider in the warning about an unreadable file. */
  readonly logTag: string;
  /**
   * The record with the provider's own fields, read from `raw`; null when a field is wrong. `shared.key` is
   * the key it was stored under: a record that comes back with another one is dropped.
   */
  read(shared: ChatThreadRecord, raw: Readonly<Record<string, unknown>>): R | null;
}

/** A record without work, for the message of `requester` that opens it. */
export function emptyChatRecord({ key, installationId, requester }: { readonly key: string; readonly installationId: string; readonly requester: string }, now: number): ChatThreadRecord {
  return { key, installationId, requestedBy: requester, projectKey: null, starting: null, choice: null, issue: null, conversation: null, createdAt: now, updatedAt: now };
}

/** The thread runs an issue, has a conversation, or is about to get one of them. */
export function hasWork(record: ChatThreadRecord | null): boolean {
  return record !== null && (record.starting !== null || record.issue !== null || record.conversation !== null);
}

/** The id of the person of the last start, as a managed bot knows somebody who writes in a chat (`authority-admission.ts`). */
export function chatThreadRequester(door: string, { installationId, requestedBy }: Pick<ChatThreadRecord, 'installationId' | 'requestedBy'>): string {
  return `${door}/${installationId}/${requestedBy}`;
}

function isLive(record: ChatThreadRecord): boolean {
  return record.starting !== null || record.issue !== null || (record.conversation?.turn ?? null) !== null;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

function isTextOrNull(value: unknown): value is string | null {
  return value === null || isText(value);
}

function isNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isMarkOrNull(value: unknown): value is { id: string; at: number } | null {
  return value === null || (isObject(value) && isText(value['id']) && isNumber(value['at']));
}

function startedByOf(value: unknown): ChatIssueRun['startedBy'] {
  return isObject(value) && isText(value['user']) && isNumber(value['at']) ? { user: value['user'], at: value['at'] } : null;
}

/** Undefined when the value has the wrong shape. A run without `startedBy` is kept: nobody is known to have started it. */
function issueOf(value: unknown): ChatIssueRun | null | undefined {
  if (value === null) return null;
  if (!isObject(value)) return undefined;
  const { issueId, runId, startedBy, lastState, postedKeys } = value;
  if (!isText(issueId) || !isText(runId) || !isTextOrNull(lastState) || !Array.isArray(postedKeys) || !postedKeys.every(isText)) return undefined;
  return { issueId, runId, startedBy: startedByOf(startedBy), lastState, postedKeys };
}

function isTurnOrNull(value: unknown): value is ChatConversationTurn | null {
  if (value === null) return true;
  if (!isObject(value) || !isNumber(value['sentAt']) || !isTextOrNull(value['baselineMessageId']) || !isNumber(value['attempts'])) return false;
  return (value['waitedUntil'] === undefined || isNumber(value['waitedUntil'])) && (value['entryIds'] === undefined || (Array.isArray(value['entryIds']) && value['entryIds'].every(isText)));
}

function conversationOf(value: unknown): ChatThreadRecord['conversation'] | undefined {
  if (value === null) return null;
  if (!isObject(value) || !isText(value['name']) || !isTurnOrNull(value['turn'])) return undefined;
  return { name: value['name'], startedBy: isText(value['startedBy']) ? value['startedBy'] : null, turn: value['turn'] };
}

/** The fields every provider's record has; null when one has the wrong shape. */
function sharedFieldsOf(key: string, value: Readonly<Record<string, unknown>>): ChatThreadRecord | null {
  const { installationId, requestedBy, projectKey, starting, choice, createdAt, updatedAt } = value;
  const [issue, conversation] = [issueOf(value['issue']), conversationOf(value['conversation'])];
  if (!isText(installationId) || !isText(requestedBy) || !isTextOrNull(projectKey)) return null;
  if (!isMarkOrNull(starting) || !isMarkOrNull(choice) || issue === undefined || conversation === undefined) return null;
  if (!isNumber(createdAt) || !isNumber(updatedAt)) return null;
  return { key, installationId, requestedBy, projectKey, starting, choice, issue, conversation, createdAt, updatedAt };
}

function bounded<R extends ChatThreadRecord>(records: Readonly<Record<string, R>>, now: number): ChatThreadsFile<R> {
  const cutoff = now - CHAT_THREADS_RETAIN_MS;
  const kept = Object.values(records)
    .filter((record) => isLive(record) || record.updatedAt >= cutoff)
    .sort((a, b) => Number(isLive(b)) - Number(isLive(a)) || b.updatedAt - a.updatedAt)
    .slice(0, CHAT_THREADS_MAX);
  return { v: 1, records: Object.fromEntries(kept.map((record) => [record.key, record])) };
}

export class ChatThreadStore<R extends ChatThreadRecord> {
  private state: ChatThreadsFile<R> | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: ChatThreadStoreOptions<R>) {}

  get(key: string): Promise<R | null> {
    return this.enqueue(async () => (await this.load()).records[key] ?? null);
  }

  /** Every record that `test` accepts, in no order. */
  find(test: (record: R) => boolean): Promise<R[]> {
    return this.enqueue(async () => Object.values((await this.load()).records).filter(test));
  }

  /**
   * One atomic read-change-write. `change` gets the stored record, or null, and returns the next
   * one, or null to leave everything as it is (no write). `updatedAt` becomes `now`. Resolves with
   * the stored record. A record is replaced on every write, so a caller that compares it by
   * identity knows whether it is still the one it read.
   */
  update(key: string, change: (current: R | null) => R | null, now: number): Promise<R | null> {
    return this.enqueue(async () => {
      const file = await this.load();
      const current = file.records[key] ?? null;
      const changed = change(current);
      if (changed === null) return current;
      const issue = changed.issue && { ...changed.issue, postedKeys: changed.issue.postedKeys.slice(-CHAT_POSTED_KEYS_MAX) };
      const next = { ...changed, key, issue, updatedAt: now };
      const written = bounded({ ...file.records, [key]: next }, now);
      await this.write(written);
      this.state = written;
      return next;
    });
  }

  /** The live records: the ones the relay must look at. */
  pending(): Promise<R[]> {
    return this.find(isLive);
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.queue.then(operation);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async load(): Promise<ChatThreadsFile<R>> {
    if (this.state) return this.state;
    const path = this.options.path();
    let text: string;
    try {
      text = await readFile(path, 'utf8');
    } catch (error) {
      // Only a missing file starts empty. Any other read error rejects without caching, so a later
      // write never replaces records this process could not read.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      this.state = { v: 1, records: {} };
      return this.state;
    }
    let parsed: ChatThreadsFile<R> | null = null;
    try {
      parsed = this.fileOf(JSON.parse(text));
    } catch {
      parsed = null;
    }
    if (parsed === null) {
      const aside = `${path}.corrupt-${Date.now()}`;
      await rename(path, aside).catch(() => undefined);
      console.warn(`[${this.options.logTag}] thread records were unreadable; moved them to ${aside} and started empty`);
      parsed = { v: 1, records: {} };
    }
    this.state = parsed;
    return this.state;
  }

  /** The parsed file, or null when it is not a version-1 file. Invalid records are dropped. */
  private fileOf(value: unknown): ChatThreadsFile<R> | null {
    if (!isObject(value) || value['v'] !== 1 || !isObject(value['records'])) return null;
    const records: Record<string, R> = {};
    for (const [key, raw] of Object.entries(value['records'])) {
      if (!isObject(raw)) continue;
      const shared = sharedFieldsOf(key, raw);
      const record = shared === null ? null : this.options.read(shared, raw);
      if (record !== null && record.key === key) records[key] = record;
    }
    return { v: 1, records };
  }

  private async write(file: ChatThreadsFile<R>): Promise<void> {
    const path = this.options.path();
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, `${JSON.stringify(file)}\n`, { mode: 0o600 });
      await rename(temp, path);
    } catch (error) {
      await unlink(temp).catch(() => undefined);
      throw error;
    }
  }
}
