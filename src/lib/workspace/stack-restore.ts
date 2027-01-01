/**
 * PAN-5623: the restore door for a workspace stack a memory reclaim stopped.
 *
 * A reclaim (`stack-reclaim-service.ts`) journals `stack.reclaimed` with the
 * exact container names before it stops them. When the issue next needs its
 * stack (its agent starts a turn, an agent is spawned for it, or its
 * verification starts) this door starts exactly those containers again and
 * journals `stack.restored`.
 *
 * Every step after a cheap unlocked journal read runs inside the per-workspace
 * stack lock, so a restore never interleaves with a stop sequence (D5). A
 * journaled name is started only when its listed container still carries the
 * issue's compose project label and a restorable service (reclaimable, or the
 * service its reclaim entry recorded, PAN-5250 FR-9); anything else is
 * refused (D9). The door never throws: a failure returns `{ kind: 'failed' }`
 * and the caller continues on its existing path (NFR-3). It is plain
 * `src/lib` code because the spawn gate runs in CLI processes and
 * verification runs in a detached worker process.
 *
 * PAN-5250 adds the wake door (`wakeWorkspaceStack`, D11) behind
 * `pan workspace up`: the restore, then every other exited container of the
 * compose project whose service is wakeable.
 *
 * PAN-8174: an idle stop, a memory reclaim or an eviction can also remove the
 * containers, to give the stack's Docker network back. When the project has no
 * container left, or one that was only created (PAN-8269), the restore creates
 * the stack again instead.
 *
 * PAN-6449 adds the create-if-missing step (`ensureUiContainersRunning`): it
 * starts exited ui-profile containers (frontend/server) and, when a ui
 * service has no container at all, creates the whole ui profile. It is the
 * only code that runs `--profile ui up`. `wakeWorkspaceStack`'s `ui` option
 * calls it after its own locked section returns, never from inside it (the
 * stack lock is not re-entrant).
 */
import { existsSync } from 'node:fs';
import { mkdir, utimes } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { emitActivityEntry } from '../activity-logger.js';
import {
  appendPipelineEntry,
  isHousekeepingEntry,
  openStackReclaim,
  readPipelineJournal,
  type OpenStackReclaim,
  type PipelineJournalEntry,
} from '../cloister/pipeline-journal.js';
import { getProjectSync, resolveProjectFromIssueSync } from '../projects.js';
import { withFileLock } from '../vault/file-lock.js';
import {
  CONTAINER_NAME_RE,
  RECLAIMABLE_STACK_SERVICES,
  listComposeContainers,
  startContainer,
  type ComposeContainer,
} from './stack-reclaim-docker.js';
import {
  defaultWorkspacePath,
  listDockerContainersSince,
  tryComposeProjectNameForWorkspace,
  type DockerContainerLifecycle,
} from './stack-health.js';
import { wakeableServicesForIssue } from './stack-idle-config.js';
import { reconcileTraefikNetworks } from './traefik-connect.js';
import {
  findWorkspaceComposeFile,
  readWorkspaceUiServices,
  startWorkspaceStack,
  startWorkspaceUiProfile,
} from '../workspace-manager/docker.js';

export type StackRestoreTrigger = 'turn' | 'spawn' | 'verification' | 'operator' | 'browser' | 'dashboard';

export type StackRestoreResult =
  | { kind: 'none' }
  | { kind: 'restored'; started: string[]; alreadyRunning: string[]; missing: string[]; refused: string[]; snapshot?: DockerContainerLifecycle[] }
  | { kind: 'failed'; failed: string[]; error: string; started?: string[]; snapshot?: DockerContainerLifecycle[] };

/** The stack lock file, under `<workspace>/.overdeck/`. */
export const STACK_LOCK_FILE = 'stack-reclaim.lock';
/** A lock older than this is a crashed holder; it exceeds four 60 s stops. */
export const STACK_LOCK_STALE_MS = 300_000;
/** PAN-5648 (r4672667704 part a): how often a long-running holder re-touches its lock so it is never mistaken for abandoned. */
export const STACK_LOCK_RENEW_MS = 60_000;
const STACK_LOCK_RETRY_MS = 250;
const RESTORE_LOCK_TIMEOUT_MS = 300_000;

export function stackLockPath(workspacePath: string): string {
  return join(workspacePath, '.overdeck', STACK_LOCK_FILE);
}

