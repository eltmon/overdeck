/**
 * PAN-7371: the delivery metrics answers Work → Analytics reads.
 *
 * Working out one answer takes seconds, so a read never waits for it. The store
 * keeps the last whole answer of each project and window, in memory and in
 * `<overdeck home>/delivery-metrics/<project>-<days>.json`, and answers from
 * that. An answer older than 30 seconds is still the answer, and starts one
 * refresh behind it. Refreshes run one at a time over all projects, because
 * "All projects" asks for every project at once.
 *
 * Without a kept answer a read says `building`. After a failed refresh nothing
 * is tried for 30 seconds: a kept answer is given with `refreshFailed`, and
 * without one the read throws, which the route answers with a 500. A failure
 * logs the project key, never its cause.
 *
 * The file only saves the wait after a restart, so it may be deleted.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Effect } from 'effect';
import type { DeliveryMetricsResponse, DeliveryWindowDays } from '@overdeck/contracts';

import { getOverdeckHome } from '../../../lib/paths.js';
import { getProjectSync, resolveProjectFromIssueSync, type ProjectConfig } from '../../../lib/projects.js';
import { buildDeliveryAttempts } from './delivery-attempts.js';
import { pendingDeliveryTimelineIssues } from './delivery-timeline-recorder.js';

/** An answer older than this is refreshed, and a failed refresh is not repeated sooner. */
const REFRESH_AFTER_MS = 30_000;

type ReadyAnswer = Extract<DeliveryMetricsResponse, { status: 'ready' }>;

interface KeptAnswer {
  /** Raise it when the answer changes its shape: the file outlives an update. */
  version: 1;
  /** When the build ended, epoch ms. */
  builtAt: number;
  response: ReadyAnswer;
}

export interface DeliveryMetricsStoreDeps {
  now(): number;
  getProject(projectKey: string): ProjectConfig | null;
  build(projectKey: string, days: DeliveryWindowDays): Promise<DeliveryMetricsResponse | null>;
  /** Where the answers are kept over a restart. */
  directory: string;
  /** How many merges of the project wait for their timeline. */
  timelinesPending(projectKey: string): number;
}

export interface DeliveryMetricsStore {
  /** The answer for one project and window, or null for an unknown project. Never waits for a build. */
  read(projectKey: string, days: DeliveryWindowDays): Promise<DeliveryMetricsResponse | null>;
  /** Resolves when the refreshes started so far have ended and their files are written. */
  settled(): Promise<void>;
}

interface Entry {
  kept: KeptAnswer | null;
  /** The one read of the file. */
  loaded: Promise<void> | null;
  refreshing: boolean;
  /** When the last refresh failed; null when it succeeded or none ran. */
  failedAt: number | null;
}

function defaultDeps(): DeliveryMetricsStoreDeps {
  return {
    now: () => Date.now(),
    getProject: (projectKey) => getProjectSync(projectKey),
    build: (projectKey, days) => Effect.runPromise(buildDeliveryAttempts(projectKey, days)),
    directory: join(getOverdeckHome(), 'delivery-metrics'),
    timelinesPending: (projectKey) =>
      pendingDeliveryTimelineIssues().filter((issueId) => resolveProjectFromIssueSync(issueId)?.projectKey === projectKey).length,
  };
}

export function createDeliveryMetricsStore(overrides: Partial<DeliveryMetricsStoreDeps> = {}): DeliveryMetricsStore {
  const deps = { ...defaultDeps(), ...overrides };
  const entries = new Map<string, Entry>();
  let queue: Promise<void> = Promise.resolve();

  const fileOf = (projectKey: string, days: DeliveryWindowDays) => join(deps.directory, `${encodeURIComponent(projectKey)}-${days}.json`);

  /** A missing or unusable file only means that there is no kept answer. */
  const load = async (entry: Entry, projectKey: string, days: DeliveryWindowDays): Promise<void> => {
    try {
      const kept = JSON.parse(await readFile(fileOf(projectKey, days), 'utf8')) as KeptAnswer;
      if (kept.version !== 1 || !Number.isFinite(kept.builtAt) || kept.response.status !== 'ready'
        || kept.response.projectKey !== projectKey || kept.response.days !== days || !Array.isArray(kept.response.attempts)) return;
      entry.kept = kept;
    } catch {
      // No answer yet, or a broken file: the first refresh writes a new one.
    }
  };

  const keep = async (projectKey: string, days: DeliveryWindowDays, kept: KeptAnswer): Promise<void> => {
    const file = fileOf(projectKey, days);
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      await mkdir(deps.directory, { recursive: true });
      await writeFile(temporary, JSON.stringify(kept), { mode: 0o600 });
      await rename(temporary, file);
    } catch {
      await rm(temporary, { force: true }).catch(() => undefined);
      console.warn(`[delivery-metrics] could not keep the answer for ${projectKey}`);
    }
  };

  const refresh = async (entry: Entry, projectKey: string, days: DeliveryWindowDays): Promise<void> => {
    try {
      const response = await deps.build(projectKey, days);
      if (response?.status !== 'ready') throw new Error('the project left the registry or changed its layout');
      entry.kept = { version: 1, builtAt: deps.now(), response };
      entry.failedAt = null;
    } catch {
      entry.failedAt = deps.now();
      console.error(`[delivery-metrics] refresh failed for ${projectKey}`);
      return;
    } finally {
      entry.refreshing = false;
    }
    await keep(projectKey, days, entry.kept);
  };

  /** Milliseconds since `at`; a time in the future counts as long ago. */
  const ageOf = (at: number | undefined | null): number => {
    const age = at == null ? Infinity : deps.now() - at;
    return age < 0 ? Infinity : age;
  };

  return {
    async read(projectKey, days) {
      const project = deps.getProject(projectKey);
      if (!project) return null;
      if (project.workspace?.type === 'polyrepo' || !project.path) {
        return { status: 'unavailable', projectKey, reason: 'unsupported-layout' };
      }
      const key = `${projectKey}\n${days}`;
      let entry = entries.get(key);
      if (!entry) {
        entry = { kept: null, loaded: null, refreshing: false, failedAt: null };
        entries.set(key, entry);
      }
      const current = entry;
      current.loaded ??= load(current, projectKey, days);
      await current.loaded;

      if (!current.refreshing && ageOf(current.kept?.builtAt) > REFRESH_AFTER_MS && ageOf(current.failedAt) >= REFRESH_AFTER_MS) {
        current.refreshing = true;
        queue = queue.then(() => refresh(current, projectKey, days));
      }
      if (current.kept) {
        return {
          ...current.kept.response,
          refreshing: current.refreshing,
          refreshFailed: current.failedAt !== null,
          timelinesPending: deps.timelinesPending(projectKey),
        };
      }
      if (current.refreshing) return { status: 'building', projectKey };
      throw new Error('no delivery metrics');
    },
    settled: () => queue,
  };
}

let processStore: DeliveryMetricsStore | null = null;

/** The store of this process, which the route reads. */
export function getDeliveryMetricsStore(): DeliveryMetricsStore {
  processStore ??= createDeliveryMetricsStore();
  return processStore;
}
