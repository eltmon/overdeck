/** Cross-process per-issue record locking (PAN-2648 CD-2). */
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { getOverdeckHome } from '../paths.js';
import { listProjectsSync, type ProjectConfig } from '../projects.js';

export const RECORD_LOCK_RETRY_DELAYS_MS = [5, 10, 20, 40, 80, 160, 320, 360] as const;

export interface RecordLockOwner {
  writerId: string;
  pid: number;
  acquiredAt: string;
}

export interface RecordLockOptions {
  writerId: string;
  /**
   * The record file whose tmp files are swept on acquire. Omitted for locks
   * that guard no single record (e.g. the repo-scoped state git lock).
   */
  recordPath?: string;
  /** Names the lock's issue in the RecordLockError text (PAN-3848 W23). */
  issueId?: string;
  retryDelaysMs?: readonly number[];
}

export class RecordLockError extends Error {
  constructor(
    public readonly lockPath: string,
    public readonly owner: string,
    public readonly issueId?: string,
  ) {
    super(issueId
      ? `The record lock for ${issueId} at ${lockPath} is held by ${owner}. Retry the command after that writer finishes.`
      : `The per-issue record lock at ${lockPath} is held by ${owner}. Retry the command after that writer finishes.`);
    this.name = 'RecordLockError';
  }
}

function safeSegment(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-');
}

export function recordLockPath(project: ProjectConfig, issueId: string): string {
  const configuredKey = listProjectsSync().find(({ config }) => config.path === project.path)?.key;
  const projectKey = safeSegment(configuredKey ?? project.name ?? project.path) || 'unknown-project';
  return join(getOverdeckHome(), 'locks', 'records', projectKey, `${issueId.toUpperCase()}.lock`);
}