/** Sets the lock file's mtime to now, so `STACK_LOCK_STALE_MS` is measured from the holder's last renewal. */
async function defaultTouchLock(lockPath: string): Promise<void> {
  const now = new Date();
  await utimes(lockPath, now, now);
}

/**
 * Touches `lockPath` on an unref'd interval until `stop()` is called. A
 * rejected touch (e.g. the lock was already removed) is swallowed — a missed
 * renewal is not a reason to crash the holder.
 */
function startLockRenewal(lockPath: string, intervalMs: number, touch: (path: string) => Promise<void>): { stop: () => void } {
  const timer = setInterval(() => {
    void touch(lockPath).catch(() => {});
  }, intervalMs);
  timer.unref?.();
  return { stop: () => clearInterval(timer) };
}

export interface WithStackLockOptions {
  /** Defaults to touching the lock file's mtime; tests inject a mock. */
  touch?: (lockPath: string) => Promise<void>;
}

/**
 * Runs `fn` holding the stack lock at `lockPath`, waiting at most `timeoutMs`.
 * Creates the lock's `.overdeck/` directory first, because it need not exist
 * yet, but never the workspace itself: a workspace the reaper removed makes
 * this reject (ENOENT) instead of coming back as an empty directory.
 *
 * While `fn` runs, the lock is renewed every `STACK_LOCK_RENEW_MS` so a
 * holder running close to `STACK_LOCK_STALE_MS` is never treated as crashed
 * and reclaimed out from under it (FR-6).
 */
export async function withStackLock<T>(
  lockPath: string,
  fn: () => Promise<T>,
  timeoutMs: number,
  options: WithStackLockOptions = {},
): Promise<T> {
  await mkdir(dirname(lockPath)).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') throw error;
  });
  const touch = options.touch ?? defaultTouchLock;
  return withFileLock(lockPath, async () => {
    const renewal = startLockRenewal(lockPath, STACK_LOCK_RENEW_MS, touch);
    try {
      return await fn();
    } finally {
      renewal.stop();
    }
  }, {
    staleMs: STACK_LOCK_STALE_MS,
    retryMs: STACK_LOCK_RETRY_MS,
    maxAttempts: Number.POSITIVE_INFINITY,
    timeoutMs,
    label: 'stack reclaim',
  });
}

export interface StackRestoreDeps {
  pathExists: (path: string) => boolean;
  readJournal: (workspacePath: string) => PipelineJournalEntry[];
  composeProjectFor: (workspacePath: string, issueId: string) => string | null;
  listContainers: () => Promise<ComposeContainer[] | null>;
  startContainer: (name: string) => Promise<{ ok: true } | { ok: false; error: string }>;
  appendEntry: typeof appendPipelineEntry;
  emitActivity: typeof emitActivityEntry;
  withLock: <T>(lockPath: string, fn: () => Promise<T>) => Promise<T>;
  /** PAN-5648 (r4672667736/787): lists the containers after a start and refreshes the shared snapshot. */
  collect: () => Promise<DockerContainerLifecycle[]>;
  /** PAN-5250 D11: services the wake door may start; never read by the restore door. */
  wakeableServices: (issueId: string) => ReadonlySet<string>;
  /** PAN-6449: the workspace's compose file, for the ui-profile create-if-missing step. */
  findComposeFile: (workspacePath: string) => string | null;
  /** PAN-6449: the services a compose file declares only under the `ui` profile. */
  readUiServices: (composeFile: string, projectName: string | null) => Promise<string[] | null>;
  /** PAN-6449: `docker compose --profile ui up -d --build`. */
  startUiProfile: (composeFile: string, projectName: string) => Promise<{ ok: true } | { ok: false; error: string }>;
  /** PAN-8174: `docker compose up -d` for a stack that has no containers left. */
  recreateStack: (composeFile: string, projectName: string) => Promise<{ ok: true } | { ok: false; error: string }>;
  /** PAN-8174: attaches the shared proxy to the networks of a stack that was created again. */
  connectProxy: () => Promise<unknown>;
}

