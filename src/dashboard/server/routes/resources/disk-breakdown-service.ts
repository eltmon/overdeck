/**
 * PAN-5846 WI-5: the disk breakdown collector.
 *
 * A background service (primary dashboard only, D14) that measures each disk
 * source on its own cadence (D5) and keeps the latest `DiskBreakdownSnapshot`
 * in memory for `GET /api/resources`. Nothing measures on the request path.
 *
 * Every minute a tick reads the filesystem totals and whichever sources are
 * due: Docker every 5 min, each worktree every 30 min, caches and Overdeck
 * data every 30 min, protected roots every 60 min. Every `du` (and the
 * unshared-bytes walk) goes through one 1-wide limiter (NFR-2). A failed read
 * keeps the source's last good value with `stale: true` (D6). A source off
 * the Overdeck home's device is skipped (D4). Reclaim handlers call
 * `requestDiskBreakdownResample()` so freed bytes show at once (D15).
 * Each worktree keeps its own minute in the 30-minute cycle while it is
 * listed (PAN-6174), so the `du` forks spread over the cycle.
 * With no `/api/resources` viewer for 5 minutes a tick reads only the
 * filesystem totals; the next viewer starts a full tick at once (PAN-6438).
 *
 * Modeled on `paid-resources.ts` (start/stop/get/reset).
 */
import { basename } from 'node:path';
import { homedir } from 'node:os';

import type { DiskBreakdownCollectorStatus, DiskBreakdownFilesystem, DiskBreakdownSnapshot } from '@overdeck/contracts';

import { createPromiseConcurrencyLimiter } from '../../../../lib/concurrency.js';
import { buildDiskBreakdown, VENV_ENTRY_MIN_BYTES, type MeasuredSource, type ProtectedRoot } from '../../../../lib/disk-breakdown/build.js';
import { createDiskMeasurer, type DiskMeasurer, type WorktreeRecord } from '../../../../lib/disk-breakdown/measure.js';
import { DISK_CADENCE_MS, listDiskSources, type DiskSourceDefinition } from '../../../../lib/disk-breakdown/sources.js';
import { getOverdeckHome } from '../../../../lib/paths.js';
import { listProjectsAsync } from '../../../../lib/projects.js';
import { loadClosedIssueIds } from './reclaim.js';
import { isResourcesViewerActive } from './viewer-activity.js';

export const DISK_DU_CONCURRENCY = 1;
/**
 * PAN-6483: the most never-measured or overdue worktrees one tick measures, so
 * a cold boot or the first tick after an idle spell does not queue every
 * worktree's `du` at once. On-slot and resampled worktrees are not counted.
 */
export const DISK_WORKTREE_MAX_PER_TICK = 4;
/** PAN-6438 FR-10: the collector measures only while /api/resources had a viewer this recently. */
export const DISK_BREAKDOWN_VIEWER_TTL_MS = 5 * 60_000;

const DOCKER_KEY = 'docker';
const LISTING_KEY = 'listing';
const CLOSED_KEY = 'closed-state';
const TOOLS_KEY = 'tools';

export interface DiskBreakdownProject {
  key: string;
  path: string;
  workspacesDir?: string | undefined;
}

export interface DiskBreakdownCollectorDeps {
  measurer: DiskMeasurer;
  home: () => string;
  env: () => Readonly<Record<string, string | undefined>>;
  overdeckHome: () => string;
  listProjects: () => Promise<DiskBreakdownProject[]>;
  /** Issue ids (upper case) whose derived state is merged or closed. */
  loadClosedIssueIds: (issueIds: readonly string[]) => Promise<ReadonlySet<string>>;
  now: () => Date;
  warn: (message: string) => void;
  /** PAN-6438: false ⇒ skip du/Docker/listing; omitted ⇒ always true (test harnesses). */
  isViewerActive?: () => boolean;
  /** PAN-6483: backlog worktrees measured per tick; omitted ⇒ DISK_WORKTREE_MAX_PER_TICK. */
  maxWorktreesPerTick?: number;
}

