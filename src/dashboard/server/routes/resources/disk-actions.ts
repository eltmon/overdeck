/**
 * PAN-5846: the disk reclaim handlers of the resource action door.
 *
 * Every target comes from the disk breakdown the Resources page shows (D3);
 * a target not there is HTTP 404. The door calls `recheckTarget` at execute
 * for these non-pane items (D2), so a target that vanished is `gone` and one
 * whose action is no longer offered is refused. A successful reclaim asks
 * the collector to measure the touched sources again at once (D15).
 *
 * Commands run through `execFile` argument vectors, never a shell (NFR-1).
 * Tests inject every effect through `setDiskActionDepsForTests()`.
 */
import { execFile as execFileCallback } from 'node:child_process';
import { lstat, realpath, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

import { Effect } from 'effect';
import type { DiskBreakdownEntry, DiskBreakdownSnapshot, ResourceActionId, ResourceActionRequestItem } from '@overdeck/contracts';

import { isPathInside } from '../../../../lib/disk-breakdown/build.js';
import { KEPT_VOLUME_ID } from '../../../../lib/disk-breakdown/docker.js';
import { keptVolumeRemoved, readVolumeUse, volumeInUse } from '../../../../lib/workspace-manager/kept-volumes.js';
import { listProtectedRoots } from '../../../../lib/disk-breakdown/sources.js';
import { getOverdeckHome } from '../../../../lib/paths.js';
import { listProjectsAsync } from '../../../../lib/projects.js';
import { getDerivedIssueState } from '../../services/derived-issue-state.js';
import {
  TargetNotShownError,
  type ResolvedActionItem,
  type ResourceActionExecuteOutcome,
  type ResourceActionHandler,
  type ResourceActionHandlers,
  type ResourceActionRecheck,
} from './action-door.js';
import { formatDecimalBytes } from './agent-actions.js';
import { getLatestDiskBreakdown, isDiskClosedStateFresh, requestDiskBreakdownResample } from './disk-breakdown-service.js';
import type { HeldResources } from './held-by-issue.js';

const DOCKER_PRUNE_TIMEOUT_MS = 300_000;
const CACHE_CLEAN_TIMEOUT_MS = 600_000;
const EXEC_MAX_BUFFER = 16 * 1024 * 1024;

export interface DiskActionDeps {
  breakdown: () => DiskBreakdownSnapshot | null;
  execFile: (file: string, args: readonly string[], options: { timeout: number }) => Promise<{ stdout: string; stderr: string }>;
  resample: (entryIds: readonly string[]) => void;
  /** Deletes a path; reclaim-venv only, after the live checks. */
  rm: (path: string, options: { recursive: true; force: false }) => Promise<void>;
  realpath: (path: string) => Promise<string>;
  lstat: (path: string) => Promise<{ isDirectory(): boolean; isSymbolicLink(): boolean }>;
  /** The protected roots (D12), as `listProtectedRoots()` lists them. */
  protectedRoots: () => Promise<Array<{ path: string; reason: string }>>;
  /** PAN-6438 FR-14: false while the collector's closed-issue answers are too old to authorize a .venv delete. */
  closedStateFresh: () => boolean;
  /** PAN-6438 FR-14: the authoritative single-issue read, run once per confirmed .venv delete. */
  isIssueFinished: (issueId: string) => Promise<boolean>;
  /** Drops the date and writes the line in the activity feed. */
  keptVolumeRemoved: (volume: string, how: string) => Promise<void>;
}

async function defaultProtectedRoots(): Promise<Array<{ path: string; reason: string }>> {
  const projects = (await listProjectsAsync()).map(({ key, config }) => ({ key, path: config.path }));
  return listProtectedRoots({ home: homedir(), env: process.env, overdeckHome: getOverdeckHome(), projects })
    .map((root) => ({ path: root.path, reason: root.reason }));
}

const execFileAsync = promisify(execFileCallback);

const DEFAULT_DEPS: DiskActionDeps = {
  breakdown: getLatestDiskBreakdown,
  execFile: async (file, args, options) => {
    const { stdout, stderr } = await execFileAsync(file, [...args], { ...options, encoding: 'utf8', maxBuffer: EXEC_MAX_BUFFER });
    return { stdout, stderr };
  },
  resample: requestDiskBreakdownResample,
  rm: (path, options) => rm(path, options),
  realpath: (path) => realpath(path),
  lstat: (path) => lstat(path),
  protectedRoots: defaultProtectedRoots,
  closedStateFresh: () => isDiskClosedStateFresh(),
  isIssueFinished: async (issueId) => {
    const derived = await getDerivedIssueState(issueId);
    return derived.state === 'merged' || derived.state === 'closed';
  },
  keptVolumeRemoved: (volume, how) => keptVolumeRemoved(volume, how),
};

let deps: DiskActionDeps = DEFAULT_DEPS;

export function setDiskActionDepsForTests(partial: Partial<DiskActionDeps>): void {
  deps = { ...DEFAULT_DEPS, ...partial };
}

export function resetDiskActionDepsForTests(): void {
  deps = DEFAULT_DEPS;
}

// ─── Shared ──────────────────────────────────────────────────────────────────

function notShown(target: string): TargetNotShownError {
  return new TargetNotShownError(`${target} is not shown on the Resources page`);
}

function findEntry(entryId: string): DiskBreakdownEntry | undefined {
  return deps.breakdown()?.entries.find((entry) => entry.id === entryId);
}

function mountName(): string {
  return deps.breakdown()?.filesystem?.mount ?? 'disk';
}

/** The bytes line, over the items that can run. */
function freesLine(items: readonly ResolvedActionItem[], where: string): string[] {
  const runnable = items.filter((item) => item.refusal === null);
  if (runnable.length === 0) return [];
  const bytes = runnable.reduce((sum, item) => sum + (item.diskBytes ?? 0), 0);
  return [`Frees about ${formatDecimalBytes(bytes)} ${where}`];
}

/** The first line of a failed command's stderr, else its message. */
function commandError(error: unknown): string {
  const stderr = (error as { stderr?: unknown } | null)?.stderr;
  const firstLine = typeof stderr === 'string' ? stderr.split('\n').map((line) => line.trim()).find((line) => line !== '') : undefined;
  if (firstLine) return firstLine;
  return error instanceof Error ? error.message : String(error);
}

function nonPaneItem(action: ResourceActionId, entry: DiskBreakdownEntry, label: string, refusal: string | null): ResolvedActionItem {
  return {
    action,
    targetId: entry.id,
    paneId: null,
    agentId: null,
    issueId: entry.issueId,
    conversationName: null,
    label,
    ramBytes: null,
    diskBytes: entry.reclaimBytes,
    lastActivity: null,
    targetClass: null,
    refusal,
  };
}

// ─── Docker prunes (D10) ─────────────────────────────────────────────────────

const DOCKER_UNREADABLE = 'Refused: Docker cannot be read now, so nothing is pruned';

interface DockerPruneSpec {
  action: ResourceActionId;
  entryId: string;
  args: readonly string[];
  /** What the count counts. */
  noun: string;
  title: string;
  confirmLabel: string;
  keeps: string;
}

/** Why a Docker entry offers no prune now, or null when it does. */
function dockerRefusal(spec: DockerPruneSpec, entry: DiskBreakdownEntry): string | null {
  if (entry.actionId === spec.action) return null;
  if (entry.stale || deps.breakdown()?.collectors.docker.ok === false) return DOCKER_UNREADABLE;
  if (entry.bytes === 0) return 'Refused: there is nothing to prune';
  if (spec.action === 'reclaim-docker-volumes') {
    return 'Refused: this Docker version also removes named volumes on volume prune (Docker 23 or later is needed)';
  }
  return DOCKER_UNREADABLE;
}

function dockerPrune(spec: DockerPruneSpec): ResourceActionHandler {
  const command = `docker ${spec.args.join(' ')}`;
  return {
    resolve(_request: ResourceActionRequestItem) {
      const entry = findEntry(spec.entryId);
      if (!entry) throw notShown(spec.entryId);
      const label = entry.count === null ? entry.label : `${entry.label} (${entry.count} ${spec.noun})`;
      return [nonPaneItem(spec.action, entry, label, dockerRefusal(spec, entry))];
    },
    title: () => spec.title,
    confirmLabel: () => spec.confirmLabel,
    whatHappens: (items) => [`Runs: ${command}`, ...freesLine(items, `on ${mountName()}`), spec.keeps],
    recheckTarget(item): Effect.Effect<ResourceActionRecheck> {
      return Effect.sync(() => {
        const entry = findEntry(item.targetId);
        if (!entry) return 'gone';
        const refusal = dockerRefusal(spec, entry);
        return refusal === null ? 'ok' : { refusal };
      });
    },
    execute(item): Effect.Effect<ResourceActionExecuteOutcome> {
      return Effect.promise(async (): Promise<ResourceActionExecuteOutcome> => {
        try {
          await deps.execFile('docker', spec.args, { timeout: DOCKER_PRUNE_TIMEOUT_MS });
        } catch (error) {
          return { outcome: 'failed', error: commandError(error) };
        }
        deps.resample([item.targetId]);
        return { outcome: 'done' };
      });
    },
  };
}

// ─── Workspace .venv (D9, D12, D19) ──────────────────────────────────────────

const VENV_PREFIX = 'venv:';

/** `~` for the home directory, as the page shows paths. */
function shortenHome(path: string): string {
  return path.replace(/^\/(?:home|Users)\/[^/]+(?=\/|$)/, '~');
}

/** D3: entry id, then a venv entry's issue id, then the path. */
function findVenvTarget(snapshot: DiskBreakdownSnapshot | null, target: string): DiskBreakdownEntry | undefined {
  const entries = snapshot?.entries ?? [];
  return entries.find((entry) => entry.id === target)
    ?? entries.find((entry) => entry.kind === 'venv' && entry.issueId !== null && entry.issueId === target.toUpperCase())
    ?? entries.find((entry) => entry.path === target);
}

function notWorkspaceVenv(path: string): string {
  return `Refused: ${path} is not a workspace .venv`;
}

/** D19: the refusals the snapshot alone can decide, first that applies. */
function venvSnapshotRefusal(entry: DiskBreakdownEntry, snapshot: DiskBreakdownSnapshot | null, held: HeldResources | null): string | null {
  const path = entry.path ?? entry.id;
  const issue = entry.issueId ?? 'This workspace';
  if (entry.protected) return `Refused: ${path} is protected (${entry.protectedReason ?? 'Overdeck never deletes it'})`;
  if (entry.kind !== 'venv' || entry.path === null || !entry.path.endsWith('/.venv')) return notWorkspaceVenv(path);
  // PAN-6438 FR-14: the preview wakes the collector, which re-reads closed state on that tick.
  if (!deps.closedStateFresh()) return `Refused: ${issue}'s closed state is being re-read; try again in a minute`;
  if (!entry.closedIssue) return `Refused: ${issue} is not merged or closed; its .venv may still be in use`;
  const worktree = dirname(entry.path);
  const inWorkspace = snapshot?.entries.some((candidate) => candidate.kind === 'workspace' && candidate.path === worktree) ?? false;
  if (!inWorkspace) return notWorkspaceVenv(path);
  const liveAgents = held?.issues.find((row) => row.issueId === entry.issueId)?.liveAgents.length ?? 0;
  if (liveAgents > 0) return `Refused: ${issue} has a live agent that may be using this .venv`;
  return null;
}

function errorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
}

