/**
 * PAN-6518: the release record store, the release holds and their typed read API.
 *
 * Role: keep what Overdeck learned about each GitHub deployment of a project
 * (its snapshot, its check runs and, after a failure, its regression draft),
 * and the project holds that stop automatic promotion after a failed release.
 * PAN-6519 reads the records through {@link listReleaseRecords},
 * {@link readReleaseRecord}, {@link listReleaseHolds} and {@link readReleaseHold}.
 *
 * Layout (D-8), under `<OVERDECK_HOME>/release/`:
 * - `deployments/<projectKey>/<deploymentId>/deployment.json`: the snapshot,
 *   rewritten through a temp file and `rename`; statuses are merged by ID and
 *   never removed ({@link mergeStatuses}).
 * - `deployments/<projectKey>/<deploymentId>/checks/<checkRunId>.json`: one
 *   check run, written once with `wx`.
 * - `deployments/<projectKey>/<deploymentId>/regression-draft.json`: written
 *   once with `wx`.
 * - `holds/<projectKey>.json`: the active hold, created with `wx`.
 * - `hold-log/<projectKey>.jsonl`: append-only `placed`/`cleared` audit lines.
 * - `locks/<projectKey>-<deploymentId>.lock`: the single-flight lock.
 *
 * The store is outside every workspace (close-out and the reaper never delete
 * it) and outside the paths an isolated agent may write. Path parts are
 * validated before any file system call: the project key matches
 * `/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/`, the deployment ID is a positive safe
 * integer, the check run ID a UUID v4. Nothing here clears a hold by itself:
 * only {@link clearReleaseHold}, called by the operator with a reason, does.
 */

import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, readdir, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getOverdeckHome } from '../paths.js';
import { getProjectSync, resolveProjectFromIssueSync } from '../projects.js';
import { findEnvironment, resolveReleaseVerificationConfig, type CheckResult } from './factory-release-checks.js';
import type { ReleaseChange } from './factory-release-git.js';

export type DeploymentStatusState = 'queued' | 'pending' | 'in_progress' | 'success' | 'failure' | 'error' | 'inactive';

export interface ForgeDeploymentStatus {
  id: number;
  state: DeploymentStatusState;
  createdAt: string;
  description: string | null;
  logUrl: string | null;
}

export interface ReleaseCorrelation {
  baseBranch: string;
  onBase: boolean | null;
  previousSha: string | null;
  changes: ReleaseChange[];
  truncated: boolean;
  error?: string;
}

export type DeploymentState = 'pending' | 'deployed' | 'verified' | 'failed' | 'unknown';
export type ReleaseStatus = 'merged' | 'deployed' | 'verified' | 'failed' | 'unknown';

export interface DeploymentSnapshot {
  version: 1;
  projectKey: string;
  repo: string;
  deploymentId: number;
  environment: string;
  sha: string;
  ref: string;
  createdAt: string;
  statuses: ForgeDeploymentStatus[];
  correlation: ReleaseCorrelation | null;
  /** The state whose side effects (hold, draft, notification) were last completed. */
  effects: { state: DeploymentState; appliedAt: string } | null;
  observedAt: string;
}

export interface CheckRun {
  version: 1;
  checkRunId: string;
  replayOf?: string;
  projectKey: string;
  deploymentId: number;
  environment: string;
  sha: string;
  trigger: 'deployment' | 'recheck';
  outcome: 'verified' | 'failed' | 'unknown';
  reason?: string;
  results: CheckResult[];
  startedAt: string;
  finishedAt: string;
}

export interface ReleaseHold {
  projectKey: string;
  environment: string;
  deploymentId: number;
  sha: string;
  reason: string;
  summary: string;
  placedAt: string;
}

export interface ReleaseRecord {
  snapshot: DeploymentSnapshot;
  checkRuns: CheckRun[];
  state: DeploymentState;
  reason?: string;
  regressionDraft: boolean;
}

/** Longer than the 600 s settle wait plus the 300 s check budget plus the forge reads. */
export const RELEASE_LOCK_STALE_MS = 20 * 60_000;

const PROJECT_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const UUID_V4_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_CLEAR_REASON_CHARS = 500;

export function releaseStoreRoot(): string {
  return join(getOverdeckHome(), 'release');
}

