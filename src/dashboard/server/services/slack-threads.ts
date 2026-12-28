/**
 * The Slack thread records (PAN-6601 WI-4, D-1, NFR-3, NFR-4).
 *
 * One record per Slack workspace and thread. It holds, side by side, an optional issue run and an
 * optional conversation, so "fix PAN-123" after a question works in one thread and the question's
 * answer still arrives. `starting` marks work that was claimed but has not started yet: one that a
 * restart left behind is reported, never repeated. `choice` is the open project question.
 * The handler (`factory-slack.ts`) writes what a message led to; the relay
 * (`slack-thread-relay.ts`) reads `pending()` and writes what it posted.
 *
 * A record is live with `starting`, an `issue` or a waiting `conversation.turn`. The others are
 * dropped 30 days after their last change, which is as long as the Worker keeps a thread bound.
 * At most 1000 are kept, live ones first and then the newest.
 *
 * The file is `${OVERDECK_HOME}/integrations/slack-threads.json`. Persistence copies
 * `jira-delegations.ts`: directory 0700, a temp file written 0600 then renamed into place, every
 * operation on one promise queue, and memory replaced only after the rename, so a failed write
 * leaves the previous state. Only a missing file starts empty: one that does not parse, or is not
 * version 1, is moved aside to `slack-threads.json.corrupt-<ms>`, and any other read error rejects.
 * Invalid records are dropped on read.
 *
 * The file holds ids, names of conversations, states and times only: never a message, a person's
 * name or a token.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { slackThreadKey } from '@overdeck/contracts';

import { getOverdeckHome } from '../../../lib/paths.js';
import type { ConversationTurn } from './delegation-conversations.js';

export const SLACK_THREADS_FILENAME = 'integrations/slack-threads.json';
export const SLACK_THREADS_MAX = 1000;
export const SLACK_THREADS_RETAIN_MS = 30 * 24 * 3_600_000;
export const SLACK_POSTED_KEYS_MAX = 50;

export interface SlackIssueRun {
  /** The Overdeck issue id, upper case. */
  readonly issueId: string;
  /** Replaced when the thread turns to another issue, or to the same one after its run ended. */
  readonly runId: string;
  /** Who started or last resumed the agent from this thread; null when the thread only joined it (PAN-6602 D-3). */
  readonly startedBy: { readonly user: string; readonly at: number } | null;
  /** The last derived state seen in this run. */
  readonly lastState: string | null;
  /** `pr:<number>`, `failed` and `noAgent`: what was posted for this run. Newest 50 kept. */
  readonly postedKeys: readonly string[];
}

/** A waiting turn. `waitedUntil`: a person was still needed until then, so the 30 minutes count from there (PAN-6602). */
export type SlackConversationTurn = ConversationTurn & { readonly waitedUntil?: number };

