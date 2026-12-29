/**
 * The Linear session map (PAN-6147 WI-4, FR-1, FR-6, D-7, D-8).
 *
 * One record per Linear Agent Session: its installation (the Linear workspace id), issue, team key,
 * the Overdeck project it runs in, its run and its state. Per issue, the file also keeps the issue's
 * current run. A run is the issue's work from a start until a stop from Linear: a session that starts
 * an issue joins the issue's active run, or opens a new run whose id is the session id. A stop from
 * any session of the active run stops it, and a late stop from an older run finds its own session
 * already `stopped`, so it cannot touch a newer run (D-8). PAN-6148 (mirroring) and PAN-6149
 * (replies) find a session by issue through `activeForIssue`. PAN-6148's mirror lists every target
 * session with `activeSessions`.
 *
 * PAN-6149 adds two states that belong to no run: `mention` (a mention or reply that went to the
 * issue's running agent as a message) and `conversation` (a mention answered by a project
 * conversation). A `conversation` record keeps the conversation's name (`conversationName`) and,
 * while Overdeck waits for the conversation's answer, a `pendingTurn` marker (when the message was
 * sent, the conversation's last message id before it, and how many posts failed). The conversation
 * relay lists those with `pendingConversationTurns` and clears the marker with `setPendingTurn`.
 * `activeForIssue` and `activeSessions` never return either state.
 *
 * The file is `${OVERDECK_HOME}/integrations/linear-sessions.json`. Persistence copies
 * `integration-ledger.ts`: directory 0700, a temp file written 0600 then renamed into place, every
 * operation on one promise queue, and memory replaced only after the rename, so a failed write leaves
 * the previous state (PAN-6146 D-17). A file that does not parse, or is not version 1, is moved aside
 * to `linear-sessions.json.corrupt-<ms>` and the store starts empty; invalid records are dropped on
 * read. Each write drops `stopped`, `refused`, `failed`, `conversation` and `mention` sessions and
 * `stopped` runs older than 30 days, then keeps the newest 1000 sessions by `updatedAt`.
 *
 * The file holds ids, keys, states and times only: never a token, a title, reply text, comment text,
 * question text or answer text (D-17, PAN-6149 NFR-3). A conversation name is an id.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { getOverdeckHome } from '../../../lib/paths.js';

export const LINEAR_SESSIONS_FILENAME = 'integrations/linear-sessions.json';
export const LINEAR_SESSIONS_MAX = 1000;
export const LINEAR_SESSIONS_RETAIN_MS = 30 * 24 * 3_600_000;

export type LinearSessionState = 'awaiting-project' | 'started' | 'stopped' | 'refused' | 'failed' | 'conversation' | 'mention';

/** PAN-6149 D-13: a mention conversation turn whose answer is not posted to Linear yet. */
export interface LinearPendingTurn {
  /** When the message that opened the turn was sent (ms). */
  readonly sentAt: number;
  /** The conversation's last message id before that message; null when none was read. */
  readonly baselineMessageId: string | null;
  /** Transient post failures so far. */
  readonly attempts: number;
  /** The entries of "To approve" that its answer may answer; absent when only the owner asked (PAN-7892). */
  readonly entryIds?: readonly string[];
}

export interface LinearSessionRecord {
  readonly sessionId: string;
  readonly installationId: string;
  readonly issueId: string;
  readonly teamKey: string;
  readonly projectKey: string | null;
  readonly runId: string | null;
  readonly state: LinearSessionState;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly startedAt: number | null;
  /** PAN-6149: the mention conversation's name, on a `conversation` record. */
  readonly conversationName?: string;
  /** PAN-6149: present while the conversation's answer waits to be posted. */
  readonly pendingTurn?: LinearPendingTurn;
}