function checkProjectKey(projectKey: string): string {
  if (typeof projectKey !== 'string' || !PROJECT_KEY_PATTERN.test(projectKey)) {
    throw new Error(`Invalid release store project key: ${JSON.stringify(projectKey)}`);
  }
  return projectKey;
}

function checkDeploymentId(deploymentId: number): number {
  if (!Number.isSafeInteger(deploymentId) || deploymentId <= 0) {
    throw new Error(`Invalid release store deployment id: ${JSON.stringify(deploymentId)}`);
  }
  return deploymentId;
}

function checkCheckRunId(checkRunId: string): string {
  if (typeof checkRunId !== 'string' || !UUID_V4_PATTERN.test(checkRunId)) {
    throw new Error(`Invalid release store check run id: ${JSON.stringify(checkRunId)}`);
  }
  return checkRunId;
}

function deploymentDir(projectKey: string, deploymentId: number): string {
  return join(releaseStoreRoot(), 'deployments', checkProjectKey(projectKey), String(checkDeploymentId(deploymentId)));
}

function isErrnoCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && (error as NodeJS.ErrnoException).code === code;
}

async function readJsonOrNull<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T;
  } catch {
    return null;
  }
}

/** Writes `content` with `wx`; false when the file already exists. */
async function writeOnce(path: string, content: string): Promise<boolean> {
  try {
    await writeFile(path, content, { flag: 'wx' });
    return true;
  } catch (error) {
    if (isErrnoCode(error, 'EEXIST')) return false;
    throw error;
  }
}

function newestStatus(snapshot: DeploymentSnapshot): ForgeDeploymentStatus | null {
  let newest: ForgeDeploymentStatus | null = null;
  for (const status of snapshot.statuses) if (!newest || status.id > newest.id) newest = status;
  return newest;
}

function isTerminal(snapshot: DeploymentSnapshot): boolean {
  const state = newestStatus(snapshot)?.state;
  return state === 'success' || state === 'failure' || state === 'error';
}

function failedStatus(state: DeploymentStatusState | undefined): boolean {
  return state === 'failure' || state === 'error';
}

/**
 * The union of both snapshots' statuses by status ID, ascending; on equal IDs
 * `next` wins. The other fields come from `next`, except a missing
 * correlation or effects record, which is kept from `previous`.
 */
export function mergeStatuses(previous: DeploymentSnapshot | null, next: DeploymentSnapshot): DeploymentSnapshot {
  const byId = new Map<number, ForgeDeploymentStatus>();
  for (const status of previous?.statuses ?? []) byId.set(status.id, status);
  for (const status of next.statuses) byId.set(status.id, status);
  return {
    ...next,
    statuses: [...byId.values()].sort((a, b) => a.id - b.id),
    correlation: next.correlation ?? previous?.correlation ?? null,
    effects: next.effects ?? previous?.effects ?? null,
  };
}

function newestCheckRun(checkRuns: readonly CheckRun[]): CheckRun | null {
  let newest: CheckRun | null = null;
  for (const run of checkRuns) if (!newest || run.finishedAt >= newest.finishedAt) newest = run;
  return newest;
}

/** D-9: the state of one deployment; the first matching rule wins. */
export function deriveDeploymentState(
  snapshot: DeploymentSnapshot,
  checkRuns: readonly CheckRun[],
  environmentCheckCount: number,
): { state: DeploymentState; reason: string } {
  const onBase = snapshot.correlation?.onBase ?? null;
  if (onBase === null) return { state: 'unknown', reason: 'revision-unresolved' };
  if (onBase === false) return { state: 'unknown', reason: 'not-on-base-branch' };
  if (failedStatus(newestStatus(snapshot)?.state)) return { state: 'failed', reason: 'deployment-failed' };
  if (!snapshot.statuses.some((status) => status.state === 'success')) return { state: 'pending', reason: 'not-deployed' };
  const run = newestCheckRun(checkRuns);
  if (run) return { state: run.outcome, reason: run.reason ?? (run.outcome === 'verified' ? 'checks-passed' : run.outcome) };
  if (environmentCheckCount === 0) return { state: 'deployed', reason: 'no-checks' };
  return { state: 'deployed', reason: 'checks-pending' };
}

function inEnvironment(snapshot: DeploymentSnapshot, environment: string): boolean {
  return snapshot.environment.toLowerCase() === environment.toLowerCase();
}