export interface SlackThreadRecord {
  /** `slackRecordKey(installationId, channel, threadTs)`. */
  readonly key: string;
  /** The Slack workspace (team id). */
  readonly installationId: string;
  readonly channel: string;
  /** The `ts` of the thread's first message. */
  readonly threadTs: string;
  /** The Slack user id of the last start; only their button click counts. */
  readonly requestedBy: string;
  /** The Overdeck project of the last start. */
  readonly projectKey: string | null;
  /** Work that was claimed and has not started yet. */
  readonly starting: { readonly id: string; readonly at: number } | null;
  /** The open project question; its id is in the value of each button. */
  readonly choice: { readonly id: string; readonly at: number } | null;
  readonly issue: SlackIssueRun | null;
  /**
   * `turn` is set while a message in the conversation waits for its answer. `startedBy` is the Slack user
   * whose message opened the conversation; null in a record from before PAN-6602.
   */
  readonly conversation: { readonly name: string; readonly startedBy: string | null; readonly turn: SlackConversationTurn | null } | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

interface SlackThreadsFile {
  readonly v: 1;
  readonly records: Readonly<Record<string, SlackThreadRecord>>;
}

const EMPTY_FILE: SlackThreadsFile = { v: 1, records: {} };

/** `<team>|<thread key>`; null for a channel or time that is not Slack's. */
export function slackRecordKey(installationId: string, channel: string, threadTs: string): string | null {
  const thread = slackThreadKey(channel, threadTs);
  return thread === null ? null : `${installationId}|${thread}`;
}

function isLive(record: SlackThreadRecord): boolean {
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

function startedByOf(value: unknown): SlackIssueRun['startedBy'] {
  return isObject(value) && isText(value['user']) && isNumber(value['at']) ? { user: value['user'], at: value['at'] } : null;
}

/** Undefined when the value has the wrong shape. A run without `startedBy` is kept: nobody is known to have started it. */
function issueOf(value: unknown): SlackIssueRun | null | undefined {
  if (value === null) return null;
  if (!isObject(value)) return undefined;
  const { issueId, runId, startedBy, lastState, postedKeys } = value;
  if (!isText(issueId) || !isText(runId) || !isTextOrNull(lastState) || !Array.isArray(postedKeys) || !postedKeys.every(isText)) return undefined;
  return { issueId, runId, startedBy: startedByOf(startedBy), lastState, postedKeys };
}

function isTurnOrNull(value: unknown): value is SlackConversationTurn | null {
  if (value === null) return true;
  if (!isObject(value) || !isNumber(value['sentAt']) || !isTextOrNull(value['baselineMessageId']) || !isNumber(value['attempts'])) return false;
  return value['waitedUntil'] === undefined || isNumber(value['waitedUntil']);
}

function conversationOf(value: unknown): SlackThreadRecord['conversation'] | undefined {
  if (value === null) return null;
  if (!isObject(value) || !isText(value['name']) || !isTurnOrNull(value['turn'])) return undefined;
  return { name: value['name'], startedBy: isText(value['startedBy']) ? value['startedBy'] : null, turn: value['turn'] };
}

function recordOf(value: unknown): SlackThreadRecord | null {
  if (!isObject(value)) return null;
  const { installationId, channel, threadTs, requestedBy, projectKey, starting, choice, createdAt, updatedAt } = value;
  const [issue, conversation] = [issueOf(value['issue']), conversationOf(value['conversation'])];
  if (!isText(installationId) || !isText(channel) || !isText(threadTs) || !isText(requestedBy) || !isTextOrNull(projectKey)) return null;
  if (!isMarkOrNull(starting) || !isMarkOrNull(choice) || issue === undefined || conversation === undefined) return null;
  if (!isNumber(createdAt) || !isNumber(updatedAt)) return null;
  const key = slackRecordKey(installationId, channel, threadTs);
  if (key === null) return null;
  return { key, installationId, channel, threadTs, requestedBy, projectKey, starting, choice, issue, conversation, createdAt, updatedAt };
}

/** The parsed file, or null when it is not a version-1 file. Invalid records are dropped. */
function fileOf(value: unknown): SlackThreadsFile | null {
  if (!isObject(value) || value['v'] !== 1 || !isObject(value['records'])) return null;
  const records: Record<string, SlackThreadRecord> = {};
  for (const [key, raw] of Object.entries(value['records'])) {
    const record = recordOf(raw);
    if (record !== null && record.key === key) records[key] = record;
  }
  return { v: 1, records };
}

function bounded(file: SlackThreadsFile, now: number): SlackThreadsFile {
  const cutoff = now - SLACK_THREADS_RETAIN_MS;
  const kept = Object.values(file.records)
    .filter((record) => isLive(record) || record.updatedAt >= cutoff)
    .sort((a, b) => Number(isLive(b)) - Number(isLive(a)) || b.updatedAt - a.updatedAt)
    .slice(0, SLACK_THREADS_MAX);
  return { v: 1, records: Object.fromEntries(kept.map((record) => [record.key, record])) };
}

export class SlackThreadStore {
  private state: SlackThreadsFile | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly path: () => string = () => join(getOverdeckHome(), SLACK_THREADS_FILENAME)) {}

  get(key: string): Promise<SlackThreadRecord | null> {
    return this.enqueue(async () => (await this.load()).records[key] ?? null);
  }

  /**
   * One atomic read-change-write. `change` gets the stored record, or null, and returns the next
   * one, or null to leave everything as it is (no write). `updatedAt` becomes `now`. Resolves with
   * the stored record. A record is replaced on every write, so a caller that compares it by
   * identity knows whether it is still the one it read.
   */
  update(
    key: string,
    change: (current: SlackThreadRecord | null) => SlackThreadRecord | null,
    now: number,
  ): Promise<SlackThreadRecord | null> {
    return this.enqueue(async () => {
      const file = await this.load();
      const current = file.records[key] ?? null;
      const changed = change(current);
      if (changed === null) return current;
      const issue = changed.issue && { ...changed.issue, postedKeys: changed.issue.postedKeys.slice(-SLACK_POSTED_KEYS_MAX) };
      const next = { ...changed, key, issue, updatedAt: now };
      const written = bounded({ v: 1, records: { ...file.records, [key]: next } }, now);
      await this.write(written);
      this.state = written;
      return next;
    });
  }

  /** The live records: the ones the relay must look at. */
  pending(): Promise<SlackThreadRecord[]> {
    return this.enqueue(async () => Object.values((await this.load()).records).filter(isLive));
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.queue.then(operation);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async load(): Promise<SlackThreadsFile> {
    if (this.state) return this.state;
    const path = this.path();
    let text: string;
    try {
      text = await readFile(path, 'utf8');
    } catch (error) {
      // Only a missing file starts empty. Any other read error rejects without caching, so a later
      // write never replaces records this process could not read.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      this.state = EMPTY_FILE;
      return this.state;
    }
    let parsed: SlackThreadsFile | null = null;
    try {
      parsed = fileOf(JSON.parse(text));
    } catch {
      parsed = null;
    }
    if (parsed === null) {
      const aside = `${path}.corrupt-${Date.now()}`;
      await rename(path, aside).catch(() => undefined);
      console.warn(`[slack-agent] thread records were unreadable; moved them to ${aside} and started empty`);
      parsed = EMPTY_FILE;
    }
    this.state = parsed;
    return this.state;
  }

  private async write(file: SlackThreadsFile): Promise<void> {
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
