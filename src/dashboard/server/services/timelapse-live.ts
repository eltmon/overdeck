/**
 * Streams new workspace commits into open timelapse panes (PAN-6669 WI-11,
 * PRD D13), behind the `pan.subscribeTimelapseLive` RPC.
 *
 * While a workspace has subscribers, one shared interval runs
 * `git rev-parse HEAD` in its checkout every 2 s. Each subscriber keeps its
 * own cursor, starting at the head sha its data was built from. When the
 * head differs from a cursor:
 *
 * - a head that descends from the cursor gives an `append` batch: the events
 *   of the commits in `<cursor>..<head>` and their attribute values;
 * - any other change (rebase, reset, force-push) gives `reset`, and the client
 *   refetches the whole timelapse.
 *
 * A subscriber is caught up as soon as it subscribes, so commits made
 * between its GET and its subscribe are not lost. Batches are memoized per
 * `(cursor, head)` within a tick, ticks never overlap, and the interval stops
 * when the last subscriber leaves. A server interval is used rather than a
 * file watcher because a worktree's `.git` is a file pointing at the common
 * dir and refs may live in `packed-refs`; `rev-parse` handles both.
 *
 * git runs through async `execFile` with argument arrays only.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import type { Attributes, TimelapseEvent } from '@overdeck/timelapse';
import { readGitEvents } from '@overdeck/timelapse/node';

import { hostGitEnv } from '../../../lib/git/folder-git.js';
import { attributeCommits } from '../../../lib/timelapse/attribution.js';
import { readCommitMeta, type CommitMeta } from '../../../lib/timelapse/commit-meta.js';
import { getWorkspaceById } from '../../../lib/workspaces/resolver.js';

const execFileAsync = promisify(execFile);

export const LIVE_INTERVAL_MS = 2_000;

export type TimelapseLiveBatchValue =
  | { kind: 'append'; headSha: string; events: TimelapseEvent[]; attributes: Attributes }
  | { kind: 'reset'; headSha: string };

export interface LiveGit {
  revParse(repo: string): Promise<string>;
  isAncestor(repo: string, ancestor: string, descendant: string): Promise<boolean>;
  readEvents(repo: string, from: string, head: string): Promise<TimelapseEvent[]>;
  readMeta(repo: string, from: string, head: string): Promise<ReadonlyMap<string, CommitMeta>>;
}

export interface TimelapseLiveDeps {
  intervalMs: number;
  git: LiveGit;
  attribute(commits: Iterable<CommitMeta>): Promise<Attributes>;
  /** The workspace's checkout path, or null when there is no such workspace. */
  resolveRepo(workspaceId: string): Promise<string | null>;
}

export class UnknownTimelapseWorkspaceError extends Error {
  constructor(readonly workspaceId: string) {
    super(`unknown workspace ${workspaceId}`);
    this.name = 'UnknownTimelapseWorkspaceError';
  }
}

/** Variables that would point git at another repository than `repo`. */
const REPO_OVERRIDE_VARS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY'];

async function gitEnv(repo: string): Promise<NodeJS.ProcessEnv> {
  const pinned = await hostGitEnv(repo);
  if (pinned) return pinned;
  const env = { ...process.env };
  for (const name of REPO_OVERRIDE_VARS) delete env[name];
  return env;
}

const defaultGit: LiveGit = {
  async revParse(repo) {
    const { stdout } = await execFileAsync('git', ['-C', repo, 'rev-parse', '--verify', 'HEAD^{commit}'], { encoding: 'utf8', env: await gitEnv(repo) });
    return stdout.trim();
  },
  async isAncestor(repo, ancestor, descendant) {
    try {
      await execFileAsync('git', ['-C', repo, 'merge-base', '--is-ancestor', ancestor, descendant], { encoding: 'utf8', env: await gitEnv(repo) });
      return true;
    } catch (error) {
      if ((error as { code?: unknown }).code === 1) return false;
      throw error;
    }
  },
  async readEvents(repo, from, head) {
    return (await readGitEvents({ repo, ref: head, from, env: await hostGitEnv(repo) })).events;
  },
  readMeta: (repo, from, head) => readCommitMeta({ repo, ref: head, from }),
};

