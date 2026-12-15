/**
 * The Rally delegation store (PAN-6509 WI-5, FR-2, NFR-1).
 *
 * Holds what the Rally delegation service must remember across a dashboard restart:
 * - the reading position in Rally's discussions (`cursor`): the workspace it belongs to, the time
 *   delegation was turned on (`floor`, D-13) and the time of the newest post read (`at`);
 * - one delegated run per issue id, the newest: the artifact it answers to (pinned by workspace,
 *   ObjectID and artifact ref, D-8), who asked, whether it is still active, the last derived state
 *   seen, whether a "needs a person" episode is open, and the mark keys of the updates already
 *   posted (`pr:<url>`, `ready:<url>`);
 * - the ObjectIDs of posts Overdeck wrote itself, so they are skipped when read back (D-10).
 *
 * The file is `${OVERDECK_HOME}/integrations/rally-delegations.json`, version 1. Persistence copies
 * `linear-mirror-ledger.ts`: directory 0700, a temp file written 0600 then renamed into place, every
 * operation on one promise queue, and memory replaced only after the rename, so a failed write
 * leaves the previous state. Only a missing file starts empty; any other read error rejects. A file
 * that does not parse, or is not version 1, is moved aside to `rally-delegations.json.corrupt-<ms>`
 * and the store starts empty; invalid runs are dropped on read. Each write drops finished runs not
 * updated for 30 days and keeps the newest 500 own-post ids; a run keeps its newest 200 keys.
 *
 * The file holds ids, mark keys, state names, pull request URLs and times only: never post text,
 * a name or a token (NFR-2).
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { getOverdeckHome } from '../../../lib/paths.js';

export const RALLY_DELEGATIONS_FILENAME = 'integrations/rally-delegations.json';
export const RALLY_FINISHED_RETAIN_MS = 30 * 24 * 3_600_000;
export const RALLY_OWN_POSTS_MAX = 500;
export const RALLY_RUN_KEYS_MAX = 200;

export interface RallyRun {
  /** The ObjectID of the Rally post that started the run. */
  readonly runId: string;
  readonly issueId: string;
  readonly projectKey: string;
  /** The Rally workspace ObjectID. */
  readonly workspaceId: string;
  /** The artifact's ObjectID. */
  readonly objectId: string;
  /** The artifact ref path every post of this run goes to. */
  readonly artifactRef: string;
  /** The Rally user ObjectID that asked. */
  readonly requestedBy: string;
  readonly state: 'active' | 'finished';
  readonly startedAt: number;
  readonly updatedAt: number;
  /** The last DerivedIssueState state name seen. */
  readonly lastState: string | null;
  readonly attentionOpen: boolean;
  /** Marks of updates posted (or given up on), oldest first. */
  readonly keys: readonly string[];
}

export interface RallyCursor {
  readonly workspaceId: string;
  /** When delegation was turned on: no post before it ever runs (D-13). */
  readonly floor: number;
  /** The newest post time read. */
  readonly at: number;
}

export type RallyRunStart = Pick<RallyRun, 'runId' | 'issueId' | 'projectKey' | 'workspaceId' | 'objectId' | 'artifactRef' | 'requestedBy'>;

interface RallyDelegationsFile {
  readonly v: 1;
  readonly cursor: RallyCursor | null;
  readonly runs: Readonly<Record<string, RallyRun>>;
  readonly ownPosts: readonly string[];
}

const EMPTY_FILE: RallyDelegationsFile = { v: 1, cursor: null, runs: {}, ownPosts: [] };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

function cursorOf(value: unknown): RallyCursor | null {
  if (!isObject(value)) return null;
  const { workspaceId, floor, at } = value;
  if (!isText(workspaceId) || !isTime(floor) || !isTime(at)) return null;
  return { workspaceId, floor, at };
}

function runOf(value: unknown): RallyRun | null {
  if (!isObject(value)) return null;
  const { runId, issueId, projectKey, workspaceId, objectId, artifactRef, requestedBy, state, startedAt, updatedAt, lastState, attentionOpen, keys } = value;
  if (![runId, issueId, projectKey, workspaceId, objectId, artifactRef, requestedBy].every(isText)) return null;
  if (state !== 'active' && state !== 'finished') return null;
  if (!isTime(startedAt) || !isTime(updatedAt)) return null;
  if (lastState !== null && typeof lastState !== 'string') return null;
  if (typeof attentionOpen !== 'boolean') return null;
  if (!Array.isArray(keys) || !keys.every((key) => typeof key === 'string')) return null;
  return {
    runId: runId as string,
    issueId: issueId as string,
    projectKey: projectKey as string,
    workspaceId: workspaceId as string,
    objectId: objectId as string,
    artifactRef: artifactRef as string,
    requestedBy: requestedBy as string,
    state,
    startedAt,
    updatedAt,
    lastState,
    attentionOpen,
    keys: keys.slice(-RALLY_RUN_KEYS_MAX),
  };
}

/** The parsed file, or null when it is not a version-1 store file. Invalid runs and ids are dropped. */
function fileOf(value: unknown): RallyDelegationsFile | null {
  if (!isObject(value) || value['v'] !== 1 || !isObject(value['runs']) || !Array.isArray(value['ownPosts'])) return null;
  const runs: Record<string, RallyRun> = {};
  for (const [issueId, raw] of Object.entries(value['runs'])) {
    const run = runOf(raw);
    if (run !== null && run.issueId === issueId) runs[issueId] = run;
  }
  const ownPosts = value['ownPosts'].filter(isText).slice(-RALLY_OWN_POSTS_MAX);
  return { v: 1, cursor: cursorOf(value['cursor']), runs, ownPosts };
}