export const defaultDiskBreakdownCollectorDeps = (): DiskBreakdownCollectorDeps => ({
  measurer: createDiskMeasurer(),
  home: () => homedir(),
  env: () => process.env,
  overdeckHome: () => getOverdeckHome(),
  listProjects: async () => (await listProjectsAsync()).map(({ key, config }) => ({
    key,
    path: config.path,
    workspacesDir: config.workspace?.workspaces_dir,
  })),
  // PAN-6438 FR-12: the same cache-first closed-issue read the snapshot uses.
  loadClosedIssueIds: (issueIds) => loadClosedIssueIds(issueIds),
  now: () => new Date(),
  warn: (message) => console.warn(`[disk-breakdown] ${message}`),
  isViewerActive: () => isResourcesViewerActive(DISK_BREAKDOWN_VIEWER_TTL_MS),
});

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function okStatus(at: string): DiskBreakdownCollectorStatus {
  return { ok: true, error: null, lastReadAt: at };
}

/** All collector state; replaced wholesale by reset so a stale tick cannot write into a new run. */
interface CollectorState {
  generation: number;
  deps: DiskBreakdownCollectorDeps;
  limit: ReturnType<typeof createPromiseConcurrencyLimiter>;
  /** Last read of each source (good, or kept with stale: true). */
  sources: Map<string, MeasuredSource>;
  /** Epoch ms when each due key is next due; absent = due now. */
  nextDue: Map<string, number>;
  definitions: DiskSourceDefinition[];
  worktrees: WorktreeRecord[];
  /** PAN-6174: each listed worktree's one-minute slot in the 30-minute cycle, by path. */
  worktreeSlots: Map<string, number>;
  protectedRoots: ProtectedRoot[];
  closedIssueIds: ReadonlySet<string>;
  /** PAN-6438 FR-14: when closedIssueIds was last read successfully (epoch ms). */
  closedStateReadAt: number | null;
  tools: { npm: boolean; bun: boolean; uv: boolean };
  dockerServerMajor: number | null;
  filesystem: DiskBreakdownFilesystem | null;
  collectors: { filesystem: DiskBreakdownCollectorStatus; docker: DiskBreakdownCollectorStatus };
  timer: ReturnType<typeof setInterval> | null;
  running: Promise<void> | null;
  rerun: boolean;
  snapshot: DiskBreakdownSnapshot | null;
  /** PAN-6438: due keys a resample named since the last tick; an idle tick measures only these. */
  resampleKeys: Set<string>;
}

let generation = 0;
let state: CollectorState | null = null;

function newState(deps: DiskBreakdownCollectorDeps): CollectorState {
  return {
    generation: ++generation,
    deps,
    limit: createPromiseConcurrencyLimiter(DISK_DU_CONCURRENCY),
    sources: new Map(),
    nextDue: new Map(),
    definitions: [],
    worktrees: [],
    worktreeSlots: new Map(),
    protectedRoots: [],
    closedIssueIds: new Set(),
    closedStateReadAt: null,
    tools: { npm: false, bun: false, uv: false },
    dockerServerMajor: null,
    filesystem: null,
    collectors: {
      filesystem: { ok: true, error: null, lastReadAt: null },
      docker: { ok: true, error: null, lastReadAt: null },
    },
    timer: null,
    running: null,
    rerun: false,
    snapshot: null,
    resampleKeys: new Set(),
  };
}

function live(current: CollectorState): boolean {
  return state === current && current.generation === generation;
}

function isDue(current: CollectorState, key: string, tickStart: number): boolean {
  const due = current.nextDue.get(key);
  return due === undefined || due <= tickStart;
}

/** Stamp from the tick's start so a 5-minute cadence lands on the 5-minute tick, success or failure. */
function markMeasured(current: CollectorState, key: string, tickStart: number, cadenceMs: number): void {
  current.nextDue.set(key, tickStart + cadenceMs);
}

/** PAN-6174: the number of one-minute slots in the worktree cycle (30). */
const WORKTREE_SLOTS = DISK_CADENCE_MS.worktree / DISK_CADENCE_MS.tick;

/**
 * PAN-6174: a worktree in `slot` is measured at minute `slot` of every
 * 30-minute cycle, so each tick measures about a thirtieth of the worktrees
 * instead of all of them every 30 minutes. Returns the first slot time after `tickStart`.
 */
