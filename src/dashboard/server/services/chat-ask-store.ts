/**
 * The records of the questions and permission requests that a chat provider sends (PAN-6602 WI-3, shared
 * since PAN-7719 WI-1).
 *
 * One record per question set or permission request that was sent, or is about to be sent, to the owner,
 * whoever started the work (PAN-7881). States: `sending` (written before the post), `open` (its buttons count),
 * `answering` (an answer is on its way) and `closed`. `line` says that the thread may still
 * have to hear of the ask, `told` that it did (PAN-8481), and `edit` a last change of the message that is still to be made. `chat-ask-watch.ts` creates, sends
 * and closes asks; `chat-asks.ts` answers them.
 *
 * A provider adds where the ask's thread and its message are, and the reader that checks both. Nothing
 * here knows a provider.
 *
 * Only closed asks are dropped: 30 days after they closed, or the oldest ones above 1000 records.
 *
 * Persistence copies `chat-threads.ts`: directory 0700, a temp file written 0600 then renamed into place,
 * every operation on one promise queue, and memory replaced only after the rename. A file that does not
 * parse, or is not version 1, is moved aside to `<file>.corrupt-<ms>`; any read error but a missing file
 * rejects.
 *
 * The file holds ids, states and times only: never a question, a command, an answer, a person's name or
 * a token. `ref` is the id of the question or the channel request, or the hash of a prompt, because the
 * prompt's own signature holds the command.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export const CHAT_ASKS_MAX = 1000;
export const CHAT_ASKS_RETAIN_MS = 30 * 24 * 3_600_000;

const STATES = ['sending', 'open', 'answering', 'closed'] as const;
const OUTCOMES = ['answered', 'allowed', 'denied', 'elsewhere', 'lost'] as const;

export type ChatAskState = (typeof STATES)[number];
/** How an ask ended, as its message says it. */
export type ChatAskOutcome = (typeof OUTCOMES)[number];

/** What waits for a person. */
export interface ChatAskSubject {
  readonly kind: 'agent' | 'conversation';
  /** The agent id or the conversation's name. */
  readonly name: string;
  readonly issueId: string | null;
}

export interface ChatAskRecord {
  readonly id: string;
  /** The provider's workspace or connection. */
  readonly installationId: string;
  /** The provider's id of the owner; only their answer counts. In a record from before PAN-7881, of who started the subject. */
  readonly person: string;
  /** Somebody else started the subject, so its thread may be a direct message that the owner is not in. */
  readonly startedByOther?: true;
  /** The thread that started the subject: the key of its record, and where the provider finds it. */
  readonly thread: { readonly key: string };
  readonly subject: ChatAskSubject;
  readonly kind: 'question' | 'permission';
  readonly ref: string;
  readonly state: ChatAskState;
  /** Where the message of the ask is, as the provider needs it; null while it is not sent. */
  readonly dm: object | null;
  /** PAN-6602 D-10: the start time that a late approval must repeat; null until the door asked for it. */
  readonly confirmSince: string | null;
  /** The ask was sent, or nobody could be asked. Null: the thread hears nothing more of it. */
  readonly line: 'asked' | 'unreachable' | null;
  /** Its thread heard that the work waits for the owner. */
  readonly told?: true;
  readonly edit: { readonly outcome: ChatAskOutcome; readonly attempts: number } | null;
  readonly createdAt: number;
  readonly closedAt: number | null;
}

/** The fields that every provider's record has in the same shape. */
export type ChatAskShared = Omit<ChatAskRecord, 'thread' | 'dm'>;

/** Where the records of one provider live, and how it reads the two places in them. */
export interface ChatAskStoreOptions<R extends ChatAskRecord> {
  path(): string;
  /** Opens the log lines of the asks, and names the provider in the warning about an unreadable file. */
  readonly logTag: string;
  /** The record with the provider's own `thread` and `dm`; null when one has the wrong shape. */
  read(shared: ChatAskShared, raw: { readonly thread: unknown; readonly dm: unknown }): R | null;
}