export function isPidDead(pid: number | undefined): boolean {
  if (!pid || pid <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

async function sweepRecordTmpFiles(recordPath: string): Promise<void> {
  try {
    const dir = dirname(recordPath);
    const base = recordPath.slice(dir.length + 1);
    const entries = await readdir(dir);
    await Promise.all(entries
      .filter((entry) => entry.startsWith(`${base}.`) && entry.endsWith('.tmp'))
      .map((entry) => rm(join(dir, entry), { force: true })));
  } catch {
    // A first record write has no directory or transaction files to sweep.
  }
}

/**
 * owner.json read failures that prove the file is absent: no file (ENOENT), or
 * a `.lock` entry that is a plain file (ENOTDIR). Any other errno means the file
 * may exist but could not be read, so readOwner reports it as `readError`.
 */
const OWNER_ABSENT_CODES = new Set(['ENOENT', 'ENOTDIR']);

export async function readOwner(lockPath: string): Promise<{ description: string; pid?: number; acquiredAt?: string; readError?: string }> {
  try {
    const owner = JSON.parse(await readFile(join(lockPath, 'owner.json'), 'utf8')) as Partial<RecordLockOwner>;
    return {
      description: `${owner.writerId ?? 'unknown writer'} pid=${owner.pid ?? 'unknown'} acquiredAt=${owner.acquiredAt ?? 'unknown'}`,
      pid: owner.pid,
      ...(typeof owner.acquiredAt === 'string' ? { acquiredAt: owner.acquiredAt } : {}),
    };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // A SyntaxError (no errno code) is an owner.json that exists but is not JSON: a writer died mid-write.
    if (code === undefined || OWNER_ABSENT_CODES.has(code)) return { description: 'unknown writer' };
    return { description: 'unknown writer', readError: code };
  }
}

export interface RecordLockInspection {
  live: boolean;
  /** Why: a usable pid that runs, a usable pid that does not, an owner.json that could not be read, or no usable pid and the entry's age. */
  reason: 'pid-alive' | 'pid-dead' | 'owner-unreadable' | 'ownerless-recent' | 'ownerless-old' | 'gone';
  /** The owner.json pid when it is a positive integer. */
  pid?: number;
  /** owner.json acquiredAt, when it is a string. */
  acquiredAt?: string;
  /** The lock entry's mtime (ms since epoch); set for the ownerless reasons. */
  mtimeMs?: number;
  /** The errno code of an owner.json read that failed for a reason other than absence ('owner-unreadable'). */
  readError?: string;
}

/**
 * Read-only: is this record lock's writer still possibly running? A lock with a
 * usable pid is live until that pid is dead (isPidDead). A lock whose owner.json
 * exists but cannot be read (EACCES, EIO, ...) is live: its writer cannot be
 * proven gone. A lock with no usable pid (owner.json absent, not JSON, or
 * naming no positive integer pid) is live only while it is younger than the
 * acquire retry budget: acquireRecordLock writes owner.json right after mkdir,
 * so an older ownerless lock was left by a writer that died in between. A
 * missing entry is 'gone' and not live.
 */
export async function inspectRecordLock(lockPath: string, now: number = Date.now()): Promise<RecordLockInspection> {
  const owner = await readOwner(lockPath);
  const pid = typeof owner.pid === 'number' && Number.isInteger(owner.pid) && owner.pid > 0 ? owner.pid : undefined;
  if (pid !== undefined) {
    const dead = isPidDead(pid);
    return { live: !dead, reason: dead ? 'pid-dead' : 'pid-alive', pid, acquiredAt: owner.acquiredAt };
  }
  if (owner.readError) return { live: true, reason: 'owner-unreadable', readError: owner.readError };
  let mtimeMs: number;
  try {
    mtimeMs = (await stat(lockPath)).mtimeMs;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { live: false, reason: 'gone' };
    throw error;
  }
  const budgetMs = RECORD_LOCK_RETRY_DELAYS_MS.reduce((sum, ms) => sum + ms, 0);
  const old = now - mtimeMs > budgetMs;
  return { live: !old, reason: old ? 'ownerless-old' : 'ownerless-recent', acquiredAt: owner.acquiredAt, mtimeMs };
}

export async function acquireRecordLock(lockPath: string, options: RecordLockOptions): Promise<RecordLockOwner> {
  await mkdir(dirname(lockPath), { recursive: true, mode: 0o700 });
  const delays = options.retryDelaysMs ?? RECORD_LOCK_RETRY_DELAYS_MS;
  let lastOwner = 'unknown writer';

  for (let attempt = 0; attempt <= delays.length; attempt += 1) {
    try {
      await mkdir(lockPath, { mode: 0o700 });
      const owner = { writerId: options.writerId, pid: process.pid, acquiredAt: new Date().toISOString() };
      try {
        await writeFile(join(lockPath, 'owner.json'), JSON.stringify(owner, null, 2), 'utf8');
      } catch (error) {
        try { await rm(lockPath, { recursive: true, force: true }); } catch { /* best effort */ }
        throw error;
      }
      if (options.recordPath) await sweepRecordTmpFiles(options.recordPath);
      return owner;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const owner = await readOwner(lockPath);
      lastOwner = owner.description;
      if (isPidDead(owner.pid)) {
        await rm(lockPath, { recursive: true, force: true });
        continue;
      }
    }

    const delay = delays[attempt];
    if (delay === undefined) break;
    await new Promise<void>((resolve) => setTimeout(resolve, delay));
  }
  throw new RecordLockError(lockPath, lastOwner, options.issueId);
}

export async function releaseRecordLock(lockPath: string): Promise<void> {
  await rm(lockPath, { recursive: true, force: true });
}

export async function withRecordFsLock<T>(
  project: ProjectConfig,
  issueId: string,
  options: RecordLockOptions,
  operation: () => Promise<T>,
): Promise<T> {
  const lockPath = recordLockPath(project, issueId);
  await acquireRecordLock(lockPath, { ...options, issueId });
  try {
    return await operation();
  } finally {
    await releaseRecordLock(lockPath);
  }
}