/** D12b, D19: realpath and lstat containment, just before deletion. */
async function venvLiveRefusal(path: string): Promise<ResourceActionRecheck> {
  let real: string;
  let parentReal: string;
  try {
    real = await deps.realpath(path);
    parentReal = await deps.realpath(dirname(path));
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return 'gone';
    throw error;
  }
  if (real !== join(parentReal, '.venv')) return { refusal: notWorkspaceVenv(path) };
  const stat = await deps.lstat(path);
  if (stat.isSymbolicLink() || !stat.isDirectory()) return { refusal: notWorkspaceVenv(path) };
  for (const root of await deps.protectedRoots()) {
    let rootReal = root.path;
    try {
      rootReal = await deps.realpath(root.path);
    } catch {
      // A missing root holds nothing; its literal path is still checked.
    }
    if (isPathInside(real, rootReal) || isPathInside(real, root.path)) return { refusal: `Refused: ${path} is protected (${root.reason})` };
  }
  return 'ok';
}

function venvPathOf(item: ResolvedActionItem): string {
  return item.targetId.startsWith(VENV_PREFIX) ? item.targetId.slice(VENV_PREFIX.length) : item.targetId;
}

const venvHandler: ResourceActionHandler = {
  resolve(request: ResourceActionRequestItem, held: HeldResources) {
    const target = request.target ?? '';
    const snapshot = deps.breakdown();
    const entry = findVenvTarget(snapshot, target);
    if (!entry) throw notShown(target);
    const label = `${entry.issueId ?? entry.label} .venv  (${shortenHome(entry.path ?? entry.id)})`;
    return [nonPaneItem('reclaim-venv', entry, label, venvSnapshotRefusal(entry, snapshot, held))];
  },
  title: (items) => (items.length === 1 && items[0]!.issueId ? `Delete ${items[0]!.issueId}'s .venv` : 'Delete workspace .venv'),
  confirmLabel: () => 'Delete .venv',
  whatHappens: (items) => [
    ...items.filter((item) => item.refusal === null).map((item) => `Deletes ${venvPathOf(item)}`),
    ...freesLine(items, `on ${mountName()}`),
    'The next run that needs it recreates the .venv',
  ],
  recheckTarget(item, held): Effect.Effect<ResourceActionRecheck> {
    return Effect.promise(async (): Promise<ResourceActionRecheck> => {
      const snapshot = deps.breakdown();
      const entry = snapshot?.entries.find((candidate) => candidate.id === item.targetId);
      if (!entry || entry.path === null) return 'gone';
      const refusal = venvSnapshotRefusal(entry, snapshot, held);
      if (refusal !== null) return { refusal };
      // PAN-6438 FR-14: an issue reopened since the breakdown marked it closed keeps its .venv.
      if (entry.issueId === null || !(await deps.isIssueFinished(entry.issueId))) {
        return { refusal: `Refused: ${entry.issueId ?? 'This workspace'} is not merged or closed; its .venv may still be in use` };
      }
      return venvLiveRefusal(entry.path);
    });
  },
  execute(item): Effect.Effect<ResourceActionExecuteOutcome> {
    return Effect.promise(async (): Promise<ResourceActionExecuteOutcome> => {
      const path = venvPathOf(item);
      try {
        await deps.rm(path, { recursive: true, force: false });
      } catch (error) {
        const code = errorCode(error);
        if (code === 'EACCES' || code === 'EPERM') {
          return { outcome: 'failed', error: 'Permission denied: some files belong to another user (a container created them)' };
        }
        return { outcome: 'failed', error: error instanceof Error ? error.message : String(error) };
      }
      deps.resample([item.targetId, `workspace:${dirname(path)}`]);
      return { outcome: 'done' };
    });
  },
};