interface ChatAsksFile<R> {
  readonly v: 1;
  readonly records: Readonly<Record<string, R>>;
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

function isOneOf<T extends string>(options: readonly T[], value: unknown): value is T {
  return (options as readonly unknown[]).includes(value);
}

/** Undefined when the value has the wrong shape. Each part is built anew, so no unknown field is kept. */
function editOf(value: unknown): ChatAskRecord['edit'] | undefined {
  if (value === null) return null;
  if (!isObject(value) || !isOneOf(OUTCOMES, value['outcome']) || !isNumber(value['attempts'])) return undefined;
  return { outcome: value['outcome'], attempts: value['attempts'] };
}

function subjectOf(value: unknown): ChatAskSubject | undefined {
  if (!isObject(value) || !isOneOf(['agent', 'conversation'], value['kind']) || !isText(value['name']) || !isTextOrNull(value['issueId'])) return undefined;
  return { kind: value['kind'], name: value['name'], issueId: value['issueId'] };
}

/** The fields every provider's record has; null when one has the wrong shape. */
function sharedFieldsOf(value: Readonly<Record<string, unknown>>): ChatAskShared | null {
  const { id, installationId, person, kind, ref, state, confirmSince, line, createdAt, closedAt } = value;
  const [subject, edit] = [subjectOf(value['subject']), editOf(value['edit'])];
  if (!isText(id) || !isText(installationId) || !isText(person) || !isText(ref) || !isTextOrNull(confirmSince)) return null;
  if (!isOneOf(['question', 'permission'], kind) || !isOneOf(STATES, state) || !(line === null || isOneOf(['asked', 'unreachable'], line))) return null;
  if (!isNumber(createdAt) || !(closedAt === null || isNumber(closedAt))) return null;
  if (subject === undefined || edit === undefined) return null;
  return { id, installationId, person, ...(value['startedByOther'] === true ? { startedByOther: true } : {}), subject, kind, ref, state, confirmSince, line, ...(value['told'] === true ? { told: true } : {}), edit, createdAt, closedAt };
}

function bounded<R extends ChatAskRecord>(records: readonly R[], now: number): ChatAsksFile<R> {
  const waiting = records.filter((record) => record.state !== 'closed').length;
  const closed = records
    .filter((record) => record.state === 'closed' && (record.closedAt ?? 0) >= now - CHAT_ASKS_RETAIN_MS)
    .sort((a, b) => (b.closedAt ?? 0) - (a.closedAt ?? 0))
    .slice(0, Math.max(0, CHAT_ASKS_MAX - waiting));
  const kept = new Set(closed);
  return { v: 1, records: Object.fromEntries(records.filter((record) => record.state !== 'closed' || kept.has(record)).map((record) => [record.id, record])) };
}

export class ChatAskStore<R extends ChatAskRecord> {
  private state: ChatAsksFile<R> | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: ChatAskStoreOptions<R>) {}

  get(id: string): Promise<R | null> {
    return this.enqueue(async () => (await this.load()).records[id] ?? null);
  }

  /** Every record, oldest first. */
  all(): Promise<R[]> {
    return this.enqueue(async () => Object.values((await this.load()).records));
  }

  /**
   * One atomic read-change-write. `change` gets the stored record, or null, and returns the next one, or
   * null to leave everything as it is (no write). Resolves with the stored record.
   */
  update(id: string, change: (current: R | null) => R | null, now: number): Promise<R | null> {
    return this.enqueue(async () => {
      const file = await this.load();
      const current = file.records[id] ?? null;
      const next = change(current);
      if (next === null) return current;
      const written = bounded(Object.values({ ...file.records, [id]: next }), now);
      await this.write(written);
      this.state = written;
      return next;
    });
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.queue.then(operation);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async load(): Promise<ChatAsksFile<R>> {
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
    let parsed: ChatAsksFile<R> | null = null;
    try {
      parsed = this.fileOf(JSON.parse(text));
    } catch {
      parsed = null;
    }
    if (parsed === null) {
      const aside = `${path}.corrupt-${Date.now()}`;
      await rename(path, aside).catch(() => undefined);
      console.warn(`[${this.options.logTag}] ask records were unreadable; moved them to ${aside} and started empty`);
      parsed = { v: 1, records: {} };
    }
    this.state = parsed;
    return this.state;
  }

  /** The parsed file, or null when it is not a version-1 file. Invalid records are dropped. */
  private fileOf(value: unknown): ChatAsksFile<R> | null {
    if (!isObject(value) || value['v'] !== 1 || !isObject(value['records'])) return null;
    const records: Record<string, R> = {};
    for (const [id, raw] of Object.entries(value['records'])) {
      if (!isObject(raw)) continue;
      const shared = sharedFieldsOf(raw);
      const record = shared === null ? null : this.options.read(shared, { thread: raw['thread'], dm: raw['dm'] });
      if (record !== null && record.id === id) records[id] = record;
    }
    return { v: 1, records };
  }

  private async write(file: ChatAsksFile<R>): Promise<void> {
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
