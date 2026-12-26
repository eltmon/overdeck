import { existsSync } from 'node:fs';
import { isNoResumeValueEnabled } from '../boot-no-resume.js';
import { isPeerDashboardProcess } from '../boot-gates.js';
import {
  getProjectSync,
  loadProjectsConfigSync,
  resolveProjectFromIssueSync,
  resolveProjectKeyForCwdAsync,
  resolveProjectPath,
} from '../projects.js';
import { isLowData } from '../network/data-mode.js';
import { isStartHeld } from '../network/start-hold.js';
import { isShutdownDrainingSync } from '../shutdown/drain-record.js';
import { sequenceMdPath } from './sequence-io.js';
import { EmptyBacklogError, spawnSequencerAgent } from './sequencer-agent.js';

/**
 * PAN-2396: --no-resume is the operator's full-quiescence escape hatch —
 * "human-driven only". When the boot carries OVERDECK_NO_RESUME, no
 * autonomous sequencer pass may spawn; only explicit operator actions
 * (the dashboard's start-sequencer button, `pan` commands) remain allowed.
 * Checked at FIRE time so an already-scheduled timer respects the gate too.
 */
function autonomousSpawnSuppressed(mode: 'incremental' | 'review'): boolean {
  // fix10: a peer dashboard is a read/UI peer, never an orchestrator. It ran
  // this trigger anyway and spawned a real Opus sequencer-runner into the live
  // Herdr session. Checked at FIRE time so a timer scheduled before the check
  // still respects it.
  if (isPeerDashboardProcess()) {
    console.warn(`[backlog-auto-trigger] suppressed ${mode} sequencer pass: peer dashboard spawns nothing`);
    return true;
  }
  if (isShutdownDrainingSync()) {
    console.warn(`[backlog-auto-trigger] suppressed ${mode} sequencer pass: shutdown in progress`);
    return true;
  }
  if (!isNoResumeValueEnabled(process.env.OVERDECK_NO_RESUME)) return false;
  console.warn(`[backlog-auto-trigger] suppressed ${mode} sequencer pass: boot is --no-resume (human-driven only)`);
  return true;
}

// PAN-1999 FR-11: one debounce timer and one 30-minute window per project key.
const _incrementalTimers = new Map<string, ReturnType<typeof setTimeout>>();
const _lastAutoPassAt = new Map<string, number>();
// D-5: one automatic spawn at a time across every project.
let _spawnInFlight = false;

const DEBOUNCE_MS = 30_000;
/** PAN-5357: at most one automatic pass per project per 30 minutes. Operator passes are immediate. */
export const MIN_AUTO_PASS_INTERVAL_MS = 30 * 60_000;

function windowEndMs(projectKey: string): number {
  const last = _lastAutoPassAt.get(projectKey);
  return last === undefined ? 0 : last + MIN_AUTO_PASS_INTERVAL_MS;
}

function schedule(projectKey: string, delayMs: number): void {
  const prior = _incrementalTimers.get(projectKey);
  if (prior !== undefined) clearTimeout(prior);
  _incrementalTimers.set(projectKey, setTimeout(() => fire(projectKey), delayMs));
}

/**
 * D-4: the dashboard project keeps today's automatic passes, including its
 * first (creation) pass. Any other project gets an automatic pass only once
 * its sequence.md exists, that is after an operator started its first pass.
 * Returns the project root to spawn for, or null when the project gets no
 * automatic pass.
 */
async function automaticPassRoot(projectKey: string): Promise<string | null> {
  const config = getProjectSync(projectKey);
  if (!config) return null;
  const projectRoot = resolveProjectPath(config);
  const dashboardKey = await resolveProjectKeyForCwdAsync(process.cwd());
  if (projectKey !== dashboardKey && !existsSync(sequenceMdPath(projectRoot))) return null;
  return projectRoot;
}

function fire(projectKey: string): void {
  _incrementalTimers.delete(projectKey);
  const wait = windowEndMs(projectKey) - Date.now();
  if (wait > 0) return schedule(projectKey, wait);
  if (_spawnInFlight) return schedule(projectKey, DEBOUNCE_MS);
  if (autonomousSpawnSuppressed('incremental')) return;
  // PAN-7396: a pass runs a model by itself, so it waits for a normal link.
  if (isLowData() || isStartHeld()) return schedule(projectKey, MIN_AUTO_PASS_INTERVAL_MS);
  // Decide eligibility before taking the in-flight slot, so a project that
  // gets no automatic pass never holds another project's pass back. The check
  // and the take below run with no await between them.
  void automaticPassRoot(projectKey)
    .catch(() => null)
    .then((projectRoot) => {
      if (projectRoot === null) return;
      if (_spawnInFlight) return schedule(projectKey, DEBOUNCE_MS);
      _spawnInFlight = true;
      spawnSequencerAgent('incremental', { projectKey, projectRoot, skipWhenUnchanged: true })
        .then((agent) => {
          // FR-8: only a pass that actually spawned starts the window.
          if (agent) _lastAutoPassAt.set(projectKey, Date.now());
        })
        .catch((err: unknown) => {
          // D-7: an empty project backlog is normal, not a fault.
          if (err instanceof EmptyBacklogError) console.log(`[backlog-auto-trigger] ${err.message}`);
          else console.warn(`[backlog-auto-trigger] incremental pass for ${projectKey} failed:`, err);
        })
        .finally(() => { _spawnInFlight = false; });
    });
}

/**
 * PAN-1866: call on every backlog delta; PAN-5357: deltas inside the
 * 30-minute window after a spawned automatic pass collapse into one pass at
 * the window's end. Outside the window, deltas within DEBOUNCE_MS collapse
 * into a single incremental sequencer pass as before. PAN-1999: per project.
 */
export function triggerDebouncedIncrementalPass(projectKey: string): void {
  schedule(projectKey, Math.max(DEBOUNCE_MS, windowEndMs(projectKey) - Date.now()));
}

/**
 * PAN-1999 FR-11: map a delta's changed and removed issue ids to their
 * projects and schedule one debounced pass per project. Ids with no
 * registered prefix schedule nothing.
 */
export function triggerIncrementalPassesForIssues(issueIds: readonly string[]): void {
  if (issueIds.length === 0) return;
  const config = loadProjectsConfigSync();
  const keys = new Set<string>();
  for (const id of issueIds) {
    const key = resolveProjectFromIssueSync(id, [], config)?.projectKey;
    if (key) keys.add(key);
  }
  for (const key of keys) triggerDebouncedIncrementalPass(key);
}

export function resetBacklogAutoTriggerForTests(): void {
  for (const timer of _incrementalTimers.values()) clearTimeout(timer);
  _incrementalTimers.clear();
  _lastAutoPassAt.clear();
  _spawnInFlight = false;
}