const defaultDeps: TimelapseLiveDeps = {
  intervalMs: LIVE_INTERVAL_MS,
  git: defaultGit,
  attribute: (commits) => attributeCommits(commits),
  async resolveRepo(workspaceId) {
    return getWorkspaceById(workspaceId)?.path ?? null;
  },
};

interface Subscriber {
  last: string;
  onBatch(batch: TimelapseLiveBatchValue): void;
}

interface Watcher {
  repo: string;
  subscribers: Set<Subscriber>;
  timer: ReturnType<typeof setInterval>;
  ticking: boolean;
  /** A tick was requested while one ran; run again when it ends. */
  again: boolean;
}

export interface TimelapseLiveHub {
  /** Starts streaming batches for `workspaceId` from `fromSha`; resolves with the unsubscribe function. */
  subscribe(workspaceId: string, fromSha: string, onBatch: (batch: TimelapseLiveBatchValue) => void): Promise<() => void>;
}

export function createTimelapseLiveHub(overrides: Partial<TimelapseLiveDeps> = {}): TimelapseLiveHub {
  const deps: TimelapseLiveDeps = { ...defaultDeps, ...overrides };
  const watchers = new Map<string, Watcher>();

  async function batchFor(repo: string, last: string, head: string): Promise<TimelapseLiveBatchValue> {
    try {
      if (!(await deps.git.isAncestor(repo, last, head))) return { kind: 'reset', headSha: head };
      const [events, meta] = await Promise.all([deps.git.readEvents(repo, last, head), deps.git.readMeta(repo, last, head)]);
      return { kind: 'append', headSha: head, events, attributes: await deps.attribute(meta.values()) };
    } catch {
      // An unreadable cursor (for example a commit that was garbage-collected) is safest as a full refetch.
      return { kind: 'reset', headSha: head };
    }
  }

  async function runTick(watcher: Watcher): Promise<void> {
    let head: string;
    try {
      head = await deps.git.revParse(watcher.repo);
    } catch {
      return;
    }
    const batches = new Map<string, Promise<TimelapseLiveBatchValue>>();
    await Promise.all(
      [...watcher.subscribers].map(async (subscriber) => {
        const last = subscriber.last;
        if (last === head) return;
        let batch = batches.get(last);
        if (!batch) {
          batch = batchFor(watcher.repo, last, head);
          batches.set(last, batch);
        }
        const value = await batch;
        if (!watcher.subscribers.has(subscriber) || subscriber.last !== last) return;
        subscriber.last = head;
        subscriber.onBatch(value);
      }),
    );
  }

  function tick(watcher: Watcher): void {
    if (watcher.ticking) {
      watcher.again = true;
      return;
    }
    watcher.ticking = true;
    void runTick(watcher).finally(() => {
      watcher.ticking = false;
      if (watcher.again && watchers.get(watcher.repo) === watcher) {
        watcher.again = false;
        tick(watcher);
      }
    });
  }

  return {
    async subscribe(workspaceId, fromSha, onBatch) {
      const repo = await deps.resolveRepo(workspaceId);
      if (repo === null) throw new UnknownTimelapseWorkspaceError(workspaceId);
      let watcher = watchers.get(repo);
      if (!watcher) {
        const created: Watcher = {
          repo,
          subscribers: new Set(),
          timer: setInterval(() => tick(created), deps.intervalMs),
          ticking: false,
          again: false,
        };
        watcher = created;
        watchers.set(repo, watcher);
      }
      const subscriber: Subscriber = { last: fromSha, onBatch };
      watcher.subscribers.add(subscriber);
      // Catch this subscriber up now: commits may have landed since its data was built.
      tick(watcher);
      const owner = watcher;
      return () => {
        owner.subscribers.delete(subscriber);
        if (owner.subscribers.size === 0 && watchers.get(owner.repo) === owner) {
          clearInterval(owner.timer);
          watchers.delete(owner.repo);
        }
      };
    },
  };
}

let processHub: TimelapseLiveHub | null = null;

/** The process-wide hub the RPC handler uses. */
export function getTimelapseLiveHub(): TimelapseLiveHub {
  processHub ??= createTimelapseLiveHub();
  return processHub;
}
