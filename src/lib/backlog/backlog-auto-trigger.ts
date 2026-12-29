import { existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { sequencerAgentIdFor } from '@overdeck/contracts';
import { getAgentState } from '../agents/agent-state-read.js';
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
import { pathResponsibility } from '../projects/responsible.js';
import { isShutdownDrainingSync } from '../shutdown/drain-record.js';
import { earlyPassReason, noteAutomaticPassStarted } from './early-pass.js';
import { examinedManifestPathFor, sequenceMdPath } from './sequence-io.js';
import { EmptyBacklogError, getSequencerStartFailure, spawnSequencerAgent, TicketsNotReadError } from './sequencer-agent.js';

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

// PAN-1999 FR-11: one debounce timer per project key.
const _incrementalTimers = new Map<string, ReturnType<typeof setTimeout>>();
// D-5: one automatic spawn at a time across every project.
let _spawnInFlight = false;

const DEBOUNCE_MS = 30_000;
/**
 * PAN-5357, PAN-7460: at most one automatic pass per project per 4 hours,
 * unless `earlyPassReason` gives a reason. Operator passes are immediate.
 */
export const MIN_AUTO_PASS_INTERVAL_MS = 4 * 60 * 60_000;
/** PAN-7460 D-6: an early pass still keeps this far from the last one, so a pass that dies does not start again at every change. */
const EARLY_PASS_INTERVAL_MS = 30 * 60_000;
/** PAN-7396: how soon a pass that waits for a normal link looks again. */
const LINK_RETRY_MS = 30 * 60_000;
/** PAN-7682: how soon a pass that waits for the project's tickets looks again. */
const TICKETS_RETRY_MS = 5 * 60_000;

/**
 * PAN-7460: when this project's last pass ran, read from disk so a restart
 * keeps the pause. Every pass counts, a person's too: the later of the last
 * submitted ranking and the last start, unless that start failed.
 */
async function lastSequencerPassAt(projectKey: string, projectRoot: string): Promise<number | null> {
  const agentId = sequencerAgentIdFor(projectKey);
  const submittedAt = await stat(examinedManifestPathFor(projectRoot)).then((info) => info.mtimeMs, () => null);
  const failed = await getSequencerStartFailure(projectRoot, agentId);
  const startedAt = failed ? null : Date.parse(getAgentState(agentId)?.startedAt ?? '');
  const times = [submittedAt, startedAt].filter((at): at is number => at !== null && Number.isFinite(at));
  return times.length > 0 ? Math.max(...times) : null;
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
 * automatic pass, also because another dashboard is responsible for it (PAN-7850).
 */
async function automaticPassRoot(projectKey: string): Promise<string | null> {
  const config = getProjectSync(projectKey);
  if (!config) return null;
  const projectRoot = resolveProjectPath(config);
  if (!pathResponsibility(projectRoot).ours) return null;
  const dashboardKey = await resolveProjectKeyForCwdAsync(process.cwd());
  if (projectKey !== dashboardKey && !existsSync(sequenceMdPath(projectRoot))) return null;
  return projectRoot;
}

/** A change that arrived while `fire` awaited set a newer, earlier timer; a held pass never replaces it. */
function holdUnlessNewer(projectKey: string, delayMs: number): void {
  if (!_incrementalTimers.has(projectKey)) schedule(projectKey, delayMs);
}

function fire(projectKey: string): void {
  _incrementalTimers.delete(projectKey);
  if (_spawnInFlight) return schedule(projectKey, DEBOUNCE_MS);
  if (autonomousSpawnSuppressed('incremental')) return;
  // PAN-7396: a pass runs a model by itself, so it waits for a normal link.
  if (isLowData() || isStartHeld()) return schedule(projectKey, LINK_RETRY_MS);
  void startAutomaticPass(projectKey).catch((err: unknown) => {
    if (err instanceof TicketsNotReadError) {
      console.log(`[backlog-auto-trigger] ${err.message} The pass waits for them.`);
      return holdUnlessNewer(projectKey, TICKETS_RETRY_MS);
    }
    // D-7: an empty project backlog is normal, not a fault.
    if (err instanceof EmptyBacklogError) console.log(`[backlog-auto-trigger] ${err.message}`);
    else console.warn(`[backlog-auto-trigger] incremental pass for ${projectKey} failed:`, err);
  });
}

async function startAutomaticPass(projectKey: string): Promise<void> {
  // Decide eligibility before taking the in-flight slot, so a project that
  // gets no automatic pass never holds another project's pass back.
  const projectRoot = await automaticPassRoot(projectKey).catch(() => null);
  if (projectRoot === null) return;
  const lastPassAt = await lastSequencerPassAt(projectKey, projectRoot);
  let earlyReason: string | null = null;
  if (lastPassAt !== null) {
    const sinceLastPass = Date.now() - lastPassAt;
    if (sinceLastPass < EARLY_PASS_INTERVAL_MS) return holdUnlessNewer(projectKey, EARLY_PASS_INTERVAL_MS - sinceLastPass);
    if (sinceLastPass < MIN_AUTO_PASS_INTERVAL_MS) {
      earlyReason = await earlyPassReason(projectKey, projectRoot).catch((err: unknown) => {
        console.warn(`[backlog-auto-trigger] early-pass check for ${projectKey} failed:`, err);
        return null;
      });
      if (earlyReason === null) return holdUnlessNewer(projectKey, lastPassAt + MIN_AUTO_PASS_INTERVAL_MS - Date.now());
    }
  }
  // The check and the take of the slot run with no await between them.
  if (_spawnInFlight) return holdUnlessNewer(projectKey, DEBOUNCE_MS);
  _spawnInFlight = true;
  try {
    if (earlyReason !== null) console.log(`[backlog-auto-trigger] early pass for ${projectKey}: ${earlyReason}`);
    const agent = await spawnSequencerAgent('incremental', { projectKey, projectRoot, skipWhenUnchanged: true });
    // A spawn skipped as unchanged is no pass: the reason it ran for still stands.
    if (agent) noteAutomaticPassStarted(projectKey);
  } finally {
    _spawnInFlight = false;
  }
}

/**
 * PAN-1866: call on every backlog delta. Deltas within DEBOUNCE_MS collapse into
 * one check; PAN-5357: a check inside the pause after the last pass holds one
 * pass to the pause's end, unless it finds a reason to run early (PAN-7460).
 * PAN-1999: per project.
 */
export function triggerDebouncedIncrementalPass(projectKey: string): void {
  schedule(projectKey, DEBOUNCE_MS);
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
  _spawnInFlight = false;
}