function resolveDeps(deps: Partial<StackRestoreDeps> = {}): StackRestoreDeps {
  return {
    pathExists: deps.pathExists ?? existsSync,
    readJournal: deps.readJournal ?? ((workspacePath) => readPipelineJournal(workspacePath)),
    composeProjectFor: deps.composeProjectFor ?? tryComposeProjectNameForWorkspace,
    listContainers: deps.listContainers ?? (() => listComposeContainers({ all: true })),
    startContainer: deps.startContainer ?? startContainer,
    appendEntry: deps.appendEntry ?? appendPipelineEntry,
    emitActivity: deps.emitActivity ?? emitActivityEntry,
    withLock: deps.withLock ?? ((lockPath, fn) => withStackLock(lockPath, fn, RESTORE_LOCK_TIMEOUT_MS)),
    collect: deps.collect ?? (async () => (await listDockerContainersSince(Date.now())).containers),
    wakeableServices: deps.wakeableServices ?? wakeableServicesForIssue,
    findComposeFile: deps.findComposeFile ?? findWorkspaceComposeFile,
    readUiServices: deps.readUiServices ?? readWorkspaceUiServices,
    startUiProfile: deps.startUiProfile ?? startWorkspaceUiProfile,
    recreateStack: deps.recreateStack ?? startWorkspaceStack,
    connectProxy: deps.connectProxy ?? reconcileTraefikNetworks,
  };
}

function resolveWorkspacePath(issueId: string, workspacePath: string | null | undefined): string | null {
  if (workspacePath) return workspacePath;
  const projectKey = resolveProjectFromIssueSync(issueId)?.projectKey;
  return defaultWorkspacePath(issueId, projectKey ? getProjectSync(projectKey) : null);
}

/** Never returns an empty or failed listing (D7). */
async function refreshSnapshot(d: StackRestoreDeps): Promise<DockerContainerLifecycle[] | undefined> {
  try {
    const containers = await d.collect();
    return containers.length === 0 ? undefined : containers;
  } catch {
    return undefined;
  }
}

/** The newest `stack.*` entry's type, or null when the journal has none. */
function newestHousekeepingType(entries: readonly PipelineJournalEntry[]): PipelineJournalEntry['type'] | null {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    if (isHousekeepingEntry(entries[index])) return entries[index].type;
  }
  return null;
}

interface NamedStarts {
  started: string[];
  alreadyRunning: string[];
  missing: string[];
  refused: string[];
  failed: string[];
  errors: string[];
}

/** Starts the containers that the open reclaim names, where they still belong to the project. */
async function startNamedContainers(
  d: StackRestoreDeps,
  open: OpenStackReclaim,
  listed: readonly ComposeContainer[],
  composeProject: string | null,
): Promise<NamedStarts> {
  const byName = new Map(listed.map((container) => [container.name, container]));
  const result: NamedStarts = { started: [], alreadyRunning: [], missing: [], refused: [], failed: [], errors: [] };
  for (const name of open.containers) {
    if (!CONTAINER_NAME_RE.test(name) || composeProject === null) {
      result.refused.push(name);
      continue;
    }
    const container = byName.get(name);
    if (!container) {
      result.missing.push(name);
      continue;
    }
    const recorded = open.recordedServices[name];
    if (container.composeProject !== composeProject
      || !(RECLAIMABLE_STACK_SERVICES.has(container.composeService) || recorded === container.composeService)) {
      result.refused.push(name);
      continue;
    }
    if (container.state === 'running') {
      result.alreadyRunning.push(name);
      continue;
    }
    const start = await d.startContainer(name);
    if (start.ok) {
      result.started.push(name);
    } else {
      result.failed.push(name);
      result.errors.push(`${name}: ${start.error}`);
    }
  }
  return result;
}