// ─── Package-manager caches (D11) ────────────────────────────────────────────

interface CacheCleanSpec {
  action: ResourceActionId;
  entryId: string;
  tool: string;
  args: readonly string[];
  title: string;
  confirmLabel: string;
}

function cacheRefusal(spec: CacheCleanSpec, entry: DiskBreakdownEntry): string | null {
  if (entry.actionId === spec.action) return null;
  return `Refused: ${spec.tool} is not on this dashboard's PATH`;
}

function cacheClean(spec: CacheCleanSpec): ResourceActionHandler {
  const command = [spec.tool, ...spec.args].join(' ');
  return {
    resolve() {
      const entry = findEntry(spec.entryId);
      if (!entry) throw notShown(spec.entryId);
      return [nonPaneItem(spec.action, entry, entry.label, cacheRefusal(spec, entry))];
    },
    title: () => spec.title,
    confirmLabel: () => spec.confirmLabel,
    whatHappens: (items) => {
      const path = findEntry(spec.entryId)?.path;
      return [
        `Runs: ${command}`,
        ...freesLine(items, path ? `(${shortenHome(path)})` : ''),
        'Packages download again the next time they are needed',
        'An install running right now may fail and need a retry',
      ].map((line) => line.trimEnd());
    },
    recheckTarget(item): Effect.Effect<ResourceActionRecheck> {
      return Effect.sync(() => {
        const entry = findEntry(item.targetId);
        if (!entry) return 'gone';
        const refusal = cacheRefusal(spec, entry);
        return refusal === null ? 'ok' : { refusal };
      });
    },
    execute(item): Effect.Effect<ResourceActionExecuteOutcome> {
      return Effect.promise(async (): Promise<ResourceActionExecuteOutcome> => {
        try {
          await deps.execFile(spec.tool, spec.args, { timeout: CACHE_CLEAN_TIMEOUT_MS });
        } catch (error) {
          return { outcome: 'failed', error: commandError(error) };
        }
        deps.resample([item.targetId]);
        return { outcome: 'done' };
      });
    },
  };
}