export function nextWorktreeSlot(tickStart: number, slot: number): number {
  const cycle = DISK_CADENCE_MS.worktree;
  const phase = (slot % WORKTREE_SLOTS) * DISK_CADENCE_MS.tick;
  const sinceSlot = (((tickStart - phase) % cycle) + cycle) % cycle;
  return tickStart - sinceSlot + cycle;
}

/**
 * A worktree keeps its slot for as long as it is listed, so a listing refresh
 * that inserts or removes worktrees never moves an existing one (which would
 * measure it twice in one cycle). A new path takes the least-used slot
 * (lowest slot number on a tie).
 */
function worktreeSlot(current: CollectorState, path: string): number {
  const assigned = current.worktreeSlots.get(path);
  if (assigned !== undefined) return assigned;
  const used = new Array<number>(WORKTREE_SLOTS).fill(0);
  for (const slot of current.worktreeSlots.values()) used[slot] = (used[slot] ?? 0) + 1;
  const slot = used.indexOf(Math.min(...used));
  current.worktreeSlots.set(path, slot);
  return slot;
}

function publish(current: CollectorState): void {
  if (!live(current)) return;
  current.snapshot = buildDiskBreakdown({
    filesystem: current.filesystem,
    sources: [...current.sources.values()],
    protectedRoots: current.protectedRoots,
    closedIssueIds: current.closedIssueIds,
    toolsAvailable: current.tools,
    collectors: current.collectors,
    dockerServerMajor: current.dockerServerMajor,
    now: current.deps.now().toISOString(),
  });
}

function markStale(current: CollectorState, ids: Iterable<string>): void {
  for (const id of ids) {
    const previous = current.sources.get(id);
    if (previous) current.sources.set(id, { ...previous, stale: true });
  }
}

function worktreeSourceId(path: string): string {
  return `workspace:${path}`;
}

async function refreshListing(current: CollectorState): Promise<void> {
  const { deps } = current;
  const overdeckHome = deps.overdeckHome();
  const projects = await deps.listProjects();
  const worktrees: WorktreeRecord[] = [];
  const seen = new Set<string>();
  for (const project of projects) {
    let listed: WorktreeRecord[] = [];
    try {
      listed = await deps.measurer.listWorktrees({ path: project.path, workspacesDir: project.workspacesDir }, overdeckHome);
    } catch (error) {
      deps.warn(`worktree list failed for ${project.key}: ${errorMessage(error)}`);
    }
    // A path listed by two projects is measured once (D8).
    for (const worktree of listed) {
      if (seen.has(worktree.path)) continue;
      seen.add(worktree.path);
      worktrees.push(worktree);
    }
  }
  const definitions = listDiskSources({
    home: deps.home(),
    env: deps.env(),
    overdeckHome,
    projects: projects.map((project) => ({ key: project.key, path: project.path })),
  });

  // Protected roots by both their literal and resolved paths, so a symlinked root still contains its entries.
  const protectedRoots: ProtectedRoot[] = [];
  for (const definition of definitions) {
    if (definition.kind !== 'protected' || definition.protectedReason === null) continue;
    protectedRoots.push({ realPath: definition.path, reason: definition.protectedReason });
    const resolved = await deps.measurer.realPath(definition.path);
    if (resolved !== definition.path) protectedRoots.push({ realPath: resolved, reason: definition.protectedReason });
  }
  if (!live(current)) return;

  // Drop sources no longer listed: removed workspaces and sources of removed projects.
  const keep = new Set<string>([
    ...worktrees.map((worktree) => worktreeSourceId(worktree.path)),
    ...definitions.map((definition) => definition.id),
  ]);
  for (const id of current.sources.keys()) {
    if (!id.startsWith('docker:') && !keep.has(id)) current.sources.delete(id);
  }
  current.worktrees = worktrees;
  current.definitions = definitions;
  current.protectedRoots = protectedRoots;

  // PAN-6174: free the slot of any worktree no longer listed, so a later path reuses it.
  const listedPaths = new Set(worktrees.map((worktree) => worktree.path));
  for (const path of current.worktreeSlots.keys()) {
    if (!listedPaths.has(path)) current.worktreeSlots.delete(path);
  }
}