/** PAN-8174: creates the stack again and journals the restore. A failure journals nothing, so the reclaim stays open. */
async function recreateReclaimedStack(
  d: StackRestoreDeps,
  input: { issueId: string; workspacePath: string; trigger: StackRestoreTrigger },
  open: OpenStackReclaim,
  composeFile: string,
  composeProject: string,
  ranBefore: ReadonlySet<string>,
): Promise<StackRestoreResult> {
  const { issueId, workspacePath, trigger } = input;
  const created = await d.recreateStack(composeFile, composeProject);
  if (!created.ok) return { kind: 'failed', failed: [], error: created.error };
  await d.connectProxy();
  const listed = await d.listContainers();
  if (listed === null) return { kind: 'failed', failed: [], error: 'docker listing unavailable' };
  // `up` starts the default services only; what is left of the others is started by name.
  const named = await startNamedContainers(d, open, listed, composeProject);
  if (named.failed.length > 0) return { kind: 'failed', failed: named.failed, error: named.errors.join('; '), started: named.started };
  const alreadyRunning = named.alreadyRunning.filter((name) => ranBefore.has(name));
  const started = [
    ...listed
      .filter((container) => container.composeProject === composeProject && container.state === 'running' && !ranBefore.has(container.name))
      .map((container) => container.name),
    ...named.started,
  ];
  const snapshot = await refreshSnapshot(d);
  d.appendEntry(workspacePath, {
    type: 'stack.restored',
    issueId,
    source: `stack-restore:${trigger}`,
    data: { containers: open.containers, started, alreadyRunning, missing: named.missing, refused: named.refused, trigger, reclaimedAt: open.at, recreated: true },
  });
  d.emitActivity({
    source: 'cloister',
    level: 'info',
    audience: 'timeline',
    issueId,
    message: `stack-restored: ${issueId}`,
    details: `Created the stack again (${trigger}). Running: ${started.join(', ') || 'none'}.`,
  });
  return { kind: 'restored', started, alreadyRunning, missing: named.missing, refused: named.refused, snapshot };
}

/**
 * Starts exactly the containers the open reclaim named, after it created the
 * stack again when one of them is gone (PAN-8174), then journals
 * `stack.restored`. Returns `none` when no reclaim is open; never throws.
 */
export async function restoreReclaimedStack(
  input: { issueId: string; workspacePath?: string | null; trigger: StackRestoreTrigger },
  deps?: Partial<StackRestoreDeps>,
): Promise<StackRestoreResult> {
  try {
    const d = resolveDeps(deps);
    const { issueId, trigger } = input;
    const workspacePath = resolveWorkspacePath(issueId, input.workspacePath);
    if (!workspacePath || !d.pathExists(workspacePath)) return { kind: 'none' };
    // The common case: no open reclaim, one file read, no lock.
    if (!openStackReclaim(d.readJournal(workspacePath))) return { kind: 'none' };

    return await d.withLock(stackLockPath(workspacePath), async (): Promise<StackRestoreResult> => {
      const open = openStackReclaim(d.readJournal(workspacePath));
      if (!open) return { kind: 'none' };

      const composeProject = d.composeProjectFor(workspacePath, issueId);
      const listed = await d.listContainers();
      if (listed === null) return { kind: 'failed', failed: [], error: 'docker listing unavailable' };
      const composeFile = d.findComposeFile(workspacePath);
      const own = listed.filter((container) => container.composeProject === composeProject);
      // PAN-8269: a container that was only created never started, the database among them.
      const incomplete = own.length === 0 || own.some((container) => container.state === 'created')
        || open.containers.some((name) => !listed.some((container) => container.name === name));
      if (composeProject !== null && composeFile !== null && incomplete) {
        const ranBefore = new Set(own.filter((container) => container.state === 'running').map((container) => container.name));
        return await recreateReclaimedStack(d, { issueId, workspacePath, trigger }, open, composeFile, composeProject, ranBefore);
      }
      const { started, alreadyRunning, missing, refused, failed, errors } = await startNamedContainers(d, open, listed, composeProject);

      // A failed start writes nothing: the reclaim stays open, so a later
      // attempt finds the containers that did start as already running.
      if (failed.length > 0) {
        const snapshot = started.length > 0 ? await refreshSnapshot(d) : undefined;
        return { kind: 'failed', failed, error: errors.join('; '), started, snapshot };
      }

      const snapshot = started.length > 0 ? await refreshSnapshot(d) : undefined;

      d.appendEntry(workspacePath, {
        type: 'stack.restored',
        issueId,
        source: `stack-restore:${trigger}`,
        data: { containers: open.containers, started, alreadyRunning, missing, refused, trigger, reclaimedAt: open.at },
      });
      if (started.length > 0) {
        d.emitActivity({
          source: 'cloister',
          level: 'info',
          audience: 'timeline',
          issueId,
          message: `stack-restored: ${issueId}`,
          details: `Started ${started.join(', ')} (${trigger}).`,
        });
      }
      if (refused.length > 0) {
        console.warn(`[stack-restore] ${issueId}: refused to start ${refused.join(', ')} (not in compose project ${composeProject ?? 'unknown'} or not a restorable service)`);
      }
      return { kind: 'restored', started, alreadyRunning, missing, refused, snapshot };
    });
  } catch (err) {
    return { kind: 'failed', failed: [], error: String(err) };
  }
}

