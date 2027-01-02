/**
 * The Jira delegation records (PAN-6508 WI-4, FR-2, FR-4, FR-5).
 *
 * One record per Jira site and issue key: the Overdeck project it maps to, its current run, what
 * the last request led to (`note`), and what the mirror posted for the run. A run lasts from a
 * start requested in Jira until a stop, a merge or the issue closing; each new start gets a new
 * `runId` and `runStartedAt`, and a stop or reply written before `runStartedAt` acts on nothing.
 * The intake (`factory-jira.ts`) writes states and notes and sets `statusDirty`; the mirror
 * (`jira-mirror-service.ts`) reads `pending()` and writes the comment ids, hashes and posted keys.
 *
 * The file is `${OVERDECK_HOME}/integrations/jira-delegations.json`. Persistence copies
 * `github-delegations.ts`: directory 0700, a temp file written 0600 then renamed into place, every
 * operation on one promise queue, and memory replaced only after the rename, so a failed write
 * leaves the previous state. Only a missing file starts empty: one that does not parse, or is not
 * version 1, is moved aside to `jira-delegations.json.corrupt-<ms>`, and any other read error
 * rejects. Invalid records are dropped on read. Each write drops records that are not `started` and
 * are older than 30 days, then keeps at most 1000, `started` ones first and then the newest.
 *
 * `gateLines` is what the approval gate tells people (PAN-7892), beside the note: the gate can tell something
 * after the run has written its note (`gate-lines.ts`).
 *
 * The file holds ids, names, states, times and gate lines only: never a title, a comment, a question or a
 * token. A gate line is a fixed text, with the owner's answer when they declined a request.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { getOverdeckHome } from '../../../lib/paths.js';
import { type GateLine, gateLinesOf } from './gate-lines.js';

export const JIRA_DELEGATIONS_FILENAME = 'integrations/jira-delegations.json';
export const JIRA_DELEGATIONS_MAX = 1000;
export const JIRA_DELEGATIONS_RETAIN_MS = 30 * 24 * 3_600_000;
export const JIRA_POSTED_KEYS_MAX = 50;

const RUN_STATES = ['started', 'stopped', 'failed', 'refused', 'finished'] as const;
export type JiraRunState = (typeof RUN_STATES)[number];

const NOTES = [
  'starting',
  'resuming',
  'already_running',
  'message_sent',
  'message_saved',
  'message_failed',
  'answer_sent',
  'nothing_to_stop',
  'stopping',
  'stopped',
  'stop_failed',
  'start_failed',
  'agent_blocked',
  'not_allowed',
  'unsupported',
  'usage',
  'no_run',
  'prefix_conflict',
  'no_home',
] as const;
/** What the last request led to; the mirror renders it as one sentence. */
export type JiraNote = (typeof NOTES)[number];

export interface JiraDelegationRecord {
  /** `jiraDelegationKey(site, issueId)`. */
  readonly key: string;
  /** The normalized Jira base URL of the trigger's project, e.g. `https://acme.atlassian.net`. */
  readonly site: string;
  /** The Overdeck project key. */
  readonly projectKey: string;
  /** The Jira issue key, upper case; it is also the Overdeck issue id. */
  readonly issueId: string;
  /** UUID v4; replaced by each new start. */
  readonly runId: string;
  /** When the current run started; commands written before it act on nothing. */
  readonly runStartedAt: number;
  readonly state: JiraRunState;
  readonly note: JiraNote | null;
  /** The Jira user who made the last request (accountId on Cloud, username on Data Center). */
  readonly requestedBy: { readonly id: string; readonly name: string };
  readonly statusCommentId: string | null;
  readonly statusHash: string | null;
  /** The mirror must look at this record once more, even when its run ended. */
  readonly statusDirty: boolean;
  /** The question set this run last posted. */
  readonly question: { readonly toolId: string; readonly postedAt: number } | null;
  /** `q:<toolId>` and `result`; reset by each new start, newest 50 kept. */
  readonly postedKeys: readonly string[];
  /** The last derived state seen in this run. */
  readonly lastState: string | null;
  /** What the approval gate tells people, one line per writer. */
  readonly gateLines?: readonly GateLine[];
  /** The owner's own request opened this run, so its questions are shown on the issue. Missing in records from before. */
  readonly startedByOwner?: boolean;
  readonly createdAt: number;
  readonly updatedAt: number;
}

interface JiraDelegationsFile {
  readonly v: 1;
  readonly records: Readonly<Record<string, JiraDelegationRecord>>;
}

const EMPTY_FILE: JiraDelegationsFile = { v: 1, records: {} };

/** Two sites that use the same project key give two keys. */
export function jiraDelegationKey(site: string, issueKey: string): string {
  return `${site}|${issueKey.toUpperCase()}`;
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

function isOneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return (values as readonly unknown[]).includes(value);
}

