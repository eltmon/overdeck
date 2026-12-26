import { appendFile, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { uptime } from 'node:os';
import { dirname, join } from 'node:path';
import { getOverdeckHome } from './paths.js';

const MAX_JOURNAL_ENTRIES = 200;
const LOCK_POLL_MS = 10;
/** The lock is held for one append or one compaction; never wait longer than this for it (PAN-7054). */
const LOCK_WAIT_LIMIT_MS = 5_000;
/** Slack for clock and uptime rounding when a lock is dated against the host boot. */
const BOOT_CLOCK_SLACK_MS = 5_000;

function restartEventsLockPath(): string {
  return `${restartEventsPath()}.lock`;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function removeStaleRestartEventsLock(lockPath: string): Promise<boolean> {
  const pidFile = join(lockPath, 'pid');
  try {
    // A lock from before this host boot has no owner, even when its pid is in use again.
    if ((await stat(lockPath)).mtimeMs < Date.now() - uptime() * 1000 - BOOT_CLOCK_SLACK_MS) {
      await rm(lockPath, { recursive: true, force: true });
      return true;
    }
    const pid = parseInt(await readFile(pidFile, 'utf8'), 10);
    if (Number.isFinite(pid) && isProcessAlive(pid)) return false;
  } catch {
    // Malformed or missing PID file means the lock is not valid.
  }
  try {
    await rm(lockPath, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

/** False when the lock could not be taken, also after `LOCK_WAIT_LIMIT_MS`. A live owner is never evicted. */
async function acquireRestartEventsLock(): Promise<boolean> {
  const lockPath = restartEventsLockPath();
  const giveUpAt = Date.now() + LOCK_WAIT_LIMIT_MS;
  while (true) {
    try {
      await mkdir(lockPath);
      await writeFile(join(lockPath, 'pid'), String(process.pid), 'utf8');
      return true;
    } catch (error) {
      if (!isErrnoException(error) || error.code !== 'EEXIST') {
        // Unexpected lock failure; proceed without locking.
        return false;
      }
      // Lock is held. If it is stale (owner dead or malformed), remove it.
      if (await removeStaleRestartEventsLock(lockPath)) continue;
      if (Date.now() >= giveUpAt) return false;
      await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_MS));
    }
  }
}

async function releaseRestartEventsLock(): Promise<void> {
  try {
    await rm(restartEventsLockPath(), { recursive: true, force: true });
  } catch {
    // ignore
  }
}

export type RestartTrigger = 'pan reload' | 'pan restart' | 'watchdog';
export type RestartPhase = 'stopping' | 'healthy' | 'failed';

/** `reason` of a `pan reload --green` that stopped because it could not tell what to build (PAN-7173). */
export const GREEN_TARGET_UNKNOWN_REASON = 'green-target-unknown';

export interface RestartStatus {
  ts: string;
  trigger: RestartTrigger;
  success: boolean;
  /** Durable progress marker written before the old dashboard receives SIGTERM. */
  phase?: RestartPhase;
  error?: string;
  durationMs: number;
  attempts: number;
  gaveUp?: boolean;
  /** Why the restart was triggered (e.g. the watchdog's probe-failure classification). */
  reason?: string;
  /** PID of the process that wrote this entry — identifies the writer when
   *  multiple restart flows overlap (see PAN-1714 follow-up). */
  pid?: number;
  /** Overdeck actor that ran the restart (OVERDECK_AGENT_ID), e.g.
   *  'conv-20260610-8858' or 'agent-pan-1647-review'. Absent = unmanaged shell. */
  initiator?: string;
  /** Issue the initiating agent was working on (OVERDECK_ISSUE_ID). */
  issueId?: string;
}

function restartStatusPath(): string {
  return join(getOverdeckHome(), 'restart-status.json');
}

function restartEventsPath(): string {
  return join(getOverdeckHome(), 'restart-events.jsonl');
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}

function parseRestartEventLine(line: string): RestartStatus | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed) as Partial<RestartStatus>;
    if (
      typeof parsed.ts !== 'string' ||
      (parsed.trigger !== 'pan reload' && parsed.trigger !== 'pan restart' && parsed.trigger !== 'watchdog') ||
      typeof parsed.success !== 'boolean' ||
      (parsed.phase !== undefined && parsed.phase !== 'stopping' && parsed.phase !== 'healthy' && parsed.phase !== 'failed') ||
      typeof parsed.durationMs !== 'number' ||
      !Number.isFinite(parsed.durationMs) ||
      typeof parsed.attempts !== 'number' ||
      !Number.isFinite(parsed.attempts) ||
      (parsed.error !== undefined && typeof parsed.error !== 'string') ||
      (parsed.gaveUp !== undefined && typeof parsed.gaveUp !== 'boolean') ||
      (parsed.reason !== undefined && typeof parsed.reason !== 'string') ||
      (parsed.pid !== undefined && typeof parsed.pid !== 'number') ||
      (parsed.initiator !== undefined && typeof parsed.initiator !== 'string') ||
      (parsed.issueId !== undefined && typeof parsed.issueId !== 'string')
    ) {
      return null;
    }
    return {
      ts: parsed.ts,
      trigger: parsed.trigger,
      success: parsed.success,
      phase: parsed.phase,
      error: parsed.error,
      durationMs: parsed.durationMs,
      attempts: parsed.attempts,
      gaveUp: parsed.gaveUp,
      reason: parsed.reason,
      pid: parsed.pid,
      initiator: parsed.initiator,
      issueId: parsed.issueId,
    };
  } catch {
    return null;
  }
}