/** The highest-ID deployment of the environment with a `success` status whose newest status is not `failure`/`error`. */
export function currentDeployment(snapshots: readonly DeploymentSnapshot[], environment: string): DeploymentSnapshot | null {
  let current: DeploymentSnapshot | null = null;
  for (const snapshot of snapshots) {
    if (!inEnvironment(snapshot, environment)) continue;
    if (!snapshot.statuses.some((status) => status.state === 'success')) continue;
    if (failedStatus(newestStatus(snapshot)?.state)) continue;
    if (!current || snapshot.deploymentId > current.deploymentId) current = snapshot;
  }
  return current;
}

/** The highest-ID deployment of the environment whose newest status is `success`, `failure` or `error`. */
export function newestTerminalDeployment(snapshots: readonly DeploymentSnapshot[], environment: string): DeploymentSnapshot | null {
  let newest: DeploymentSnapshot | null = null;
  for (const snapshot of snapshots) {
    if (!inEnvironment(snapshot, environment) || !isTerminal(snapshot)) continue;
    if (!newest || snapshot.deploymentId > newest.deploymentId) newest = snapshot;
  }
  return newest;
}

export async function writeSnapshot(snapshot: DeploymentSnapshot): Promise<void> {
  const dir = deploymentDir(snapshot.projectKey, snapshot.deploymentId);
  await mkdir(dir, { recursive: true });
  const target = join(dir, 'deployment.json');
  const temp = join(dir, `.deployment.${randomUUID()}.tmp`);
  try {
    await writeFile(temp, `${JSON.stringify(snapshot, null, 2)}\n`, { flag: 'wx' });
    await rename(temp, target);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

function isSnapshot(value: unknown, projectKey: string, deploymentId: number): value is DeploymentSnapshot {
  const snapshot = value as DeploymentSnapshot | null;
  return (
    typeof snapshot === 'object' &&
    snapshot !== null &&
    snapshot.version === 1 &&
    snapshot.projectKey === projectKey &&
    snapshot.deploymentId === deploymentId &&
    typeof snapshot.environment === 'string' &&
    typeof snapshot.sha === 'string' &&
    Array.isArray(snapshot.statuses)
  );
}

export async function readSnapshot(projectKey: string, deploymentId: number): Promise<DeploymentSnapshot | null> {
  const value = await readJsonOrNull<unknown>(join(deploymentDir(projectKey, deploymentId), 'deployment.json'));
  return isSnapshot(value, projectKey, deploymentId) ? value : null;
}

/** Every readable snapshot of a project; unreadable or foreign files are skipped. */
export async function listSnapshots(projectKey: string): Promise<DeploymentSnapshot[]> {
  const dir = join(releaseStoreRoot(), 'deployments', checkProjectKey(projectKey));
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    if (isErrnoCode(error, 'ENOENT')) return [];
    throw error;
  }
  const snapshots: DeploymentSnapshot[] = [];
  for (const name of names) {
    if (!/^[1-9]\d{0,15}$/.test(name)) continue;
    const id = Number(name);
    if (!Number.isSafeInteger(id)) continue;
    const snapshot = await readSnapshot(projectKey, id);
    if (snapshot) snapshots.push(snapshot);
  }
  return snapshots;
}

/** Writes a check run once; a second write with the same ID rejects and leaves the first file as it was. */
export async function writeCheckRun(run: CheckRun): Promise<void> {
  checkCheckRunId(run.checkRunId);
  const dir = join(deploymentDir(run.projectKey, run.deploymentId), 'checks');
  await mkdir(dir, { recursive: true });
  if (!(await writeOnce(join(dir, `${run.checkRunId}.json`), `${JSON.stringify(run, null, 2)}\n`))) {
    throw new Error(`Check run ${run.checkRunId} already exists`);
  }
}

/** Every readable check run of a deployment, oldest first. */
export async function listCheckRuns(projectKey: string, deploymentId: number): Promise<CheckRun[]> {
  const dir = join(deploymentDir(projectKey, deploymentId), 'checks');
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    if (isErrnoCode(error, 'ENOENT')) return [];
    throw error;
  }
  const runs: CheckRun[] = [];
  for (const name of names) {
    if (!name.endsWith('.json') || !UUID_V4_PATTERN.test(name.slice(0, -5))) continue;
    const run = await readJsonOrNull<CheckRun>(join(dir, name));
    if (run && run.version === 1 && run.deploymentId === deploymentId && typeof run.finishedAt === 'string') runs.push(run);
  }
  return runs.sort((a, b) => a.finishedAt.localeCompare(b.finishedAt) || a.startedAt.localeCompare(b.startedAt));
}