export interface LinearRun {
  readonly runId: string;
  readonly state: 'active' | 'stopped';
  readonly startedAt: number;
  /**
   * Who opened the run; a session that joins it later changes nothing. Only the owner's own run shows its
   * questions in Linear. Missing in older files, which counts as not the owner (PAN-7892).
   */
  readonly startedByOwner?: boolean;
}

interface LinearSessionsFile {
  readonly v: 1;
  readonly sessions: Readonly<Record<string, LinearSessionRecord>>;
  readonly runs: Readonly<Record<string, LinearRun>>;
}

const EMPTY_FILE: LinearSessionsFile = { v: 1, sessions: {}, runs: {} };
const STATES: ReadonlySet<string> = new Set<LinearSessionState>([
  'awaiting-project',
  'started',
  'stopped',
  'refused',
  'failed',
  'conversation',
  'mention',
]);
/** Sessions a write drops once they are older than 30 days: the ended states plus the two run-less ones. */
const PRUNABLE_STATES: ReadonlySet<LinearSessionState> = new Set<LinearSessionState>(['stopped', 'refused', 'failed', 'conversation', 'mention']);

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

function isTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function pendingTurnOf(value: unknown): LinearPendingTurn | null {
  if (!isObject(value)) return null;
  const { sentAt, baselineMessageId, attempts, entryIds } = value;
  if (!isTime(sentAt) || !isTime(attempts)) return null;
  if (baselineMessageId !== null && !isText(baselineMessageId)) return null;
  if (entryIds !== undefined && !(Array.isArray(entryIds) && entryIds.every(isText))) return null;
  return { sentAt, baselineMessageId, attempts, ...(entryIds === undefined ? {} : { entryIds }) };
}

function recordOf(value: unknown): LinearSessionRecord | null {
  if (!isObject(value)) return null;
  const { sessionId, installationId, issueId, teamKey, projectKey, runId, state, createdAt, updatedAt, startedAt, conversationName } = value;
  if (!isText(sessionId) || !isText(installationId) || !isText(issueId) || !isText(teamKey)) return null;
  if (projectKey !== null && !isText(projectKey)) return null;
  if (runId !== null && !isText(runId)) return null;
  if (typeof state !== 'string' || !STATES.has(state)) return null;
  if (!isTime(createdAt) || !isTime(updatedAt)) return null;
  if (startedAt !== null && !isTime(startedAt)) return null;
  if (conversationName !== undefined && !isText(conversationName)) return null;
  let pendingTurn: LinearPendingTurn | null = null;
  if (value['pendingTurn'] !== undefined) {
    pendingTurn = pendingTurnOf(value['pendingTurn']);
    if (pendingTurn === null) return null;
  }
  return {
    sessionId,
    installationId,
    issueId: issueId.toUpperCase(),
    teamKey,
    projectKey,
    runId,
    state: state as LinearSessionState,
    createdAt,
    updatedAt,
    startedAt,
    ...(conversationName !== undefined ? { conversationName } : {}),
    ...(pendingTurn !== null ? { pendingTurn } : {}),
  };
}

function runOf(value: unknown): LinearRun | null {
  if (!isObject(value)) return null;
  const { runId, state, startedAt, startedByOwner } = value;
  if (!isText(runId) || (state !== 'active' && state !== 'stopped') || !isTime(startedAt)) return null;
  return { runId, state, startedAt, ...(typeof startedByOwner === 'boolean' ? { startedByOwner } : {}) };
}

/** The parsed file, or null when it is not a version-1 session file. Invalid records are dropped. */
function fileOf(value: unknown): LinearSessionsFile | null {
  if (!isObject(value) || value['v'] !== 1 || !isObject(value['sessions']) || !isObject(value['runs'])) return null;
  const sessions: Record<string, LinearSessionRecord> = {};
  for (const [key, raw] of Object.entries(value['sessions'])) {
    const record = recordOf(raw);
    if (record !== null && record.sessionId === key) sessions[key] = record;
  }
  const runs: Record<string, LinearRun> = {};
  for (const [issueId, raw] of Object.entries(value['runs'])) {
    const run = runOf(raw);
    if (run !== null) runs[issueId.toUpperCase()] = run;
  }
  return { v: 1, sessions, runs };
}

