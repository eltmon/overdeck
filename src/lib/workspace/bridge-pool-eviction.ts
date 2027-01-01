/**
 * PAN-6752: free a Docker bridge network by bringing one stopped workspace
 * stack fully down.
 *
 * Every workspace stack owns a `<project>_devnet` bridge network. The idle
 * reaper and idle stop use `docker stop`, which keeps the network, and
 * `overdeck-traefik` stays attached to it, so stopped stacks hold the host's
 * bridge pool until Docker refuses new networks. Eviction is the one action
 * that gives a slot back: `docker compose -p <project> down --remove-orphans`
 * (never `-v`, so named volumes and their data are kept), then the shared
 * network removal, which disconnects traefik (`stack-network-release.ts`). The
 * evicted stack's next user gets it back.
 *
 * - D1: on demand, one stack per call, after a pool refusal; never proactive
 *   (D3). Only `rebuildWorkspaceStack` calls it (D2).
 * - FR-3 victim gate: a stopped (no running, restarting or paused container)
 *   workspace stack of another issue, owned by its registered workspace, not
 *   pinned, not merging, on a network from Docker's address pool that no other
 *   stack uses, and with every live agent pane idle or done (PAN-8174). Any
 *   unreadable fact means no eviction at all.
 * - D5: the longest idle stack goes first: the oldest newest
 *   `State.FinishedAt`, ties by project name.
 * - D6: any project's `<prefix>-feature-<issue>` stack qualifies (the pool is
 *   host-wide); swarm slot stacks (`-slot-<n>`) and UAT stacks never do.
 * - FR-4: the eviction runs inside the victim's stack lock and re-checks the
 *   container states and live panes there. Once `down` has run for any
 *   candidate, no other candidate is tried.
 * - FR-12: `OVERDECK_DISABLE_STACK_EVICTION=1` turns it off host-wide.
 * - FR-7: `composeUpRecoveringBridgePool` wraps the rebuild's `up`: on a pool
 *   refusal it records the refusal, evicts one stack and retries `up` once.
 *
 * Never throws (NFR-2): every failure is a result value.
 */
import { existsSync } from 'node:fs';

import { Data, Effect } from 'effect';

import { emitActivityEntry } from '../activity-logger.js';
import {
  appendPipelineEntry,
  type PipelineJournalEntry,
  tryReadPipelineJournal,
} from '../cloister/pipeline-journal.js';
import {
  EVICTION_SPENT_PHRASE,
  isBridgePoolExhaustedError,
  recordBridgePoolRefusal,
} from '../docker-bridge-pool.js';
import { listLiveAgentPanes, type LiveAgentPane } from '../terminal-backends/inventory.js';
import { invalidateLiveAgentInventoryCache } from '../terminal-backends/inventory-cache.js';
import { type DockerNetworkRow, listDockerNetworkRows } from './orphan-networks.js';
import { hasIssueToken, tryComposeProjectNameForWorkspace } from './stack-health.js';
import { isStackPinned, workspacePathForIssue } from './stack-idle-config.js';
import { issueMerging, readMergeSlotHolders } from './stack-merge-run.js';
import {
  ACTIVE_CONTAINER_STATES,
  releaseStackNetworks,
  type StackNetworkRelease,
  usedByAnotherStack,
} from './stack-network-release.js';
import {
  type ComposeContainer,
  listComposeContainers,
  readContainersFinishedAt,
} from './stack-reclaim-docker.js';
import { stackLockPath, withStackLock } from './stack-restore.js';
import { RALLY_ID_LOWER } from '../issue-id-pattern.js';

export const STACK_EVICTION_DISABLE_ENV = 'OVERDECK_DISABLE_STACK_EVICTION';
const EVICTION_LOCK_TIMEOUT_MS = 5_000;
const MAX_CANDIDATES_TRIED = 3;
/** `overdeck-feature-pan-6733`, `myn-feature-min-1209`; never `-slot-<n>`. */
const EVICTABLE_PROJECT_RE = new RegExp(`^(?:[a-z0-9][a-z0-9_-]*-)?feature-(${RALLY_ID_LOWER}|[a-z]+-\\d+)$`);