function regressionDraftPath(projectKey: string, deploymentId: number): string {
  return join(deploymentDir(projectKey, deploymentId), 'regression-draft.json');
}

export async function writeRegressionDraft(projectKey: string, deploymentId: number, draft: unknown): Promise<'written' | 'exists'> {
  const path = regressionDraftPath(projectKey, deploymentId);
  await mkdir(deploymentDir(projectKey, deploymentId), { recursive: true });
  return (await writeOnce(path, `${JSON.stringify(draft, null, 2)}\n`)) ? 'written' : 'exists';
}

export async function readRegressionDraft(projectKey: string, deploymentId: number): Promise<unknown | null> {
  return readJsonOrNull<unknown>(regressionDraftPath(projectKey, deploymentId));
}

function holdPath(projectKey: string): string {
  return join(releaseStoreRoot(), 'holds', `${checkProjectKey(projectKey)}.json`);
}

async function appendHoldLog(projectKey: string, line: Record<string, unknown>): Promise<void> {
  const dir = join(releaseStoreRoot(), 'hold-log');
  await mkdir(dir, { recursive: true });
  await appendFile(join(dir, `${checkProjectKey(projectKey)}.jsonl`), `${JSON.stringify(line)}\n`);
}

/** Creates the project's hold with `wx`; an existing hold stays as it is. */
export async function placeReleaseHold(hold: ReleaseHold): Promise<'placed' | 'exists'> {
  const path = holdPath(hold.projectKey);
  checkDeploymentId(hold.deploymentId);
  await mkdir(join(releaseStoreRoot(), 'holds'), { recursive: true });
  if (!(await writeOnce(path, `${JSON.stringify(hold, null, 2)}\n`))) return 'exists';
  await appendHoldLog(hold.projectKey, { event: 'placed', ...hold });
  return 'placed';
}

/** Removes the hold and logs who cleared it and why. Returns the cleared hold, or null when there was none. */
export async function clearReleaseHold(projectKey: string, reason: string, by: string): Promise<ReleaseHold | null> {
  const path = holdPath(projectKey);
  const trimmed = typeof reason === 'string' ? reason.trim() : '';
  if (trimmed === '' || trimmed.length > MAX_CLEAR_REASON_CHARS) {
    throw new Error(`A hold reason must be 1 to ${MAX_CLEAR_REASON_CHARS} characters`);
  }
  const hold = await readReleaseHold(projectKey);
  if (!hold) return null;
  try {
    await unlink(path);
  } catch (error) {
    if (isErrnoCode(error, 'ENOENT')) return null;
    throw error;
  }
  await appendHoldLog(projectKey, {
    event: 'cleared',
    projectKey,
    environment: hold.environment,
    deploymentId: hold.deploymentId,
    sha: hold.sha,
    reason: trimmed,
    by,
    at: new Date().toISOString(),
  });
  return hold;
}

/** The project's active hold, or null. A hold file that exists but cannot be parsed rejects. */
export async function readReleaseHold(projectKey: string): Promise<ReleaseHold | null> {
  let text: string;
  try {
    text = await readFile(holdPath(projectKey), 'utf8');
  } catch (error) {
    if (isErrnoCode(error, 'ENOENT')) return null;
    throw error;
  }
  const hold = JSON.parse(text) as ReleaseHold;
  if (typeof hold !== 'object' || hold === null || hold.projectKey !== projectKey) {
    throw new Error(`Release hold file of ${projectKey} is not a hold`);
  }
  return hold;
}

/** Every readable active hold; unreadable files are skipped. */
export async function listReleaseHolds(): Promise<ReleaseHold[]> {
  let names: string[];
  try {
    names = await readdir(join(releaseStoreRoot(), 'holds'));
  } catch (error) {
    if (isErrnoCode(error, 'ENOENT')) return [];
    throw error;
  }
  const holds: ReleaseHold[] = [];
  for (const name of names.sort()) {
    if (!name.endsWith('.json')) continue;
    const projectKey = name.slice(0, -5);
    if (!PROJECT_KEY_PATTERN.test(projectKey)) continue;
    const hold = await readReleaseHold(projectKey).catch(() => null);
    if (hold) holds.push(hold);
  }
  return holds;
}