async function appendRestartEvent(entry: RestartStatus): Promise<void> {
  const path = restartEventsPath();
  await mkdir(dirname(path), { recursive: true }).catch(() => undefined);
  // Without the lock the append still happens: only a compaction running right now could drop the line.
  const locked = await acquireRestartEventsLock();
  try {
    await appendFile(path, `${JSON.stringify(entry)}\n`, 'utf8');
  } catch {
    // Journal append is best-effort and must never fail the primary status write.
  } finally {
    if (locked) await releaseRestartEventsLock();
  }
}

/** Trim the persisted journal to MAX_JOURNAL_ENTRIES using an atomic temp-file
 *  rename. The shared mkdir lock serializes compaction with appends so no
 *  appended event is overwritten between read and rename. An append that gave up
 *  on the lock (LOCK_WAIT_LIMIT_MS) shows as a grown file: then this pass keeps
 *  the file, and the next write compacts it. */
async function compactRestartEvents(): Promise<void> {
  const locked = await acquireRestartEventsLock();
  if (!locked) return; // Another process holds the lock; let it compact.
  try {
    const path = restartEventsPath();
    const content = await readFile(path, 'utf8');
    const lines = content.split('\n').filter((line) => line.trim() !== '');
    if (lines.length <= MAX_JOURNAL_ENTRIES) return;

    const trimmed = lines.slice(-MAX_JOURNAL_ENTRIES);
    const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmp, `${trimmed.join('\n')}\n`, 'utf8');
    if ((await stat(path)).size !== Buffer.byteLength(content)) {
      await rm(tmp, { force: true });
      return;
    }
    await rename(tmp, path);
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return;
    // Best-effort compact; ignore other errors.
  } finally {
    await releaseRestartEventsLock();
  }
}

/** Persist the latest restart status, append it to the restart event log and compact the log. */
export async function writeRestartStatus(entry: RestartStatus): Promise<void> {
  const path = restartStatusPath();
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, `${JSON.stringify(entry, null, 2)}\n`, 'utf8');
  await rename(tmp, path);
  await appendRestartEvent(entry);
  await compactRestartEvents();
}

/**
 * Append to the restart event log only (PAN-7054): for a restart that ended
 * before it touched the dashboard. `restart-status.json` stays as it is,
 * because the dashboard reads it as the state of the restart in progress.
 */
export async function writeRestartEvent(entry: RestartStatus): Promise<void> {
  await appendRestartEvent(entry);
}

/** Read the most recent restart events from the event log (up to `limit`). */
export async function readRestartEvents(limit: number = MAX_JOURNAL_ENTRIES): Promise<RestartStatus[]> {
  try {
    const content = await readFile(restartEventsPath(), 'utf8');
    const events: RestartStatus[] = [];
    for (const line of content.split('\n')) {
      const event = parseRestartEventLine(line);
      if (event) events.push(event);
    }
    if (limit >= 0 && events.length > limit) {
      return events.slice(-limit);
    }
    return events;
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return [];
    throw error;
  }
}

/** Read the latest persisted restart status, or null when none exists. */
export async function readRestartStatus(): Promise<RestartStatus | null> {
  try {
    const parsed = JSON.parse(await readFile(restartStatusPath(), 'utf8')) as Partial<RestartStatus>;
    if (
      typeof parsed.ts !== 'string' ||
      (parsed.trigger !== 'pan reload' && parsed.trigger !== 'pan restart' && parsed.trigger !== 'watchdog') ||
      typeof parsed.success !== 'boolean' ||
      (parsed.phase !== undefined && parsed.phase !== 'stopping' && parsed.phase !== 'healthy' && parsed.phase !== 'failed') ||
      typeof parsed.durationMs !== 'number' ||
      !Number.isFinite(parsed.durationMs) ||
      typeof parsed.attempts !== 'number' ||
      !Number.isFinite(parsed.attempts) ||
      (parsed.error !== undefined && typeof parsed.error !== 'string') ||
      (parsed.gaveUp !== undefined && typeof parsed.gaveUp !== 'boolean') ||
      (parsed.reason !== undefined && typeof parsed.reason !== 'string') ||
      (parsed.pid !== undefined && typeof parsed.pid !== 'number') ||
      (parsed.initiator !== undefined && typeof parsed.initiator !== 'string') ||
      (parsed.issueId !== undefined && typeof parsed.issueId !== 'string')
    ) {
      return null;
    }
    return {
      ts: parsed.ts,
      trigger: parsed.trigger,
      success: parsed.success,
      phase: parsed.phase,
      error: parsed.error,
      durationMs: parsed.durationMs,
      attempts: parsed.attempts,
      gaveUp: parsed.gaveUp,
      reason: parsed.reason,
      pid: parsed.pid,
      initiator: parsed.initiator,
      issueId: parsed.issueId,
    };
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return null;
    return null;
  }
}

/** Detect successful restart-status writes within `windowMs` of each other
 *  that were produced by different processes. */
export function detectConcurrentRestartWriters(
  events: RestartStatus[],
  windowMs = 60000,
): RestartStatus[] {
  const successful = events.filter((event) => event.success);
  const writers: RestartStatus[] = [];
  for (let i = 0; i < successful.length; i++) {
    for (let j = i + 1; j < successful.length; j++) {
      const a = successful[i];
      const b = successful[j];
      if (a.pid === undefined || b.pid === undefined || a.pid === b.pid) continue;
      const aTs = new Date(a.ts).getTime();
      const bTs = new Date(b.ts).getTime();
      if (!Number.isFinite(aTs) || !Number.isFinite(bTs)) continue;
      if (Math.abs(aTs - bTs) <= windowMs) {
        if (!writers.includes(a)) writers.push(a);
        if (!writers.includes(b)) writers.push(b);
      }
    }
  }
  return writers;
}