export interface EvictionCandidate {
  composeProject: string;
  /** Upper case, e.g. `MIN-1209`. */
  issueId: string;
  workspacePath: string;
  containers: ComposeContainer[];
  networks: string[];
  /** Newest FinishedAt among its containers, epoch ms (D5). */
  idleSinceMs: number;
}

export type EvictionNoneReason = 'disabled' | 'no-candidates' | 'unreadable' | 'all-skipped' | 'down-failed';

export type EvictionResult =
  | { kind: 'evicted'; victim: EvictionCandidate; networks: string[]; networksRemaining: string[]; networksFreed: boolean }
  | { kind: 'none'; reason: EvictionNoneReason; detail?: string };

/** What the victim gate reads of a live agent pane. */
export type EvictionPane = Pick<LiveAgentPane, 'agentId' | 'state'>;

export interface EvictionDeps {
  listContainers: () => Promise<ComposeContainer[] | null>;
  /** Throws when docker cannot be read. */
  listNetworkRows: () => Promise<DockerNetworkRow[]>;
  readFinishedAt: (ids: readonly string[]) => Promise<Map<string, number> | null>;
  /** `fresh` reads the backend, not the 2.5 s cache: an agent can start to work in between. */
  listLiveAgentPanes: (options?: { fresh?: boolean }) => Promise<readonly EvictionPane[] | null>;
  readMergeSlotHolders: () => ReadonlySet<string> | null;
  /** null when the journal exists but cannot be read. */
  readJournal: (workspacePath: string) => PipelineJournalEntry[] | null;
  workspacePathForIssue: (issueId: string) => string | null;
  composeProjectFor: (workspacePath: string, issueId: string) => string | null;
  pathExists: (path: string) => boolean;
  isPinned: (workspacePath: string) => boolean;
  withLock: <T>(lockPath: string, fn: () => Promise<T>) => Promise<T>;
  releaseNetworks: (project: string, networks: readonly string[]) => Promise<StackNetworkRelease>;
  appendEntry: typeof appendPipelineEntry;
  emitActivity: typeof emitActivityEntry;
  env: NodeJS.ProcessEnv;
  now: () => number;
}

function defaultDeps(): EvictionDeps {
  return {
    listContainers: () => listComposeContainers({ all: true }),
    listNetworkRows: listDockerNetworkRows,
    readFinishedAt: readContainersFinishedAt,
    listLiveAgentPanes: (options) => {
      if (options?.fresh) invalidateLiveAgentInventoryCache();
      return listLiveAgentPanes();
    },
    readMergeSlotHolders,
    readJournal: (workspacePath) => tryReadPipelineJournal(workspacePath),
    workspacePathForIssue,
    composeProjectFor: tryComposeProjectNameForWorkspace,
    pathExists: existsSync,
    isPinned: isStackPinned,
    withLock: (lockPath, fn) => withStackLock(lockPath, fn, EVICTION_LOCK_TIMEOUT_MS),
    releaseNetworks: (project, networks) => releaseStackNetworks(project, networks),
    appendEntry: appendPipelineEntry,
    emitActivity: emitActivityEntry,
    env: process.env,
    now: Date.now,
  };
}

/** The issue of an evictable project (upper case), or null when the project is not one (D6). */
function evictableIssue(project: string): string | null {
  const match = EVICTABLE_PROJECT_RE.exec(project);
  return match ? match[1].toUpperCase() : null;
}

/**
 * PAN-8174: an agent that waits for its next message (`idle`) or has finished
 * (`done`) does not use its stack; every other state, also `unknown`, keeps it.
 */
function paneKeepsStack(pane: EvictionPane): boolean {
  return pane.state !== 'idle' && pane.state !== 'done';
}

function agentKeepsStack(panes: readonly EvictionPane[], issueId: string): boolean {
  return panes.some((pane) => hasIssueToken(pane.agentId, issueId) && paneKeepsStack(pane));
}