function recordOf(value: unknown): JiraDelegationRecord | null {
  if (!isObject(value)) return null;
  const { site, projectKey, issueId, runId, runStartedAt, state, note, requestedBy } = value;
  const { statusCommentId, statusHash, statusDirty, question, postedKeys, lastState, gateLines, startedByOwner, createdAt, updatedAt } = value;
  if (!isText(site) || !isText(projectKey) || !isText(issueId) || !isText(runId) || !isNumber(runStartedAt)) return null;
  if (!isOneOf(RUN_STATES, state) || (note !== null && !isOneOf(NOTES, note))) return null;
  if (!isObject(requestedBy) || !isText(requestedBy['id']) || typeof requestedBy['name'] !== 'string') return null;
  if (!isTextOrNull(statusCommentId) || !isTextOrNull(statusHash) || typeof statusDirty !== 'boolean') return null;
  if (question !== null && (!isObject(question) || !isText(question['toolId']) || !isNumber(question['postedAt']))) return null;
  if (!Array.isArray(postedKeys) || !postedKeys.every(isText) || !isTextOrNull(lastState)) return null;
  if (!isNumber(createdAt) || !isNumber(updatedAt)) return null;
  return {
    key: jiraDelegationKey(site, issueId),
    site,
    projectKey,
    issueId,
    runId,
    runStartedAt,
    state,
    note,
    requestedBy: { id: requestedBy['id'] as string, name: requestedBy['name'] as string },
    statusCommentId,
    statusHash,
    statusDirty,
    question: question === null ? null : { toolId: question['toolId'] as string, postedAt: question['postedAt'] as number },
    postedKeys,
    lastState,
    ...(gateLines === undefined ? {} : { gateLines: gateLinesOf(gateLines) }),
    ...(typeof startedByOwner === 'boolean' ? { startedByOwner } : {}),
    createdAt,
    updatedAt,
  };
}

/** The parsed file, or null when it is not a version-1 file. Invalid records are dropped. */
function fileOf(value: unknown): JiraDelegationsFile | null {
  if (!isObject(value) || value['v'] !== 1 || !isObject(value['records'])) return null;
  const records: Record<string, JiraDelegationRecord> = {};
  for (const [key, raw] of Object.entries(value['records'])) {
    const record = recordOf(raw);
    if (record !== null && record.key === key) records[key] = record;
  }
  return { v: 1, records };
}

function bounded(file: JiraDelegationsFile, now: number): JiraDelegationsFile {
  const cutoff = now - JIRA_DELEGATIONS_RETAIN_MS;
  const kept = Object.values(file.records)
    .filter((record) => record.state === 'started' || record.updatedAt >= cutoff)
    .sort((a, b) => Number(b.state === 'started') - Number(a.state === 'started') || b.updatedAt - a.updatedAt)
    .slice(0, JIRA_DELEGATIONS_MAX);
  return { v: 1, records: Object.fromEntries(kept.map((record) => [record.key, record])) };
}

export class JiraDelegationStore {
  private state: JiraDelegationsFile | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly path: () => string = () => join(getOverdeckHome(), JIRA_DELEGATIONS_FILENAME)) {}

  get(key: string): Promise<JiraDelegationRecord | null> {
    return this.enqueue(async () => (await this.load()).records[key] ?? null);
  }

  /**
   * One atomic read-change-write. `change` gets the stored record, or null, and returns the next
   * one, or null to leave everything as it is (no write). `updatedAt` becomes `now`. Resolves with
   * the stored record.
   */
  update(
    key: string,
    change: (current: JiraDelegationRecord | null) => JiraDelegationRecord | null,
    now: number,
  ): Promise<JiraDelegationRecord | null> {
    return this.enqueue(async () => {
      const file = await this.load();
      const current = file.records[key] ?? null;
      const changed = change(current);
      if (changed === null) return current;
      const next = { ...changed, key, postedKeys: changed.postedKeys.slice(-JIRA_POSTED_KEYS_MAX), updatedAt: now };
      const written = bounded({ v: 1, records: { ...file.records, [key]: next } }, now);
      await this.write(written);
      this.state = written;
      return next;
    });
  }

  /** Every record the mirror must look at: a running one, or one whose status comment may be out of date. */
  pending(): Promise<JiraDelegationRecord[]> {
    return this.enqueue(async () =>
      Object.values((await this.load()).records).filter((record) => record.state === 'started' || record.statusDirty),
    );
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.queue.then(operation);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async load(): Promise<JiraDelegationsFile> {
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
    let parsed: JiraDelegationsFile | null = null;
    try {
      parsed = fileOf(JSON.parse(text));
    } catch {
      parsed = null;
    }
    if (parsed === null) {
      const aside = `${path}.corrupt-${Date.now()}`;
      await rename(path, aside).catch(() => undefined);
      console.warn(`[jira-agent] delegation records were unreadable; moved them to ${aside} and started empty`);
      parsed = EMPTY_FILE;
    }
    this.state = parsed;
    return this.state;
  }

  private async write(file: JiraDelegationsFile): Promise<void> {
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

let current: JiraDelegationStore | null = null;

/** The booted store; null on a dashboard that is not the primary. */
export function setJiraDelegations(v: JiraDelegationStore | null): void {
  current = v;
}

export function currentJiraDelegations(): JiraDelegationStore | null {
  return current;
}