async function readFilesystemTotals(current: CollectorState): Promise<void> {
  const { deps } = current;
  try {
    const filesystem = await deps.measurer.readFilesystem(deps.overdeckHome());
    if (!live(current)) return;
    current.filesystem = filesystem;
    current.collectors = { ...current.collectors, filesystem: okStatus(filesystem.measuredAt) };
  } catch (error) {
    if (!live(current)) return;
    current.collectors = {
      ...current.collectors,
      filesystem: { ok: false, error: errorMessage(error), lastReadAt: current.collectors.filesystem.lastReadAt },
    };
  }
}

async function readDockerSources(current: CollectorState): Promise<void> {
  const { deps } = current;
  const dockerIds = () => [...current.sources.keys()].filter((id) => id.startsWith('docker:'));
  try {
    const docker = await deps.measurer.readDocker();
    // D4: Docker entries count only when Docker stores its data on the measured filesystem.
    const onFilesystem = await deps.measurer.sameDevice(docker.rootDir, deps.overdeckHome());
    if (!live(current)) return;
    for (const id of dockerIds()) current.sources.delete(id);
    if (onFilesystem) for (const source of docker.sources) current.sources.set(source.id, source);
    current.dockerServerMajor = docker.serverMajor;
    current.collectors = { ...current.collectors, docker: okStatus(deps.now().toISOString()) };
  } catch (error) {
    if (!live(current)) return;
    // D6: keep the last good Docker entries, marked stale; the builder then offers no prune.
    markStale(current, dockerIds());
    current.collectors = {
      ...current.collectors,
      docker: { ok: false, error: errorMessage(error), lastReadAt: current.collectors.docker.lastReadAt },
    };
  }
}

/** D4: a source that is missing or on another device is not part of this filesystem's breakdown. */
async function onMeasuredFilesystem(current: CollectorState, path: string): Promise<boolean> {
  return current.deps.measurer.sameDevice(path, current.deps.overdeckHome());
}

async function measureWorktreeSource(current: CollectorState, worktree: WorktreeRecord): Promise<void> {
  const { deps } = current;
  const id = worktreeSourceId(worktree.path);
  await current.limit(async () => {
    if (!(await onMeasuredFilesystem(current, worktree.path))) {
      if (live(current)) current.sources.delete(id);
      return;
    }
    try {
      const measured = await deps.measurer.measureWorktree(worktree.path);
      let venvUnsharedBytes: number | null = null;
      // The .venv walk runs in the same limiter slot as its du.
      if (measured.venvBytes !== null && measured.venvBytes >= VENV_ENTRY_MIN_BYTES) {
        try {
          venvUnsharedBytes = await deps.measurer.measureUnshared(`${worktree.path}/.venv`);
        } catch (error) {
          deps.warn(`unshared .venv walk failed for ${worktree.path}: ${errorMessage(error)}`);
        }
      }
      if (!live(current)) return;
      current.sources.set(id, {
        id,
        kind: 'workspace',
        label: worktree.issueId ? `${worktree.issueId} workspace` : basename(worktree.path),
        path: worktree.path,
        bytes: measured.bytes,
        newestChange: measured.newestChange,
        measuredAt: deps.now().toISOString(),
        stale: false,
        issueId: worktree.issueId,
        nodeModulesBytes: measured.nodeModulesBytes,
        venvBytes: measured.venvBytes,
        venvNewestChange: measured.venvNewestChange,
        venvUnsharedBytes,
      });
    } catch (error) {
      if (!live(current)) return;
      deps.warn(`du failed for ${worktree.path}: ${errorMessage(error)}`);
      markStale(current, [id]);
    }
  });
  publish(current);
}

async function measureDefinedSource(current: CollectorState, definition: DiskSourceDefinition): Promise<void> {
  const { deps } = current;
  await current.limit(async () => {
    if (!(await onMeasuredFilesystem(current, definition.path))) {
      if (live(current)) current.sources.delete(definition.id);
      return;
    }
    try {
      const measured = await deps.measurer.measureDir(definition.path);
      let unsharedBytes: number | null = null;
      // D17: what a cache clean frees is only the files no workspace hard-links.
      if (definition.kind === 'cache' && definition.candidateAction !== null) {
        try {
          unsharedBytes = await deps.measurer.measureUnshared(definition.path);
        } catch (error) {
          deps.warn(`unshared walk failed for ${definition.path}: ${errorMessage(error)}`);
        }
      }
      if (!live(current)) return;
      current.sources.set(definition.id, {
        id: definition.id,
        kind: definition.kind,
        label: definition.label,
        path: definition.path,
        bytes: measured.bytes,
        newestChange: measured.newestChange,
        measuredAt: deps.now().toISOString(),
        stale: false,
        issueId: null,
        unsharedBytes,
        candidateAction: definition.candidateAction,
      });
    } catch (error) {
      if (!live(current)) return;
      deps.warn(`du failed for ${definition.path}: ${errorMessage(error)}`);
      markStale(current, [definition.id]);
    }
  });
  publish(current);
}