/** FR-3 items 1–3: evictable, not the requester's, owns a network from Docker's pool, stopped. */
function stoppedForeignProjects(input: {
  requesterIssueId: string;
  requesterProject: string | null;
  containers: readonly ComposeContainer[];
  networkRows: readonly DockerNetworkRow[];
}): Map<string, { issueId: string; containers: ComposeContainer[]; networks: string[] }> {
  const requesterIssue = input.requesterIssueId.toUpperCase();
  const byProject = new Map<string, ComposeContainer[]>();
  for (const container of input.containers) {
    const list = byProject.get(container.composeProject) ?? [];
    list.push(container);
    byProject.set(container.composeProject, list);
  }
  const projects = new Map<string, { issueId: string; containers: ComposeContainer[]; networks: string[] }>();
  for (const [project, containers] of byProject) {
    const issueId = evictableIssue(project);
    if (issueId === null) continue;
    if (project === input.requesterProject || issueId === requesterIssue) continue;
    const networks = input.networkRows.filter((row) => row.inPool && row.composeProject === project).map((row) => row.name);
    if (networks.length === 0) continue;
    if (containers.some((container) => ACTIVE_CONTAINER_STATES.has(container.state))) continue;
    // Checked before the `down`: afterwards the containers would be gone and the network would stay.
    if (usedByAnotherStack(project, input.networkRows)) continue;
    projects.set(project, { issueId, containers, networks });
  }
  return projects;
}