export type UiStartResult =
  | { kind: 'none' }
  | { kind: 'running' }
  | { kind: 'started'; started: string[] }
  | { kind: 'failed'; error: string };

/** The names of this compose project's running containers whose service is a ui service. */
function runningUiContainerNames(
  containers: readonly ComposeContainer[],
  composeProject: string,
  uiServices: ReadonlySet<string>,
): string[] {
  return containers
    .filter((c) => c.composeProject === composeProject && uiServices.has(c.composeService) && c.state === 'running')
    .map((c) => c.name);
}

/**
 * PAN-6449: start exited ui-profile containers (frontend/server) and, when a
 * ui service has no container at all, create the whole ui profile via
 * `startUiProfile`. Runs inside the stack lock. The only code that runs
 * `--profile ui up`. Never throws.
 */
export async function ensureUiContainersRunning(
  input: { issueId: string; workspacePath?: string | null },
  deps?: Partial<StackRestoreDeps>,
): Promise<UiStartResult> {
  try {
    const d = resolveDeps(deps);
    const { issueId } = input;
    const workspacePath = resolveWorkspacePath(issueId, input.workspacePath);
    if (!workspacePath || !d.pathExists(workspacePath)) return { kind: 'none' };
    const composeProject = d.composeProjectFor(workspacePath, issueId);
    if (composeProject === null) return { kind: 'none' };

    const composeFile = d.findComposeFile(workspacePath);
    if (composeFile === null) return { kind: 'none' };

    const uiServicesList = await d.readUiServices(composeFile, composeProject);
    if (uiServicesList === null) {
      console.warn(`[stack-restore] ${issueId}: could not read ui-profile services for ${composeFile}; skipping ui start`);
      return { kind: 'none' };
    }
    if (uiServicesList.length === 0) return { kind: 'none' };
    const uiServices = new Set(uiServicesList);

    return await d.withLock(stackLockPath(workspacePath), async (): Promise<UiStartResult> => {
      const listed = await d.listContainers();
      if (listed === null) return { kind: 'failed', error: 'docker listing unavailable' };

      const wakeable = d.wakeableServices(issueId);
      const runningBefore = new Set(runningUiContainerNames(listed, composeProject, uiServices));

      const startedExited: string[] = [];
      const failed: string[] = [];
      const errors: string[] = [];
      for (const container of listed) {
        if (container.composeProject !== composeProject || !uiServices.has(container.composeService)) continue;
        if (!wakeable.has(container.composeService)) continue;
        if (container.state !== 'exited') continue;
        if (!CONTAINER_NAME_RE.test(container.name)) continue;
        const result = await d.startContainer(container.name);
        if (result.ok) {
          startedExited.push(container.name);
        } else {
          failed.push(container.name);
          errors.push(`${container.name}: ${result.error}`);
        }
      }
      if (failed.length > 0) return { kind: 'failed', error: errors.join('; ') };

      const hasRunningOrExited = (service: string) =>
        listed.some((c) => c.composeProject === composeProject && c.composeService === service
          && (c.state === 'running' || c.state === 'exited'));
      const needsCreate = [...uiServices].some((service) => !hasRunningOrExited(service));

      let started: string[] = startedExited;
      if (needsCreate) {
        const createResult = await d.startUiProfile(composeFile, composeProject);
        if (!createResult.ok) return { kind: 'failed', error: createResult.error };
        const relisted = await d.listContainers();
        if (relisted === null) return { kind: 'failed', error: 'docker listing unavailable' };
        started = runningUiContainerNames(relisted, composeProject, uiServices)
          .filter((name) => !runningBefore.has(name));
      }

      if (started.length === 0) return { kind: 'running' };
      await refreshSnapshot(d);
      return { kind: 'started', started };
    });
  } catch (err) {
    return { kind: 'failed', error: String(err) };
  }
}

export type StackWakeResult =
  | { kind: 'no-stack'; reason: 'no-workspace' | 'no-compose-project' }
  | { kind: 'woken'; restored: StackRestoreResult; started: string[]; alreadyRunning: string[] }
  | { kind: 'failed'; error: string; failed: string[] };

/**
 * PAN-5250 D11: restore the open reclaim, then start every exited container of the
 * workspace's compose project whose service is wakeable. Never throws.
 * PAN-6449: with `ui: true` (default `false`), also calls
 * `ensureUiContainersRunning` once this door's own locked section returns —
 * the stack lock is not re-entrant, so never from inside it.
 */