async function refreshClosedState(current: CollectorState): Promise<void> {
  const issueIds = [...new Set(current.worktrees.flatMap((worktree) => (worktree.issueId ? [worktree.issueId] : [])))];
  try {
    const closed = await current.deps.loadClosedIssueIds(issueIds);
    if (live(current)) {
      current.closedIssueIds = closed;
      current.closedStateReadAt = current.deps.now().getTime();
    }
  } catch (error) {
    current.deps.warn(`closed-issue state read failed; keeping the last one: ${errorMessage(error)}`);
  }
}

async function refreshTools(current: CollectorState): Promise<void> {
  const [npm, bun, uv] = await Promise.all(['npm', 'bun', 'uv'].map((tool) => current.deps.measurer.probeTool(tool)));
  if (live(current)) current.tools = { npm: npm!, bun: bun!, uv: uv! };
}

/** PAN-6438 FR-10: while idle, measure exactly the sources a resample named. */
async function measureResampledOnly(current: CollectorState, keys: ReadonlySet<string>, tickStart: number): Promise<void> {
  if (keys.size === 0) return;
  const work: Array<Promise<void>> = [];
  if (keys.has(DOCKER_KEY)) {
    markMeasured(current, DOCKER_KEY, tickStart, DISK_CADENCE_MS.docker);
    work.push(readDockerSources(current).then(() => publish(current)));
  }
  for (const worktree of current.worktrees) {
    const key = worktreeSourceId(worktree.path);
    if (!keys.has(key)) continue;
    current.nextDue.set(key, nextWorktreeSlot(tickStart, worktreeSlot(current, worktree.path)));
    work.push(measureWorktreeSource(current, worktree));
  }
  for (const definition of current.definitions) {
    if (!keys.has(definition.id)) continue;
    markMeasured(current, definition.id, tickStart, definition.cadenceMs);
    work.push(measureDefinedSource(current, definition));
  }
  await Promise.allSettled(work);
}

async function runTick(current: CollectorState): Promise<void> {
  const tickStart = current.deps.now().getTime();
  await readFilesystemTotals(current);

  const viewerActive = current.deps.isViewerActive?.() ?? true;
  const resampleKeys = current.resampleKeys;
  current.resampleKeys = new Set();
  if (!viewerActive) {
    // PAN-6438: nobody is looking — statfs, plus only the sources a reclaim named; nothing else is stamped,
    // so every other source stays due for the next viewer. No listing, tools or closed-state read.
    await measureResampledOnly(current, resampleKeys, tickStart);
    publish(current);
    return;
  }

  if (isDue(current, LISTING_KEY, tickStart)) {
    markMeasured(current, LISTING_KEY, tickStart, DISK_CADENCE_MS.worktree);
    try {
      await refreshListing(current);
    } catch (error) {
      current.deps.warn(`source listing failed; keeping the last one: ${errorMessage(error)}`);
    }
  }
  if (!live(current)) return;

  const work: Array<Promise<void>> = [];
  if (isDue(current, TOOLS_KEY, tickStart)) {
    markMeasured(current, TOOLS_KEY, tickStart, DISK_CADENCE_MS.tools);
    work.push(refreshTools(current));
  }
  if (isDue(current, CLOSED_KEY, tickStart)) {
    markMeasured(current, CLOSED_KEY, tickStart, DISK_CADENCE_MS.closedState);
    work.push(refreshClosedState(current));
  }
  if (isDue(current, DOCKER_KEY, tickStart)) {
    markMeasured(current, DOCKER_KEY, tickStart, DISK_CADENCE_MS.docker);
    work.push(readDockerSources(current).then(() => publish(current)));
  }
  const maxBacklog = current.deps.maxWorktreesPerTick ?? DISK_WORKTREE_MAX_PER_TICK;
  let backlogScheduled = 0;
  for (const worktree of current.worktrees) {
    const key = worktreeSourceId(worktree.path);
    const resampled = resampleKeys.has(key);
    const due = current.nextDue.get(key);
    if (!resampled && due !== undefined && due > tickStart) continue;
    // PAN-6483: on-slot worktrees always run; never-measured or overdue ones are paced.
    const backlog = !resampled && (due === undefined || tickStart - due >= DISK_CADENCE_MS.tick);
    if (backlog && backlogScheduled >= maxBacklog) continue;
    if (backlog) backlogScheduled += 1;
    current.nextDue.set(key, nextWorktreeSlot(tickStart, worktreeSlot(current, worktree.path)));
    work.push(measureWorktreeSource(current, worktree));
  }
  for (const definition of current.definitions) {
    if (!isDue(current, definition.id, tickStart)) continue;
    markMeasured(current, definition.id, tickStart, definition.cadenceMs);
    work.push(measureDefinedSource(current, definition));
  }
  publish(current);
  await Promise.allSettled(work);
  publish(current);
}

