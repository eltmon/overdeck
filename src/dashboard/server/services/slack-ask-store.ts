/**
 * The Slack ask records (PAN-6602 WI-3, D-7, NFR-1).
 *
 * One record per question set or permission request that was sent, or is about to be sent, as a direct
 * message to the person who started the work. States: `sending` (written before the post), `open` (its
 * buttons count), `answering` (an answer is on its way) and `closed`. `line` is a thread line that is
 * still to be posted, and `edit` a last change of the direct message that is still to be made.
 * `slack-ask-watch.ts` creates, sends and closes asks; `slack-asks.ts` answers them.
 *
 * Only closed asks are dropped: 30 days after they closed, or the oldest ones above 1000 records.
 *
 * The file is `${OVERDECK_HOME}/integrations/slack-asks.json`. Persistence copies `slack-threads.ts`:
 * directory 0700, a temp file written 0600 then renamed into place, every operation on one promise
 * queue, and memory replaced only after the rename. A file that does not parse, or is not version 1, is
 * moved aside to `slack-asks.json.corrupt-<ms>`; any read error but a missing file rejects.
 *
 * The file holds ids, states and times only: never a question, a command, an answer, a person's name or
 * a token. `ref` is the id of the question or the channel request, or the hash of a prompt, because the
 * prompt's own signature holds the command.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { getOverdeckHome } from '../../../lib/paths.js';

export const SLACK_ASKS_FILENAME = 'integrations/slack-asks.json';
export const SLACK_ASKS_MAX = 1000;
export const SLACK_ASKS_RETAIN_MS = 30 * 24 * 3_600_000;

const STATES = ['sending', 'open', 'answering', 'closed'] as const;
const OUTCOMES = ['answered', 'allowed', 'denied', 'elsewhere', 'lost'] as const;

export type SlackAskState = (typeof STATES)[number];
/** How an ask ended, as its direct message says it. */
export type SlackAskOutcome = (typeof OUTCOMES)[number];

/** What waits for a person. */
export interface SlackAskSubject {
  readonly kind: 'agent' | 'conversation';
  /** The agent id or the conversation's name. */
  readonly name: string;
  readonly issueId: string | null;
}

export interface SlackAskRecord {
  readonly id: string;
  /** The Slack workspace (team id). */
  readonly installationId: string;
  /** The Slack user id of the person who started the subject; only their answer counts. */
  readonly person: string;
  /** The thread that started the subject. */
  readonly thread: { readonly key: string; readonly channel: string; readonly threadTs: string };
  readonly subject: SlackAskSubject;
  readonly kind: 'question' | 'permission';
  readonly ref: string;
  readonly state: SlackAskState;
  readonly dm: { readonly channel: string; readonly ts: string } | null;
  /** D-10: the start time that a late approval must repeat; null until the door asked for it. */
  readonly confirmSince: string | null;
  readonly line: 'asked' | 'unreachable' | null;
  readonly edit: { readonly outcome: SlackAskOutcome; readonly attempts: number } | null;
  readonly createdAt: number;
  readonly closedAt: number | null;
}