/** Pure: FR-3 items 1–6 plus D5 ordering (most idle first). */
export function selectEvictionCandidates(input: {
  requesterIssueId: string;
  requesterProject: string | null;
  containers: readonly ComposeContainer[];
  networkRows: readonly DockerNetworkRow[];
  finishedAt: ReadonlyMap<string, number>;
  liveAgentPanes: readonly EvictionPane[];
  slotHolders: ReadonlySet<string>;
  nowMs: number;
  workspacePathForIssue: (issueId: string) => string | null;
  composeProjectFor: (workspacePath: string, issueId: string) => string | null;
  pathExists: (path: string) => boolean;
  isPinned: (workspacePath: string) => boolean;
  readJournal: (workspacePath: string) => PipelineJournalEntry[] | null;
}): EvictionCandidate[] {
  const candidates: EvictionCandidate[] = [];
  for (const [composeProject, project] of stoppedForeignProjects(input)) {
    const { issueId } = project;
    const workspacePath = input.workspacePathForIssue(issueId);
    if (!workspacePath || !input.pathExists(workspacePath)) continue;
    if (input.composeProjectFor(workspacePath, issueId) !== composeProject) continue;
    if (input.isPinned(workspacePath)) continue;
    if (agentKeepsStack(input.liveAgentPanes, issueId)) continue;
    const journal = input.readJournal(workspacePath);
    if (journal === null) continue;
    if (issueMerging({ issueId, slotHolders: input.slotHolders, journal, nowMs: input.nowMs })) continue;
    const idleSinceMs = Math.max(0, ...project.containers.map((container) => input.finishedAt.get(container.name) ?? 0));
    candidates.push({ composeProject, issueId, workspacePath, containers: project.containers, networks: project.networks, idleSinceMs });
  }
  return candidates.sort((a, b) =>
    a.idleSinceMs - b.idleSinceMs || a.composeProject.localeCompare(b.composeProject));
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type LockedOutcome = { kind: 'skip'; why: string } | EvictionResult;

/** FR-4 re-check inside the lock: the project is still stopped and no agent started to work. */
async function recheckVictim(candidate: EvictionCandidate, d: EvictionDeps): Promise<string | null> {
  const containers = await d.listContainers();
  if (containers === null) return 'containers unreadable';
  const own = containers.filter((container) => container.composeProject === candidate.composeProject);
  if (own.length === 0) return 'no containers left';
  if (own.some((container) => ACTIVE_CONTAINER_STATES.has(container.state))) return 'a container is running';
  const live = await d.listLiveAgentPanes({ fresh: true });
  if (live === null) return 'agent panes unreadable';
  if (agentKeepsStack(live, candidate.issueId)) return 'an agent is working';
  return null;
}

/** FR-6: journal the eviction on the victim and emit one warn activity entry. Never throws. */
function recordEviction(
  candidate: EvictionCandidate,
  requesterIssueId: string,
  removal: { removed: string[]; remaining: string[] },
  d: EvictionDeps,
): void {
  const idleSince = candidate.idleSinceMs > 0 ? new Date(candidate.idleSinceMs).toISOString() : null;
  try {
    d.appendEntry(candidate.workspacePath, {
      type: 'stack.evicted',
      issueId: candidate.issueId,
      source: 'bridge-pool-eviction',
      data: {
        reason: 'bridge-pool-exhausted',
        composeProject: candidate.composeProject,
        containers: candidate.containers.map((container) => container.name),
        networks: removal.removed,
        networksRemaining: removal.remaining,
        forIssue: requesterIssueId,
        idleSince,
      },
    });
  } catch {
    // The stack is already down; a failed journal write does not undo that.
  }
  const remaining = removal.remaining.length > 0 ? ` Network ${removal.remaining.join(', ')} remains.` : '';
  try {
    d.emitActivity({
      source: 'cloister',
      level: 'warn',
      audience: 'timeline',
      issueId: candidate.issueId,
      message: `stack-evicted: ${candidate.issueId}`,
      details: `Docker's bridge network pool was full, so ${candidate.composeProject} was brought down to free a network for ${requesterIssueId}. Its volumes were kept.${remaining} It starts again when somebody needs it.`,
    });
  } catch {
    // Activity is a notification only.
  }
  console.warn(
    `[bridge-pool-eviction] brought down ${candidate.composeProject} (${candidate.issueId}) for ${requesterIssueId}; `
    + `networks removed: ${removal.removed.join(', ') || 'none'}; remaining: ${removal.remaining.join(', ') || 'none'}`,
  );
}

/** Brings the victim down and removes its networks; runs inside the victim's stack lock. */
async function evictLocked(
  candidate: EvictionCandidate,
  requesterIssueId: string,
  d: EvictionDeps,
  markDownRan: () => void,
): Promise<LockedOutcome> {
  const skip = await recheckVictim(candidate, d);
  if (skip !== null) return { kind: 'skip', why: skip };

  markDownRan();
  const release = await d.releaseNetworks(candidate.composeProject, candidate.networks);
  if (release.kind === 'kept') {
    return { kind: 'none', reason: 'down-failed', detail: `${candidate.composeProject}: ${release.error}` };
  }
  recordEviction(candidate, requesterIssueId, release, d);
  return {
    kind: 'evicted',
    victim: candidate,
    networks: release.removed,
    networksRemaining: release.remaining,
    networksFreed: release.kind === 'released',
  };
}

/** Reads every fact the victim gate needs; a string is the unreadable detail. */
async function readCandidates(
  input: { requesterIssueId: string; requesterProject: string | null },
  d: EvictionDeps,
): Promise<EvictionCandidate[] | string> {
  const [containers, networkRows, liveAgentPanes] = await Promise.all([
    d.listContainers(),
    d.listNetworkRows(),
    d.listLiveAgentPanes(),
  ]);
  const slotHolders = d.readMergeSlotHolders();
  if (containers === null) return 'container listing failed';
  if (liveAgentPanes === null) return 'agent pane inventory unavailable';
  if (slotHolders === null) return 'merge slot holders unreadable';

  const stopped = stoppedForeignProjects({ ...input, containers, networkRows });
  if (stopped.size === 0) return [];
  const ids = [...stopped.values()].flatMap((project) => project.containers.map((container) => container.id));
  const finishedAt = await d.readFinishedAt(ids);
  if (finishedAt === null) return 'container FinishedAt unreadable';

  return selectEvictionCandidates({
    ...input,
    containers,
    networkRows,
    finishedAt,
    liveAgentPanes,
    slotHolders,
    nowMs: d.now(),
    workspacePathForIssue: d.workspacePathForIssue,
    composeProjectFor: d.composeProjectFor,
    pathExists: d.pathExists,
    isPinned: d.isPinned,
    readJournal: d.readJournal,
  });
}

/** Never throws (NFR-2). */
export async function evictIdleStackForBridgeNetwork(
  input: { requesterIssueId: string; requesterProject: string | null },
  deps: Partial<EvictionDeps> = {},
): Promise<EvictionResult> {
  const d: EvictionDeps = { ...defaultDeps(), ...deps };
  if (d.env[STACK_EVICTION_DISABLE_ENV] === '1') return { kind: 'none', reason: 'disabled' };

  let candidates: EvictionCandidate[];
  try {
    const read = await readCandidates(input, d);
    if (typeof read === 'string') return { kind: 'none', reason: 'unreadable', detail: read };
    candidates = read;
  } catch (error) {
    return { kind: 'none', reason: 'unreadable', detail: errorText(error) };
  }
  if (candidates.length === 0) return { kind: 'none', reason: 'no-candidates' };

  const skipped: string[] = [];
  for (const candidate of candidates.slice(0, MAX_CANDIDATES_TRIED)) {
    let downRan = false;
    let outcome: LockedOutcome | null = null;
    try {
      outcome = await d.withLock(stackLockPath(candidate.workspacePath), async () => {
        const result = await evictLocked(candidate, input.requesterIssueId, d, () => { downRan = true; });
        outcome = result;
        return result;
      });
    } catch (error) {
      // A result already reached inside the lock stands even when the release fails.
      if (outcome === null && downRan) {
        return { kind: 'none', reason: 'down-failed', detail: `${candidate.composeProject}: ${errorText(error)}` };
      }
      if (outcome === null) {
        skipped.push(`${candidate.composeProject}: ${errorText(error)}`);
        continue;
      }
    }
    if (outcome === null) continue;
    if (outcome.kind === 'skip') {
      skipped.push(`${candidate.composeProject}: ${outcome.why}`);
      continue;
    }
    return outcome;
  }
  return { kind: 'none', reason: 'all-skipped', detail: skipped.join('; ') };
}

/**
 * PAN-6752 FR-7: run `up`; on a pool refusal record it, evict one stopped
 * stack and run `up` once more. Other failures pass through unchanged. A
 * failure after a stack was brought down carries `EVICTION_SPENT_PHRASE`, so
 * the spawn gate counts it as a spent attempt.
 */
/** FR-7: a rebuild's `up` still failed after the pool refusal was handled; `message` keeps the compose error first. */
export class BridgePoolRecoveryError extends Data.TaggedError('BridgePoolRecoveryError')<{
  readonly message: string;
}> {}

export const composeUpRecoveringBridgePool = (
  input: {
    up: Effect.Effect<void, Error>;
    issueId: string;
    composeProject: string;
    onProgress: (message: string) => void;
  },
  deps: { record?: () => Promise<unknown>; evict?: typeof evictIdleStackForBridgeNetwork } = {},
): Effect.Effect<void, Error> =>
  input.up.pipe(Effect.catch((error: Error) => {
    if (!isBridgePoolExhaustedError(error.message)) return Effect.fail(error);
    return Effect.gen(function* () {
      const record = deps.record ?? recordBridgePoolRefusal;
      const evict = deps.evict ?? evictIdleStackForBridgeNetwork;
      yield* Effect.promise(() => record().catch(() => null));
      input.onProgress("Docker's bridge network pool is full; looking for a stopped workspace stack to bring down...");
      const evicted = yield* Effect.promise(() => evict({
        requesterIssueId: input.issueId.toUpperCase(),
        requesterProject: input.composeProject,
      }));
      if (evicted.kind !== 'evicted') {
        const why = `${evicted.reason}${evicted.detail ? `: ${evicted.detail}` : ''}`;
        return yield* Effect.fail(new BridgePoolRecoveryError({
          message: `${error.message}\nNo stopped workspace stack could be brought down to free a network (${why}).`,
        }));
      }
      if (!evicted.networksFreed) {
        const remaining = evicted.networksRemaining.join(', ') || 'unknown';
        return yield* Effect.fail(new BridgePoolRecoveryError({
          message: `${error.message}\n${EVICTION_SPENT_PHRASE} ${evicted.victim.issueId}, but its network ${remaining} remains.`,
        }));
      }
      input.onProgress(`Brought down the stopped stack of ${evicted.victim.issueId} (volumes kept) to free a network; starting again...`);
      return yield* input.up.pipe(Effect.mapError((retryError: Error) => new BridgePoolRecoveryError({
        message: `${retryError.message}\n${EVICTION_SPENT_PHRASE} ${evicted.victim.issueId}, but Docker still refused the network.`,
      })));
    });
  }));