// ─── Volumes that outlived their workspace (PAN-7308) ────────────────────────

const volumeOf = (entryId: string): string => entryId.slice(KEPT_VOLUME_ID.length);

function keptVolumeRefusal(entry: DiskBreakdownEntry): string | null {
  return entry.actionId === 'remove-kept-volume' ? null : 'Refused: Docker cannot be read now, so nothing is removed';
}

const keptVolumeHandler: ResourceActionHandler = {
  resolve(request: ResourceActionRequestItem) {
    const target = request.target ?? '';
    const entry = findEntry(target) ?? findEntry(`${KEPT_VOLUME_ID}${target}`);
    if (!entry?.id.startsWith(KEPT_VOLUME_ID)) throw notShown(target);
    return [nonPaneItem('remove-kept-volume', entry, entry.issueId ? `${entry.issueId}: ${entry.label}` : entry.label, keptVolumeRefusal(entry))];
  },
  title: () => 'Remove a kept volume',
  confirmLabel: () => 'Remove now',
  whatHappens: (items) => [
    ...items.filter((item) => item.refusal === null).map((item) => `Runs: docker volume rm ${volumeOf(item.targetId)}`),
    ...freesLine(items, `on ${mountName()}`),
    'The data in it is gone for good',
  ],
  recheckTarget(item): Effect.Effect<ResourceActionRecheck> {
    return Effect.promise(async (): Promise<ResourceActionRecheck> => {
      const entry = findEntry(item.targetId);
      if (!entry) return 'gone';
      const refusal = keptVolumeRefusal(entry);
      if (refusal) return { refusal };
      try {
        const use = await readVolumeUse(async (args) => (await deps.execFile('docker', args, { timeout: 30_000 })).stdout);
        if (!use.volumes.some((volume) => volume.name === volumeOf(item.targetId))) return 'gone';
        const why = volumeInUse(volumeOf(item.targetId), use);
        return why ? { refusal: `Refused: ${why}` } : 'ok';
      } catch {
        return { refusal: 'Refused: Docker cannot be read now, so nothing is removed' };
      }
    });
  },
  execute(item): Effect.Effect<ResourceActionExecuteOutcome> {
    return Effect.promise(async (): Promise<ResourceActionExecuteOutcome> => {
      const volume = volumeOf(item.targetId);
      try {
        await deps.execFile('docker', ['volume', 'rm', volume], { timeout: 30_000 });
      } catch (error) {
        return { outcome: 'failed', error: commandError(error) };
      }
      await deps.keptVolumeRemoved(volume, 'somebody chose "Remove now"').catch(() => undefined); // The hourly look drops the date of a volume that is gone.
      deps.resample([item.targetId]);
      return { outcome: 'done' };
    });
  },
};

