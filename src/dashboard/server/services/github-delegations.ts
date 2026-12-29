/**
 * The GitHub delegation records (PAN-6507 WI-5, FR-2, NFR-1).
 *
 * One record per installation, repository and issue number: the Overdeck issue it maps to, its
 * current run, what the last request led to (`note`), and what the mirror posted for the run. A run
 * lasts from a start requested on GitHub until a stop, a merge or the issue closing; each new start
 * gets a new `runId`. The intake (`factory-github.ts`) writes states and notes and sets
 * `statusDirty`; the mirror (`github-mirror-service.ts`) reads `pending()` and writes the comment
 * ids, hashes and posted keys.
 *
 * The file is `${OVERDECK_HOME}/integrations/github-delegations.json`. Persistence copies
 * `linear-sessions.ts`: directory 0700, a temp file written 0600 then renamed into place, every
 * operation on one promise queue, and memory replaced only after the rename, so a failed write
 * leaves the previous state. Only a missing file starts empty: one that does not parse, or is not
 * version 1, is moved aside to `github-delegations.json.corrupt-<ms>`, and any other read error
 * rejects. Invalid records are dropped on read. Each write drops records that are not `started` and
 * are older than 30 days, then keeps at most 1000, `started` ones first and then the newest.
 *
 * `checks` lists the requests whose sender GitHub is still being asked about (PAN-7796), so a restart
 * in the middle does not end them in silence (`endLostChecks` in `factory-github.ts`).
 *
 * `gateLines` is what the approval gate tells people (PAN-7892), beside the note: the gate tells
 * "approved" after the run has written its note. A record that has the field, even with no line left,
 * has a status comment that said a request waits, and the next run goes on in that comment (`goesOn`).
 *
 * The file holds ids, logins, states, times and gate lines only: never a title, a comment, a question
 * or a token. A gate line is a fixed text, with the owner's answer when they declined a request.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { getOverdeckHome } from '../../../lib/paths.js';
import { type GateLine, gateLinesOf } from './gate-lines.js';

export const GITHUB_DELEGATIONS_FILENAME = 'integrations/github-delegations.json';
export const GITHUB_DELEGATIONS_MAX = 1000;
export const GITHUB_DELEGATIONS_RETAIN_MS = 30 * 24 * 3_600_000;
export const GITHUB_POSTED_KEYS_MAX = 50;

const RUN_STATES = ['started', 'stopped', 'failed', 'refused', 'finished'] as const;
export type GitHubRunState = (typeof RUN_STATES)[number];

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
  'issue_closed',
  'no_project',
  'no_home',
  'repo_mismatch',
  'tracker_mismatch',
  'access_unproven',
] as const;
/** What the last request led to; the mirror renders it as one sentence. */
export type GitHubNote = (typeof NOTES)[number];

/** One sentence each. `{who}` is the login of the last request. */
export const GITHUB_NOTE_TEXT: Record<GitHubNote, string> = {
  starting: 'starting the agent.',
  resuming: 'resuming the agent.',
  already_running: 'the agent is already running.',
  message_sent: 'sent to the agent.',
  answer_sent: 'answer sent to the agent.',
  message_saved: 'the agent could not take the message now, so it is saved in the Overdeck dashboard.',
  message_failed: 'the message did not reach the agent. Open the Overdeck dashboard.',
  nothing_to_stop: 'nothing started from this issue is running, so nothing was stopped.',
  stopping: 'stopping the agent.',
  stopped: 'stopped. The workspace and branch are kept.',
  stop_failed: 'the agent could not be stopped. Stop it in the Overdeck dashboard.',
  start_failed: 'the agent did not start. Open the Overdeck dashboard to see why, then mention Overdeck again.',
  agent_blocked: 'the agent did not start. Open the Overdeck dashboard to see why, then mention Overdeck again.',
  issue_closed: 'this issue is closed, so nothing was started. Reopen it first.',
  no_project: 'no Overdeck project on this machine uses this repository.',
  no_home: 'this issue had no home project in Overdeck, so nothing was started. Mention Overdeck again.',
  repo_mismatch: 'more than one Overdeck project could own this issue, so nothing was started.',
  tracker_mismatch: 'this repository’s Overdeck project tracks its issues in another tool, so nothing was started.',
  access_unproven: 'Overdeck could not check {who}’s access to this repository, so it did not act on this request. Comment again, or open the issue in Overdeck.',
};