/** One tick at a time; a tick requested while one runs starts when it ends. */
function startTick(current: CollectorState): Promise<void> {
  if (current.running) {
    current.rerun = true;
    return current.running;
  }
  current.running = runTick(current)
    .catch((error) => current.deps.warn(`tick failed: ${errorMessage(error)}`))
    .finally(() => {
      if (!live(current)) return;
      current.running = null;
      if (current.rerun) {
        current.rerun = false;
        void startTick(current);
      }
    });
  return current.running;
}

export function getLatestDiskBreakdown(): DiskBreakdownSnapshot | null {
  return state?.snapshot ?? null;
}

/** PAN-6438 FR-14: true while the collector's closed-issue answers are younger than `maxAgeMs`. */
export function isDiskClosedStateFresh(maxAgeMs = 2 * DISK_CADENCE_MS.closedState, nowMs = Date.now()): boolean {
  const readAt = state?.closedStateReadAt ?? null;
  return readAt !== null && nowMs - readAt < maxAgeMs;
}

/** Measure now, then every minute. Idempotent; returns the stop function. */
export function startDiskBreakdownCollector(deps: DiskBreakdownCollectorDeps = defaultDiskBreakdownCollectorDeps()): () => void {
  if (state?.timer) return stopDiskBreakdownCollector;
  const current = state ?? newState(deps);
  state = current;
  void startTick(current);
  current.timer = setInterval(() => {
    void startTick(current);
  }, DISK_CADENCE_MS.tick);
  current.timer.unref?.();
  return stopDiskBreakdownCollector;
}

export function stopDiskBreakdownCollector(): void {
  if (state?.timer) clearInterval(state.timer);
  if (state) state.timer = null;
}

/**
 * D15: measure the named sources (entry ids) at once, with the filesystem.
 * `docker:*` ids all map to the one Docker read; `venv:<worktree>/.venv` to its worktree.
 */
export function requestDiskBreakdownResample(sourceIds: readonly string[]): void {
  const current = state;
  if (!current) return;
  for (const id of sourceIds) {
    let key = id;
    if (id.startsWith('docker:')) key = DOCKER_KEY;
    else if (id.startsWith('venv:')) key = worktreeSourceId(id.slice('venv:'.length).replace(/\/\.venv$/, ''));
    current.nextDue.delete(key);
    // PAN-6438: an idle tick measures exactly these keys.
    current.resampleKeys.add(key);
  }
  void startTick(current);
}

/** PAN-6438 D12: a viewer arrived after the disk TTL lapsed — measure now instead of at the next minute. */
export function notifyDiskBreakdownViewerActive(): void {
  const current = state;
  if (!current?.timer) return;
  void startTick(current);
}

/** Resolves when the running tick (and any rerun it queued) has settled. Tests only. */
export async function settleDiskBreakdownForTests(): Promise<void> {
  while (state?.running) await state.running;
}

export function resetDiskBreakdownForTests(): void {
  stopDiskBreakdownCollector();
  generation += 1;
  state = null;
}