export const DISK_ACTION_HANDLERS: ResourceActionHandlers = {
  'reclaim-cache-npm': cacheClean({
    action: 'reclaim-cache-npm', entryId: 'cache:npm', tool: 'npm', args: ['cache', 'clean', '--force'],
    title: 'Clean the npm cache', confirmLabel: 'Clean npm cache',
  }),
  'reclaim-cache-bun': cacheClean({
    action: 'reclaim-cache-bun', entryId: 'cache:bun', tool: 'bun', args: ['pm', 'cache', 'rm'],
    title: 'Clean the bun cache', confirmLabel: 'Clean bun cache',
  }),
  'reclaim-cache-uv': cacheClean({
    action: 'reclaim-cache-uv', entryId: 'cache:uv', tool: 'uv', args: ['cache', 'clean'],
    title: 'Clean the uv cache', confirmLabel: 'Clean uv cache',
  }),
  'reclaim-venv': venvHandler,
  'remove-kept-volume': keptVolumeHandler,
  'reclaim-docker-volumes': dockerPrune({
    action: 'reclaim-docker-volumes',
    entryId: 'docker:volumes-anonymous',
    args: ['volume', 'prune', '-f'],
    noun: 'volumes',
    title: 'Prune anonymous Docker volumes',
    confirmLabel: 'Prune anonymous volumes',
    keeps: 'Volumes attached to a container are kept',
  }),
  'reclaim-docker-images': dockerPrune({
    action: 'reclaim-docker-images',
    entryId: 'docker:images-unused',
    args: ['image', 'prune', '-a', '-f'],
    noun: 'images',
    title: 'Prune unused Docker images',
    confirmLabel: 'Prune unused images',
    keeps: 'Images a container uses are kept',
  }),
  'reclaim-docker-build-cache': dockerPrune({
    action: 'reclaim-docker-build-cache',
    entryId: 'docker:build-cache',
    args: ['builder', 'prune', '-a', '-f'],
    noun: 'cache records',
    title: 'Prune Docker build cache',
    confirmLabel: 'Prune build cache',
    keeps: 'The next image build is slower',
  }),
};