/** Drops finished runs not updated for 30 days (when `now` is known) and keeps the newest 500 own-post ids. */
function bounded(file: RallyDelegationsFile, now: number | null): RallyDelegationsFile {
  let runs = file.runs;
  if (now !== null) {
    const cutoff = now - RALLY_FINISHED_RETAIN_MS;
    const kept: Record<string, RallyRun> = {};
    for (const [issueId, run] of Object.entries(file.runs)) {
      if (run.state === 'active' || run.updatedAt >= cutoff) kept[issueId] = run;
    }
    runs = kept;
  }
  return { v: 1, cursor: file.cursor, runs, ownPosts: file.ownPosts.slice(-RALLY_OWN_POSTS_MAX) };
}

function capKeys(run: RallyRun): RallyRun {
  return run.keys.length > RALLY_RUN_KEYS_MAX ? { ...run, keys: run.keys.slice(-RALLY_RUN_KEYS_MAX) } : run;
}

export class RallyDelegationStore {
  private state: RallyDelegationsFile | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly path: () => string = () => join(getOverdeckHome(), RALLY_DELEGATIONS_FILENAME)) {}

  cursor(): Promise<RallyCursor | null> {
    return this.enqueue(async () => (await this.load()).cursor);
  }

  setCursor(cursor: RallyCursor | null): Promise<void> {
    return this.enqueue(async () => {
      const current = await this.load();
      await this.commit(bounded({ ...current, cursor }, null));
    });
  }

  /** Joins the issue's active run of the same workspace and ObjectID, else opens a new one. */
  startRun(input: RallyRunStart, now: number): Promise<{ run: RallyRun; joined: boolean }> {
    return this.enqueue(async () => {
      const current = await this.load();
      const existing = current.runs[input.issueId];
      if (existing !== undefined && existing.state === 'active' && existing.workspaceId === input.workspaceId && existing.objectId === input.objectId) {
        return { run: existing, joined: true };
      }
      const run: RallyRun = {
        runId: input.runId,
        issueId: input.issueId,
        projectKey: input.projectKey,
        workspaceId: input.workspaceId,
        objectId: input.objectId,
        artifactRef: input.artifactRef,
        requestedBy: input.requestedBy,
        state: 'active',
        startedAt: now,
        updatedAt: now,
        lastState: null,
        attentionOpen: false,
        keys: [],
      };
      await this.commit(bounded({ ...current, runs: { ...current.runs, [input.issueId]: run } }, now));
      return { run, joined: false };
    });
  }

  run(issueId: string): Promise<RallyRun | null> {
    return this.enqueue(async () => (await this.load()).runs[issueId] ?? null);
  }

  activeRuns(): Promise<RallyRun[]> {
    return this.enqueue(async () => Object.values((await this.load()).runs).filter((run) => run.state === 'active'));
  }

  /** No-op when the run is not the issue's active run. The run's identity fields cannot change. */
  updateRun(issueId: string, runId: string, now: number, change: (run: RallyRun) => RallyRun): Promise<void> {
    return this.enqueue(async () => {
      const current = await this.load();
      const prior = current.runs[issueId];
      if (prior === undefined || prior.state !== 'active' || prior.runId !== runId) return;
      const changed = change(prior);
      const next: RallyRun = capKeys({
        ...changed,
        runId: prior.runId,
        issueId: prior.issueId,
        workspaceId: prior.workspaceId,
        objectId: prior.objectId,
        artifactRef: prior.artifactRef,
        startedAt: prior.startedAt,
        updatedAt: now,
      });
      await this.commit(bounded({ ...current, runs: { ...current.runs, [issueId]: next } }, now));
    });
  }

  /** Marks the issue's active run `runId` finished; a no-op for any other run. */
  finishRun(issueId: string, runId: string, now: number): Promise<void> {
    return this.updateRun(issueId, runId, now, (run) => ({ ...run, state: 'finished' }));
  }

  addOwnPost(postId: string): Promise<void> {
    return this.enqueue(async () => {
      const current = await this.load();
      if (current.ownPosts.includes(postId)) return;
      await this.commit(bounded({ ...current, ownPosts: [...current.ownPosts, postId] }, null));
    });
  }

  isOwnPost(postId: string): Promise<boolean> {
    return this.enqueue(async () => (await this.load()).ownPosts.includes(postId));
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.queue.then(operation);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async load(): Promise<RallyDelegationsFile> {
    if (this.state) return this.state;
    const path = this.path();
    let text: string;
    try {
      text = await readFile(path, 'utf8');
    } catch (error) {
      // Only a missing file starts empty. Any other read error rejects without caching, so a later
      // write never replaces a store this process could not read.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      this.state = EMPTY_FILE;
      return this.state;
    }
    let parsed: RallyDelegationsFile | null = null;
    try {
      parsed = fileOf(JSON.parse(text));
    } catch {
      parsed = null;
    }
    if (parsed === null) {
      const aside = `${path}.corrupt-${Date.now()}`;
      await rename(path, aside).catch(() => undefined);
      console.warn(`[rally-delegation] store was unreadable; moved it to ${aside} and started empty`);
      parsed = EMPTY_FILE;
    }
    this.state = parsed;
    return this.state;
  }

  /** Writes `next`, then makes it the in-memory state. */
  private async commit(next: RallyDelegationsFile): Promise<void> {
    await this.write(next);
    this.state = next;
  }

  private async write(file: RallyDelegationsFile): Promise<void> {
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