/** Drops ended, conversation and mention sessions and stopped runs older than 30 days, then keeps the newest 1000 sessions. */
function bounded(file: LinearSessionsFile, now: number): LinearSessionsFile {
  const cutoff = now - LINEAR_SESSIONS_RETAIN_MS;
  const kept = Object.values(file.sessions)
    .filter((record) => !(PRUNABLE_STATES.has(record.state) && record.updatedAt < cutoff))
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, LINEAR_SESSIONS_MAX);
  const sessions: Record<string, LinearSessionRecord> = {};
  for (const record of kept) sessions[record.sessionId] = record;
  const runs: Record<string, LinearRun> = {};
  for (const [issueId, run] of Object.entries(file.runs)) {
    if (run.state === 'stopped' && run.startedAt < cutoff) continue;
    runs[issueId] = run;
  }
  return { v: 1, sessions, runs };
}

export class LinearSessionStore {
  private state: LinearSessionsFile | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly path: () => string = () => join(getOverdeckHome(), LINEAR_SESSIONS_FILENAME)) {}

  get(sessionId: string): Promise<LinearSessionRecord | null> {
    return this.enqueue(async () => (await this.load()).sessions[sessionId] ?? null);
  }

  /** Writes the file, then replaces memory (commit rule of PAN-6146 D-17). */
  upsert(record: LinearSessionRecord): Promise<void> {
    return this.enqueue(async () => {
      const current = await this.load();
      const normalized = { ...record, issueId: record.issueId.toUpperCase() };
      await this.commit(bounded({ ...current, sessions: { ...current.sessions, [record.sessionId]: normalized } }, record.updatedAt));
    });
  }

  /**
   * D-8: joins the issue's active run or opens a new one (runId = the session id); writes the session
   * `started` with that runId and startedAt = now, in one write. Returns the runId. `startedByOwner` is
   * written only on a run that this call opens.
   */
  startInRun(record: Omit<LinearSessionRecord, 'runId' | 'state' | 'startedAt' | 'updatedAt'>, now: number, startedByOwner = false): Promise<string> {
    return this.enqueue(async () => {
      const current = await this.load();
      const issueId = record.issueId.toUpperCase();
      const existing = current.runs[issueId];
      const run: LinearRun = existing?.state === 'active' ? existing : { runId: record.sessionId, state: 'active', startedAt: now, startedByOwner };
      const started: LinearSessionRecord = { ...record, issueId, runId: run.runId, state: 'started', startedAt: now, updatedAt: now };
      await this.commit(
        bounded(
          { v: 1, sessions: { ...current.sessions, [record.sessionId]: started }, runs: { ...current.runs, [issueId]: run } },
          now,
        ),
      );
      return run.runId;
    });
  }

  /** The issue's current run, or null. */
  runOf(issueId: string): Promise<LinearRun | null> {
    return this.enqueue(async () => (await this.load()).runs[issueId.toUpperCase()] ?? null);
  }

  /**
   * D-8: marks the run `stopped` and every session with that runId `stopped`, in one write. No-op
   * when the run is not the issue's active run.
   */
  stopRun(issueId: string, runId: string, now: number): Promise<void> {
    return this.enqueue(async () => {
      const current = await this.load();
      const key = issueId.toUpperCase();
      const run = current.runs[key];
      if (run === undefined || run.state !== 'active' || run.runId !== runId) return;
      const sessions: Record<string, LinearSessionRecord> = {};
      for (const [sessionId, record] of Object.entries(current.sessions)) {
        sessions[sessionId] = record.issueId === key && record.runId === runId ? { ...record, state: 'stopped', updatedAt: now } : record;
      }
      await this.commit(bounded({ v: 1, sessions, runs: { ...current.runs, [key]: { ...run, state: 'stopped' } } }, now));
    });
  }

  /** The most recently started `started` session of the issue's active run (PAN-6148 posts progress here). */
  activeForIssue(issueId: string): Promise<LinearSessionRecord | null> {
    return this.enqueue(async () => {
      const current = await this.load();
      const key = issueId.toUpperCase();
      const run = current.runs[key];
      if (run === undefined || run.state !== 'active') return null;
      let best: LinearSessionRecord | null = null;
      for (const record of Object.values(current.sessions)) {
        if (record.issueId !== key || record.runId !== run.runId || record.state !== 'started') continue;
        if (best === null || (record.startedAt ?? 0) > (best.startedAt ?? 0)) best = record;
      }
      return best;
    });
  }

  /** PAN-6148 D-18: for every issue whose run is active, the session `activeForIssue` would return. */
  activeSessions(): Promise<LinearSessionRecord[]> {
    return this.enqueue(async () => {
      const current = await this.load();
      const best = new Map<string, LinearSessionRecord>();
      for (const record of Object.values(current.sessions)) {
        const run = current.runs[record.issueId];
        if (run === undefined || run.state !== 'active' || record.runId !== run.runId || record.state !== 'started') continue;
        const prior = best.get(record.issueId);
        if (prior === undefined || (record.startedAt ?? 0) > (prior.startedAt ?? 0)) best.set(record.issueId, record);
      }
      return [...best.values()];
    });
  }

  /**
   * PAN-6149: sets or (with null) removes a session's pending conversation turn and sets `updatedAt`
   * to `now`. No-op for an unknown session.
   */
  setPendingTurn(sessionId: string, pendingTurn: LinearPendingTurn | null, now: number): Promise<void> {
    return this.enqueue(async () => {
      const current = await this.load();
      const record = current.sessions[sessionId];
      if (record === undefined) return;
      const next: { -readonly [K in keyof LinearSessionRecord]: LinearSessionRecord[K] } = { ...record, updatedAt: now };
      if (pendingTurn === null) delete next.pendingTurn;
      else next.pendingTurn = pendingTurn;
      await this.commit(bounded({ ...current, sessions: { ...current.sessions, [sessionId]: next } }, now));
    });
  }

  /** PAN-6149 D-13: every `conversation` session that waits for its conversation's answer. */
  pendingConversationTurns(): Promise<LinearSessionRecord[]> {
    return this.enqueue(async () =>
      Object.values((await this.load()).sessions).filter((record) => record.state === 'conversation' && record.pendingTurn !== undefined),
    );
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.queue.then(operation);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async load(): Promise<LinearSessionsFile> {
    if (this.state) return this.state;
    const path = this.path();
    let text: string;
    try {
      text = await readFile(path, 'utf8');
    } catch (error) {
      // Only a missing file starts empty. Any other read error rejects without caching, so a later
      // write never replaces a session map this process could not read.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      this.state = EMPTY_FILE;
      return this.state;
    }
    let parsed: LinearSessionsFile | null = null;
    try {
      parsed = fileOf(JSON.parse(text));
    } catch {
      parsed = null;
    }
    if (parsed === null) {
      const aside = `${path}.corrupt-${Date.now()}`;
      await rename(path, aside).catch(() => undefined);
      console.warn(`[linear-agent] session map was unreadable; moved it to ${aside} and started empty`);
      parsed = EMPTY_FILE;
    }
    this.state = parsed;
    return this.state;
  }

  /** Writes `next`, then makes it the in-memory state. */
  private async commit(next: LinearSessionsFile): Promise<void> {
    await this.write(next);
    this.state = next;
  }

  private async write(file: LinearSessionsFile): Promise<void> {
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

let current: LinearSessionStore | null = null;

export function setLinearSessions(v: LinearSessionStore | null): void {
  current = v;
}

export function currentLinearSessions(): LinearSessionStore | null {
  return current;
}
