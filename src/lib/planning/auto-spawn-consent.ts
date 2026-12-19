import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { acquireRecordLock, releaseRecordLock } from '../pan-dir/fs-lock.js';

interface AutoSpawnConsentRecord {
  version: 2;
  generation: string;
  status: 'granted' | 'claimed' | 'spent';
  claimId?: string;
  /** PAN-5529: the process that holds a `claimed` generation, so a retry can prove it died. */
  claimPid?: number;
  workModel?: string;
  /** PAN-4683: the planning request's location, so the post-planning start honors `--remote`. */
  workspaceLocation?: WorkspaceLocation;
  /**
   * PAN-5498: the operator confirmed `pan start --host` for this planning
   * request, so the post-planning start skips the workspace Docker stack gate.
   */
  hostOverride?: true;
  updatedAt: string;
}

type WorkspaceLocation = 'local' | 'remote';

export interface AutoSpawnConsentClaim {
  issueId: string;
  generation: string;
  claimId: string;
  workModel?: string;
  /** PAN-5529: the claimed generation's own `--host` override, read under the consent lock. */
  hostOverride?: true;
}

export type AcceptAutoSpawnConsent = () => Promise<void>;

function getOverdeckHome(): string {
  return process.env['OVERDECK_HOME'] ?? join(homedir(), '.overdeck');
}

export function autoSpawnOnFinalizeFlagPath(issueId: string): string {
  return join(getOverdeckHome(), 'agents', `planning-${issueId.toLowerCase()}`, 'auto-spawn-on-finalize.json');
}

function autoSpawnConsentLockPath(issueId: string): string {
  return join(getOverdeckHome(), 'locks', 'auto-spawn-consent', `${issueId.toLowerCase()}.lock`);
}

function parseConsentRecord(raw: string): AutoSpawnConsentRecord | null {
  const value = JSON.parse(raw) as Partial<AutoSpawnConsentRecord> & { autoSpawnOnFinalize?: unknown };
  const workModel = typeof value.workModel === 'string' && value.workModel.length > 0 ? value.workModel : undefined;
  const workspaceLocation = value.workspaceLocation === 'local' || value.workspaceLocation === 'remote' ? value.workspaceLocation : undefined;
  const hostOverride = value.hostOverride === true ? true : undefined;
  const claimPid = typeof value.claimPid === 'number' && Number.isInteger(value.claimPid) && value.claimPid > 0 ? value.claimPid : undefined;
  if (value.version === 2 && typeof value.generation === 'string'
    && (value.status === 'granted' || value.status === 'claimed' || value.status === 'spent')) {
    return { ...(value as AutoSpawnConsentRecord), workModel, workspaceLocation, hostOverride, claimPid };
  }
  if (typeof value.autoSpawnOnFinalize === 'boolean') {
    return {
      version: 2,
      generation: 'legacy',
      status: value.autoSpawnOnFinalize ? 'granted' : 'spent',
      updatedAt: new Date(0).toISOString(),
    };
  }
  return null;
}

async function readConsentRecord(issueId: string): Promise<AutoSpawnConsentRecord | null> {
  try {
    return parseConsentRecord(await readFile(autoSpawnOnFinalizeFlagPath(issueId), 'utf8'));
  } catch {
    return null;
  }
}