interface SlackAsksFile {
  readonly v: 1;
  readonly records: Readonly<Record<string, SlackAskRecord>>;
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
function dmOf(value: unknown): SlackAskRecord['dm'] | undefined {
  if (value === null) return null;
  return isObject(value) && isText(value['channel']) && isText(value['ts']) ? { channel: value['channel'], ts: value['ts'] } : undefined;
}

function editOf(value: unknown): SlackAskRecord['edit'] | undefined {
  if (value === null) return null;
  if (!isObject(value) || !isOneOf(OUTCOMES, value['outcome']) || !isNumber(value['attempts'])) return undefined;
  return { outcome: value['outcome'], attempts: value['attempts'] };
}

function threadOf(value: unknown): SlackAskRecord['thread'] | undefined {
  if (!isObject(value) || !isText(value['key']) || !isText(value['channel']) || !isText(value['threadTs'])) return undefined;
  return { key: value['key'], channel: value['channel'], threadTs: value['threadTs'] };
}

function subjectOf(value: unknown): SlackAskSubject | undefined {
  if (!isObject(value) || !isOneOf(['agent', 'conversation'], value['kind']) || !isText(value['name']) || !isTextOrNull(value['issueId'])) return undefined;
  return { kind: value['kind'], name: value['name'], issueId: value['issueId'] };
}

function recordOf(value: unknown): SlackAskRecord | null {
  if (!isObject(value)) return null;
  const { id, installationId, person, kind, ref, state, confirmSince, line, createdAt, closedAt } = value;
  const [thread, subject, dm, edit] = [threadOf(value['thread']), subjectOf(value['subject']), dmOf(value['dm']), editOf(value['edit'])];
  if (!isText(id) || !isText(installationId) || !isText(person) || !isText(ref) || !isTextOrNull(confirmSince)) return null;
  if (!isOneOf(['question', 'permission'], kind) || !isOneOf(STATES, state) || !(line === null || isOneOf(['asked', 'unreachable'], line))) return null;
  if (!isNumber(createdAt) || !(closedAt === null || isNumber(closedAt))) return null;
  if (thread === undefined || subject === undefined || dm === undefined || edit === undefined) return null;
  return { id, installationId, person, thread, subject, kind, ref, state, dm, confirmSince, line, edit, createdAt, closedAt };
}

/** The parsed file, or null when it is not a version-1 file. Invalid records are dropped. */
function fileOf(value: unknown): SlackAsksFile | null {
  if (!isObject(value) || value['v'] !== 1 || !isObject(value['records'])) return null;
  const records: Record<string, SlackAskRecord> = {};
  for (const [id, raw] of Object.entries(value['records'])) {
    const record = recordOf(raw);
    if (record !== null && record.id === id) records[id] = record;
  }
  return { v: 1, records };
}

function bounded(records: readonly SlackAskRecord[], now: number): SlackAsksFile {
  const waiting = records.filter((record) => record.state !== 'closed').length;
  const closed = records
    .filter((record) => record.state === 'closed' && (record.closedAt ?? 0) >= now - SLACK_ASKS_RETAIN_MS)
    .sort((a, b) => (b.closedAt ?? 0) - (a.closedAt ?? 0))
    .slice(0, Math.max(0, SLACK_ASKS_MAX - waiting));
  const kept = new Set(closed);
  return { v: 1, records: Object.fromEntries(records.filter((record) => record.state !== 'closed' || kept.has(record)).map((record) => [record.id, record])) };
}

export class SlackAskStore {
  private state: SlackAsksFile | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly path: () => string = () => join(getOverdeckHome(), SLACK_ASKS_FILENAME)) {}

  get(id: string): Promise<SlackAskRecord | null> {
    return this.enqueue(async () => (await this.load()).records[id] ?? null);
  }

  /** Every record, oldest first. */
  all(): Promise<SlackAskRecord[]> {
    return this.enqueue(async () => Object.values((await this.load()).records));
  }

  /**
   * One atomic read-change-write. `change` gets the stored record, or null, and returns the next one, or
   * null to leave everything as it is (no write). Resolves with the stored record.
   */
  update(id: string, change: (current: SlackAskRecord | null) => SlackAskRecord | null, now: number): Promise<SlackAskRecord | null> {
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

  private async load(): Promise<SlackAsksFile> {
    if (this.state) return this.state;
    const path = this.path();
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
    let parsed: SlackAsksFile | null = null;
    try {
      parsed = fileOf(JSON.parse(text));
    } catch {
      parsed = null;
    }
    if (parsed === null) {
      const aside = `${path}.corrupt-${Date.now()}`;
      await rename(path, aside).catch(() => undefined);
      console.warn(`[slack-ask] ask records were unreadable; moved them to ${aside} and started empty`);
      parsed = { v: 1, records: {} };
    }
    this.state = parsed;
    return this.state;
  }

  private async write(file: SlackAsksFile): Promise<void> {
    const path = this.path();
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