export async function wakeWorkspaceStack(
  input: { issueId: string; workspacePath?: string | null; trigger: StackRestoreTrigger; ui?: boolean },
  deps?: Partial<StackRestoreDeps>,
): Promise<StackWakeResult> {
  try {
    const d = resolveDeps(deps);
    const { issueId, trigger, ui = false } = input;
    const workspacePath = resolveWorkspacePath(issueId, input.workspacePath);
    if (!workspacePath || !d.pathExists(workspacePath)) return { kind: 'no-stack', reason: 'no-workspace' };
    const composeProject = d.composeProjectFor(workspacePath, issueId);
    if (composeProject === null) return { kind: 'no-stack', reason: 'no-compose-project' };

    const restored = await restoreReclaimedStack({ issueId, workspacePath, trigger }, deps);
    if (restored.kind === 'failed') return { kind: 'failed', error: restored.error, failed: restored.failed };

    const wakeable = d.wakeableServices(issueId);
    const wakeResult = await d.withLock(stackLockPath(workspacePath), async (): Promise<StackWakeResult> => {
      const listed = await d.listContainers();
      if (listed === null) return { kind: 'failed', error: 'docker listing unavailable', failed: [] };
      const started: string[] = [];
      const alreadyRunning: string[] = [];
      const failed: string[] = [];
      const errors: string[] = [];
      for (const container of listed) {
        if (container.composeProject !== composeProject || !wakeable.has(container.composeService)) continue;
        if (!CONTAINER_NAME_RE.test(container.name)) continue;
        if (container.state === 'running') {
          alreadyRunning.push(container.name);
          continue;
        }
        if (container.state !== 'exited') continue;
        const result = await d.startContainer(container.name);
        if (result.ok) {
          started.push(container.name);
        } else {
          failed.push(container.name);
          errors.push(`${container.name}: ${result.error}`);
        }
      }
      // PAN-5648: refresh the lifecycle snapshot so health reads see the started containers.
      if (started.length > 0) await refreshSnapshot(d);
      if (started.length > 0) {
        d.emitActivity({
          source: 'cloister',
          level: 'info',
          audience: 'timeline',
          issueId,
          message: `stack-woken: ${issueId}`,
          details: `Started ${started.join(', ')} (${trigger}).`,
        });
      }
      if (failed.length > 0) return { kind: 'failed', error: errors.join('; '), failed };
      return { kind: 'woken', restored, started, alreadyRunning };
    });

    if (wakeResult.kind === 'woken' && ui) {
      const uiResult = await ensureUiContainersRunning({ issueId, workspacePath }, deps);
      if (uiResult.kind === 'started') {
        return { ...wakeResult, started: [...wakeResult.started, ...uiResult.started] };
      }
      if (uiResult.kind === 'failed') {
        return { kind: 'failed', error: uiResult.error, failed: [] };
      }
    }
    return wakeResult;
  } catch (err) {
    return { kind: 'failed', error: String(err), failed: [] };
  }
}

/**
 * The spawn-path wrapper (D10): restores with trigger `spawn`, then returns a
 * fresh container listing for the caller's next health read —
 * `restored` and `failed` always try for one (reusing the door's own
 * refresh when it already has one, so `docker ps` runs at most once per
 * call); `none` refreshes only when the newest `stack.*` entry shows a
 * restore just happened, so an issue that was never reclaimed never pays for
 * a docker call on this hot spawn path. Returns `undefined` when there is
 * nothing fresh to report, including when the listing fails or is empty.
 * Never rejects.
 */
export async function restoreReclaimedStackForSpawn(
  issueId: string,
  workspacePath?: string | null,
  deps?: Partial<StackRestoreDeps>,
): Promise<DockerContainerLifecycle[] | undefined> {
  try {
    const d = resolveDeps(deps);
    const result = await restoreReclaimedStack({ issueId, workspacePath, trigger: 'spawn' }, d);
    if (result.kind === 'restored' || result.kind === 'failed') {
      return result.snapshot ?? await refreshSnapshot(d);
    }
    const resolvedPath = resolveWorkspacePath(issueId, workspacePath);
    if (!resolvedPath || newestHousekeepingType(d.readJournal(resolvedPath)) !== 'stack.restored') return undefined;
    return await refreshSnapshot(d);
  } catch {
    return undefined;
  }
}