async function readConsentRecordForTransition(issueId: string): Promise<AutoSpawnConsentRecord | null> {
  try {
    const record = parseConsentRecord(await readFile(autoSpawnOnFinalizeFlagPath(issueId), 'utf8'));
    if (!record) throw new Error(`Invalid auto-start consent state for ${issueId.toUpperCase()}`);
    return record;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function writeConsentRecord(issueId: string, record: AutoSpawnConsentRecord): Promise<void> {
  const path = autoSpawnOnFinalizeFlagPath(issueId);
  const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await mkdir(dirname(path), { recursive: true });
  try {
    await writeFile(temporaryPath, JSON.stringify(record), { mode: 0o600 });
    await rename(temporaryPath, path);
  } catch (error) {
    await rm(temporaryPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function withConsentLock<T>(issueId: string, writerId: string, operation: () => Promise<T>): Promise<T> {
  const lockPath = autoSpawnConsentLockPath(issueId);
  await acquireRecordLock(lockPath, {
    writerId,
    recordPath: autoSpawnOnFinalizeFlagPath(issueId),
  });
  try {
    return await operation();
  } finally {
    await releaseRecordLock(lockPath);
  }
}

export async function readAutoSpawnOnFinalizeFlagAsync(issueId: string): Promise<boolean> {
  return (await readConsentRecord(issueId))?.status === 'granted';
}

export async function writeAutoSpawnOnFinalizeFlag(
  issueId: string,
  enabled: boolean,
  options: { workModel?: string | null; workspaceLocation?: WorkspaceLocation | null; hostOverride?: boolean | null } = {},
): Promise<void> {
  await withConsentLock(issueId, 'planning-consent:new-cycle', async () => {
    // Read tolerantly (never throws — null on any unreadable/corrupt file) and
    // only when an option is omitted: an unreadable prior record must not
    // block a fresh generation from overwriting it, which is the only
    // self-heal path for a corrupt consent file. null clears, undefined preserves.
    const prior = options.workModel === undefined || options.workspaceLocation === undefined
      || options.hostOverride === undefined
      ? await readConsentRecord(issueId)
      : null;
    const workModel = options.workModel === null ? undefined : (options.workModel ?? prior?.workModel);
    const workspaceLocation = options.workspaceLocation === null
      ? undefined
      : (options.workspaceLocation ?? prior?.workspaceLocation);
    // A spent record's override was used by the start it granted; a new generation
    // must not inherit it without a fresh confirmation.
    const hostOverride = options.hostOverride === undefined
      ? (prior?.status === 'spent' ? undefined : prior?.hostOverride)
      : (options.hostOverride === true ? true : undefined);
    await writeConsentRecord(issueId, {
      version: 2,
      generation: randomUUID(),
      status: enabled ? 'granted' : 'spent',
      workModel,
      workspaceLocation,
      hostOverride,
      updatedAt: new Date().toISOString(),
    });
  });
}

export async function claimAutoSpawnConsentForWorkStart(issueId: string): Promise<AutoSpawnConsentClaim | null> {
  return withConsentLock(issueId, 'planning-consent:claim', async () => {
    const current = await readConsentRecordForTransition(issueId);
    if (!current) return null;
    if (current.status !== 'granted') {
      throw new Error(
        `Auto-start consent for ${issueId.toUpperCase()} is unavailable because the current generation is ${current.status}`,
      );
    }
    const claimId = randomUUID();
    await writeConsentRecord(issueId, {
      ...current,
      status: 'claimed',
      claimId,
      claimPid: process.pid,
      updatedAt: new Date().toISOString(),
    });
    return {
      issueId: issueId.toUpperCase(),
      generation: current.generation,
      claimId,
      workModel: current.workModel,
      ...(current.hostOverride === true ? { hostOverride: true as const } : {}),
    };
  });
}

export async function readAutoSpawnConsentWorkModel(issueId: string): Promise<string | undefined> {
  const record = await readConsentRecord(issueId);
  if (!record || record.status === 'spent') return undefined;
  return record.workModel;
}

export async function readAutoSpawnConsentWorkspaceLocation(issueId: string): Promise<WorkspaceLocation | undefined> {
  const record = await readConsentRecord(issueId);
  if (!record || record.status === 'spent') return undefined;
  return record.workspaceLocation;
}

/** PAN-5498: true when the current (unspent) generation records a confirmed `--host` start. */
export async function readAutoSpawnConsentHostOverride(issueId: string): Promise<boolean> {
  const record = await readConsentRecord(issueId);
  if (!record || record.status === 'spent') return false;
  return record.hostOverride === true;
}

async function transitionClaim(
  claim: AutoSpawnConsentClaim,
  status: 'granted' | 'spent',
  writerId: string,
): Promise<void> {
  await withConsentLock(claim.issueId, writerId, async () => {
    const current = await readConsentRecordForTransition(claim.issueId);
    if (!current || current.generation !== claim.generation
      || current.status !== 'claimed' || current.claimId !== claim.claimId) return;
    await writeConsentRecord(claim.issueId, {
      ...current,
      status,
      claimId: undefined,
      claimPid: undefined,
      updatedAt: new Date().toISOString(),
    });
  });
}

/** How a deferred hand-off retry reads the consent (PAN-5529). */
export type AutoSpawnConsentRetryState = 'granted' | 'in-flight' | 'gone';

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * PAN-5529: the consent as deacon-lite's deferred hand-off retry needs it.
 * `gone` only for a missing, spent or revoked record; an unreadable or invalid
 * record throws, so the retry waits instead of standing down. A `claimed`
 * generation is a start in flight, unless the process that claimed it is dead:
 * then the orphaned claim goes back to `granted`. The caller must already have
 * proven that no work agent is live or started since the hand-off.
 */
export async function readAutoSpawnConsentForRetry(
  issueId: string,
  isProcessAlive: (pid: number) => boolean = processIsAlive,
): Promise<AutoSpawnConsentRetryState> {
  const record = await readConsentRecordForTransition(issueId);
  if (!record || record.status === 'spent') return 'gone';
  if (record.status === 'granted') return 'granted';
  if (record.claimPid === undefined || isProcessAlive(record.claimPid)) return 'in-flight';
  return withConsentLock(issueId, 'planning-consent:recover-orphan', async () => {
    const current = await readConsentRecordForTransition(issueId);
    if (!current || current.status === 'spent') return 'gone';
    if (current.status === 'granted') return 'granted';
    if (current.generation !== record.generation || current.claimId !== record.claimId
      || current.claimPid === undefined || isProcessAlive(current.claimPid)) return 'in-flight';
    await writeConsentRecord(issueId, {
      ...current,
      status: 'granted',
      claimId: undefined,
      claimPid: undefined,
      updatedAt: new Date().toISOString(),
    });
    console.warn(`[planning] Released ${issueId.toUpperCase()}'s auto-start consent claim: its process ${current.claimPid} is gone`);
    return 'granted';
  });
}

export async function completeAutoSpawnConsentClaim(claim: AutoSpawnConsentClaim): Promise<void> {
  await transitionClaim(claim, 'spent', 'planning-consent:complete');
}

export async function releaseAutoSpawnConsentClaim(claim: AutoSpawnConsentClaim): Promise<void> {
  await transitionClaim(claim, 'granted', 'planning-consent:release');
}

export async function withAutoSpawnConsentClaim<T>(
  issueId: string,
  operation: (accept: AcceptAutoSpawnConsent, claim: AutoSpawnConsentClaim) => Promise<T>,
  options: {
    isAccepted?: (result: T) => boolean;
    logWarning?: (message: string) => void;
  } = {},
): Promise<T> {
  const claim = await claimAutoSpawnConsentForWorkStart(issueId);
  if (!claim) {
    throw new Error(`Auto-start consent for ${issueId.toUpperCase()} is required but no current generation exists`);
  }

  let accepted = false;
  const accept = async (): Promise<void> => {
    if (accepted) return;
    accepted = true;
    try {
      await completeAutoSpawnConsentClaim(claim);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      (options.logWarning ?? console.warn)(
        `[planning] Work start for ${issueId.toUpperCase()} succeeded; consent remains durably claimed because completion persistence failed: ${message}`,
      );
    }
  };

  try {
    const result = await operation(accept, claim);
    if (!accepted) {
      if ((options.isAccepted ?? (() => true))(result)) await accept();
      else await releaseAutoSpawnConsentClaim(claim);
    }
    return result;
  } catch (error) {
    if (!accepted) {
      try {
        await releaseAutoSpawnConsentClaim(claim);
      } catch (releaseError) {
        const message = releaseError instanceof Error ? releaseError.message : String(releaseError);
        (options.logWarning ?? console.warn)(
          `[planning] Work start for ${issueId.toUpperCase()} failed; consent remains fail-closed because claim release failed: ${message}`,
        );
      }
    }
    throw error;
  }
}

