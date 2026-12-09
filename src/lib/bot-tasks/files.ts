/**
 * PAN-6363: the files a bot task carries.
 *
 * A sent file is checked (D-5), then copied into a per-task snapshot under
 * `<overdeck home>/bot-tasks/<taskId>/<index>` (D-6) so the bot downloads what
 * was checked, even after the sender's workspace is reaped. A bot fetches a
 * snapshot through a capability link whose token is minted at claim time; only
 * the token's SHA-256 hex is ever stored (NFR-3).
 *
 * Confinement (D-5): every path is resolved with `realpath` (so a symlink
 * cannot point the check at one file and the copy at another) and must be a
 * regular file. No sender may attach a file inside the Overdeck home, which
 * holds access tokens and agent MCP tokens; a conversation started in the
 * default directory can have a cwd that contains it. An agent sender's file
 * must also lie inside its own working directory.
 *
 * Async fs only: this module is reachable from the dashboard server.
 */
import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, copyFile, mkdir, realpath, rm, stat } from 'node:fs/promises';
import { basename, extname, isAbsolute, join, relative, resolve } from 'node:path';

/** D-7: at most this many files per task. */
export const MAX_BOT_TASK_FILES = 4;
/** D-7: each file at most 1 GiB. */
export const MAX_BOT_TASK_FILE_BYTES = 1_073_741_824;
/** D-7: the snapshots of all `queued` and `claimed` tasks together at most 4 GiB. */
export const MAX_LIVE_SNAPSHOT_BYTES = 4_294_967_296;

/** A file link token: 32 random bytes, base64url, no padding. */
export const FILE_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

/** A task id (`bt_` + 16 hex); checked before it becomes part of a path. */
const BOT_TASK_ID_RE = /^bt_[0-9a-f]{16}$/;

export type SendFileRule =
  | { kind: 'agent'; cwd: string; overdeckHome: string }
  | { kind: 'root'; overdeckHome: string };

export type SendFileRefusal = 'file-outside-workspace' | 'file-forbidden' | 'not-a-file' | 'file-not-found';

export type ResolvedSendFile =
  | { ok: true; realPath: string; name: string; bytes: number }
  | { ok: false; code: SendFileRefusal };

/** `realpath`, or the plain resolved path when it does not exist (yet). */
async function realOrResolved(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return resolve(path);
  }
}

function isInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return !rel.startsWith('..') && !isAbsolute(rel);
}

/**
 * Checks one path a sender attached (D-5). A relative path resolves against an
 * agent's cwd, or the process cwd for a root sender.
 */
export async function resolveSendFile(path: string, rule: SendFileRule): Promise<ResolvedSendFile> {
  const requested = rule.kind === 'agent' ? resolve(rule.cwd, path) : resolve(path);
  let real: string;
  try {
    real = await realpath(requested);
  } catch {
    return { ok: false, code: 'file-not-found' };
  }
  if (isInside(await realOrResolved(rule.overdeckHome), real)) return { ok: false, code: 'file-forbidden' };
  if (rule.kind === 'agent' && !isInside(await realOrResolved(rule.cwd), real)) {
    return { ok: false, code: 'file-outside-workspace' };
  }
  let info;
  try {
    info = await stat(real);
  } catch {
    return { ok: false, code: 'file-not-found' };
  }
  if (!info.isFile()) return { ok: false, code: 'not-a-file' };
  return { ok: true, realPath: real, name: safeFileName(basename(requested)), bytes: info.size };
}

function assertTaskId(taskId: string): void {
  if (!BOT_TASK_ID_RE.test(taskId)) throw new Error('invalid bot task id');
}

/** The snapshot directory of one task. */
export function snapshotDir(taskId: string, home: string): string {
  assertTaskId(taskId);
  return join(home, 'bot-tasks', taskId);
}

/** The snapshot of one file of one task. */
export function snapshotPath(taskId: string, index: number, home: string): string {
  return join(snapshotDir(taskId, home), String(index));
}

/**
 * Copies each checked file to `<home>/bot-tasks/<taskId>/<index>` (a reflink
 * where the filesystem supports it). Directories are 0700 and files 0600. Any
 * failure removes the task directory and throws.
 */
export async function snapshotFiles(taskId: string, files: readonly { realPath: string }[], home: string): Promise<void> {
  const root = join(home, 'bot-tasks');
  const dir = snapshotDir(taskId, home);
  await mkdir(root, { recursive: true, mode: 0o700 });
  await chmod(root, 0o700);
  try {
    await mkdir(dir, { mode: 0o700 });
    await chmod(dir, 0o700);
    for (const [index, file] of files.entries()) {
      const target = join(dir, String(index));
      await copyFile(file.realPath, target, constants.COPYFILE_FICLONE);
      await chmod(target, 0o600);
    }
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

/** Removes a task's snapshot directory; a missing one is not an error. */
export async function removeSnapshot(taskId: string, home: string): Promise<void> {
  await rm(snapshotDir(taskId, home), { recursive: true, force: true });
}

/** SHA-256 hex of a link token: the only form a token is stored in. */
export function hashFileToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** A new link token and its hash. */
export function mintFileToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString('base64url');
  return { token, hash: hashFileToken(token) };
}

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.json': 'application/json',
  '.zip': 'application/zip',
};

/** The download `Content-Type` for a file name (D-19), by extension, case ignored. */
export function contentTypeFor(name: string): string {
  return CONTENT_TYPES[extname(name).toLowerCase()] ?? 'application/octet-stream';
}

/**
 * The name shown to the bot and used in `Content-Disposition`: only
 * `[A-Za-z0-9._ -]`, at most 120 characters, else `file`.
 */
export function safeFileName(name: string): string {
  const kept = name.replace(/[^A-Za-z0-9._ -]/g, '').trim().slice(0, 120).trim();
  return /^[. ]*$/.test(kept) ? 'file' : kept;
}