/**
 * The auto-merge executor's hold check (D-15): the reason text when the
 * issue's project is held, else null. A hold file that cannot be read holds
 * too, so a damaged file never lets automatic promotion through.
 */
export async function releaseAutoMergeHold(issueId: string): Promise<string | null> {
  let projectKey: string | undefined;
  try {
    projectKey = resolveProjectFromIssueSync(issueId)?.projectKey;
  } catch {
    return null;
  }
  if (!projectKey || !PROJECT_KEY_PATTERN.test(projectKey)) return null;
  const clear = `clear with pan rollout clear-hold ${projectKey} --reason …`;
  try {
    const hold = await readReleaseHold(projectKey);
    return hold ? `Release hold on ${projectKey}: ${hold.summary} (${clear})` : null;
  } catch {
    return `Release hold on ${projectKey}: the hold file could not be read (${clear})`;
  }
}

function configuredCheckCount(projectKey: string, environment: string): number {
  try {
    const config = resolveReleaseVerificationConfig(getProjectSync(projectKey));
    return findEnvironment(config, environment)?.checks.length ?? 0;
  } catch {
    return 0;
  }
}

/** One deployment's record. `environmentCheckCount` defaults to the project's configured check count. */
export async function readReleaseRecord(
  projectKey: string,
  deploymentId: number,
  environmentCheckCount?: number,
): Promise<ReleaseRecord | null> {
  const snapshot = await readSnapshot(projectKey, deploymentId);
  if (!snapshot) return null;
  const checkRuns = await listCheckRuns(projectKey, deploymentId);
  const count = environmentCheckCount ?? configuredCheckCount(projectKey, snapshot.environment);
  const { state, reason } = deriveDeploymentState(snapshot, checkRuns, count);
  const regressionDraft = (await readRegressionDraft(projectKey, deploymentId)) !== null;
  return { snapshot, checkRuns, state, reason, regressionDraft };
}

/** A project's records, newest deployment ID first, optionally limited to one environment and to deployments created at or after `since`. */
export async function listReleaseRecords(
  projectKey: string,
  filter: { environment?: string; since?: string } = {},
): Promise<ReleaseRecord[]> {
  const snapshots = (await listSnapshots(projectKey))
    .filter((snapshot) => !filter.environment || inEnvironment(snapshot, filter.environment))
    .filter((snapshot) => !filter.since || snapshot.createdAt >= filter.since)
    .sort((a, b) => b.deploymentId - a.deploymentId);
  const records: ReleaseRecord[] = [];
  for (const snapshot of snapshots) {
    const record = await readReleaseRecord(projectKey, snapshot.deploymentId);
    if (record) records.push(record);
  }
  return records;
}

function pidAlive(pid: unknown): boolean {
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !isErrnoCode(error, 'ESRCH');
  }
}

/**
 * The single-flight lock of one deployment, or null when another live holder
 * has it. A lock older than `staleAfterMs`, or whose `pid` is not alive, is
 * replaced. Release deletes the lock only while it still carries this holder's token.
 */
export async function acquireReleaseLock(
  projectKey: string,
  deploymentId: number,
  staleAfterMs: number = RELEASE_LOCK_STALE_MS,
): Promise<{ release(): Promise<void> } | null> {
  checkProjectKey(projectKey);
  checkDeploymentId(deploymentId);
  const dir = join(releaseStoreRoot(), 'locks');
  const path = join(dir, `${projectKey}-${deploymentId}.lock`);
  const token = randomUUID();
  const content = JSON.stringify({ pid: process.pid, at: new Date().toISOString(), token });
  await mkdir(dir, { recursive: true });

  let acquired = await writeOnce(path, content);
  if (!acquired) {
    const existing = await readJsonOrNull<{ pid?: unknown; at?: unknown }>(path);
    const at = typeof existing?.at === 'string' ? Date.parse(existing.at) : Number.NaN;
    const stale = !existing || !Number.isFinite(at) || Date.now() - at > staleAfterMs || !pidAlive(existing.pid);
    if (!stale) return null;
    await unlink(path).catch(() => undefined);
    acquired = await writeOnce(path, content);
    if (!acquired) return null;
  }
  return {
    async release() {
      const current = await readJsonOrNull<{ token?: unknown }>(path);
      if (current?.token === token) await unlink(path).catch(() => undefined);
    },
  };
}