export interface GitHubDelegationRecord {
  /** `githubDelegationKey(installationId, repository, number)`. */
  readonly key: string;
  readonly installationId: string;
  /** `owner/repo`, lower case. */
  readonly repository: string;
  readonly number: number;
  readonly isPrivate: boolean;
  readonly issueId: string | null;
  readonly projectKey: string | null;
  /** UUID v4; replaced by each new start. */
  readonly runId: string;
  readonly state: GitHubRunState;
  readonly note: GitHubNote | null;
  /** The GitHub login to notify. */
  readonly requestedBy: string;
  readonly statusCommentId: number | null;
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

/** A request that waits for GitHub's answer about its sender. */
export interface GitHubOpenCheck {
  readonly id: string;
  readonly installationId: string;
  /** `owner/repo`, lower case. */
  readonly repository: string;
  readonly number: number;
  readonly isPrivate: boolean;
  readonly login: string;
}

interface GitHubDelegationsFile {
  readonly v: 1;
  readonly records: Readonly<Record<string, GitHubDelegationRecord>>;
  /** Missing in a file that an older build wrote. */
  readonly checks: readonly GitHubOpenCheck[];
}

const EMPTY_FILE: GitHubDelegationsFile = { v: 1, records: {}, checks: [] };

export function githubDelegationKey(installationId: string, repository: string, number: number): string {
  return `${installationId}:${repository.toLowerCase()}#${number}`;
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

function recordOf(value: unknown): GitHubDelegationRecord | null {
  if (!isObject(value)) return null;
  const { installationId, repository, number, isPrivate, issueId, projectKey, runId, state, note, requestedBy } = value;
  const { statusCommentId, statusHash, statusDirty, question, postedKeys, lastState, gateLines, startedByOwner, createdAt, updatedAt } = value;
  if (!isText(installationId) || !isText(repository) || !isNumber(number) || typeof isPrivate !== 'boolean') return null;
  if (!isTextOrNull(issueId) || !isTextOrNull(projectKey) || !isText(runId) || !isOneOf(RUN_STATES, state)) return null;
  if ((note !== null && !isOneOf(NOTES, note)) || !isText(requestedBy)) return null;
  if ((statusCommentId !== null && !isNumber(statusCommentId)) || !isTextOrNull(statusHash) || typeof statusDirty !== 'boolean') return null;
  if (question !== null && (!isObject(question) || !isText(question['toolId']) || !isNumber(question['postedAt']))) return null;
  if (!Array.isArray(postedKeys) || !postedKeys.every(isText) || !isTextOrNull(lastState)) return null;
  if (!isNumber(createdAt) || !isNumber(updatedAt)) return null;
  return {
    key: githubDelegationKey(installationId, repository, number),
    installationId,
    repository,
    number,
    isPrivate,
    issueId,
    projectKey,
    runId,
    state,
    note,
    requestedBy,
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

/**
 * Whether the status comment of this record is the place for a request of `login`: its run goes on, or the
 * comment said that a request waits and nothing has run in it to the end. Else the next comment is a new one.
 */
export function goesOn(record: GitHubDelegationRecord, login: string): boolean {
  if (record.state === 'started') return true;
  if (record.gateLines === undefined) return false;
  return record.state === 'refused' || record.state === 'failed' || record.gateLines.some(({ writer }) => writer === login);
}

function checkOf(value: unknown): GitHubOpenCheck | null {
  if (!isObject(value)) return null;
  const { id, installationId, repository, number, isPrivate, login } = value;
  if (!isText(id) || !isText(installationId) || !isText(repository) || !isNumber(number) || typeof isPrivate !== 'boolean') return null;
  return typeof login === 'string' ? { id, installationId, repository, number, isPrivate, login } : null;
}

/** The parsed file, or null when it is not a version-1 file. Invalid records are dropped. */
function fileOf(value: unknown): GitHubDelegationsFile | null {
  if (!isObject(value) || value['v'] !== 1 || !isObject(value['records'])) return null;
  const records: Record<string, GitHubDelegationRecord> = {};
  for (const [key, raw] of Object.entries(value['records'])) {
    const record = recordOf(raw);
    if (record !== null && record.key === key) records[key] = record;
  }
  const checks = Array.isArray(value['checks']) ? value['checks'].map(checkOf).filter((check) => check !== null) : [];
  return { v: 1, records, checks };
}

function bounded(file: GitHubDelegationsFile, now: number): GitHubDelegationsFile {
  const cutoff = now - GITHUB_DELEGATIONS_RETAIN_MS;
  const kept = Object.values(file.records)
    .filter((record) => record.state === 'started' || record.updatedAt >= cutoff)
    .sort((a, b) => Number(b.state === 'started') - Number(a.state === 'started') || b.updatedAt - a.updatedAt)
    .slice(0, GITHUB_DELEGATIONS_MAX);
  return { v: 1, records: Object.fromEntries(kept.map((record) => [record.key, record])), checks: file.checks.slice(-GITHUB_DELEGATIONS_MAX) };
}

export class GitHubDelegationStore {
  private state: GitHubDelegationsFile | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly path: () => string = () => join(getOverdeckHome(), GITHUB_DELEGATIONS_FILENAME)) {}

  get(key: string): Promise<GitHubDelegationRecord | null> {
    return this.enqueue(async () => (await this.load()).records[key] ?? null);
  }

  /**
   * One atomic read-change-write. `change` gets the stored record, or null, and returns the next
   * one, or null to leave everything as it is (no write). `updatedAt` becomes `now`. Resolves with
   * the stored record.
   */
  update(
    key: string,
    change: (current: GitHubDelegationRecord | null) => GitHubDelegationRecord | null,
    now: number,
  ): Promise<GitHubDelegationRecord | null> {
    return this.enqueue(async () => {
      const file = await this.load();
      const current = file.records[key] ?? null;
      const changed = change(current);
      if (changed === null) return current;
      const next = { ...changed, key, postedKeys: changed.postedKeys.slice(-GITHUB_POSTED_KEYS_MAX), updatedAt: now };
      const written = bounded({ ...file, records: { ...file.records, [key]: next } }, now);
      await this.write(written);
      this.state = written;
      return next;
    });
  }

  openChecks(): Promise<readonly GitHubOpenCheck[]> {
    return this.enqueue(async () => (await this.load()).checks);
  }

  openCheck(check: GitHubOpenCheck): Promise<void> {
    return this.changeChecks((checks) => [...checks, check]);
  }

  closeCheck(id: string): Promise<void> {
    return this.changeChecks((checks) => checks.filter((check) => check.id !== id));
  }

  private changeChecks(change: (checks: readonly GitHubOpenCheck[]) => readonly GitHubOpenCheck[]): Promise<void> {
    return this.enqueue(async () => {
      const file = await this.load();
      const written = bounded({ ...file, checks: change(file.checks) }, Date.now());
      await this.write(written);
      this.state = written;
    });
  }

  /** Every record the mirror must look at: a running one, or one whose status comment may be out of date. */
  pending(): Promise<GitHubDelegationRecord[]> {
    return this.enqueue(async () =>
      Object.values((await this.load()).records).filter((record) => record.state === 'started' || record.statusDirty),
    );
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.queue.then(operation);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async load(): Promise<GitHubDelegationsFile> {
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
    let parsed: GitHubDelegationsFile | null = null;
    try {
      parsed = fileOf(JSON.parse(text));
    } catch {
      parsed = null;
    }
    if (parsed === null) {
      const aside = `${path}.corrupt-${Date.now()}`;
      await rename(path, aside).catch(() => undefined);
      console.warn(`[github-agent] delegation records were unreadable; moved them to ${aside} and started empty`);
      parsed = EMPTY_FILE;
    }
    this.state = parsed;
    return this.state;
  }

  private async write(file: GitHubDelegationsFile): Promise<void> {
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

let current: GitHubDelegationStore | null = null;

/** The booted store; null on a dashboard that is not the primary. */
export function setGitHubDelegations(v: GitHubDelegationStore | null): void {
  current = v;
}

export function currentGitHubDelegations(): GitHubDelegationStore | null {
  return current;
}
