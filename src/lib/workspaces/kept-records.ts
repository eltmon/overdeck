/**
 * PAN-7991: the records of a work folder outlive the folder.
 *
 * Every automatic removal calls {@link keepFolderRecords} first: the closed-issue reaper, the close-out and the
 * removal 3 days after the close. It copies the pipeline journal, the verification and review records and the
 * ignored files under `.tmp/` (pictures, mockups) to `~/.overdeck/removed-folders/<issue>/files/`, in the layout of
 * the workspace, and then writes `record.json` beside it. A copy that fails throws, and the caller keeps the folder.
 * Display code reads through {@link issueRecordsFolder}; nothing writes to the copy or decides by it.
 *
 * Agents can write the folder, so a link in it is never followed and never copied.
 */
import { execFile } from 'node:child_process';
import { constants, createWriteStream, existsSync, readFileSync } from 'node:fs';
import { lstat, mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';

import { getOverdeckHome } from '../paths.js';
import { findPreciousIgnoredFiles, isInTmpFolder } from './ignored-work.js';
import { settleWorkspaceCheckouts, type SettledCheckouts } from './uncommitted-work.js';

const execFileAsync = promisify(execFile);

const JOURNAL = '.overdeck/pipeline.jsonl';
/** What is copied of the workspace root, besides `.tmp/`. */
const RECORDS = [
  JOURNAL, '.overdeck/verification-latest.json', '.overdeck/verification', '.overdeck/feedback',
  '.overdeck/continue.json', '.overdeck/spec.vbrief.json', '.pan/review', '.pan/test', '.pan/feedback',
];
/** The most that is copied of `.tmp/`, and of the records: above it the folder stays. */
const MAX_BYTES = 200 * 1024 * 1024;
const MAX_FILES = 5000;

export interface RemovedFolder {
  issueId: string;
  path: string;
  branch: string | null;
  head: string | null;
  removedAt: string;
}

export interface KeepLimits { maxBytes: number; maxFiles: number }

/** `~/.overdeck/removed-folders/<issue>`, or null for an id that is no plain name. */
function keptFolder(issueId: string): string | null {
  const name = issueId.toLowerCase();
  return /^[a-z0-9][a-z0-9_-]*$/.test(name) ? join(getOverdeckHome(), 'removed-folders', name) : null;
}

interface FoundFile { from: string; to: string; bytes: number }

async function lstatOrNull(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** The regular files at or below `root`/`path`. No part of `path` below `root` may be a link. */
async function findFiles(root: string, path: string, toDir: string, found: FoundFile[]): Promise<void> {
  const parts = path.split('/').filter(Boolean);
  for (let depth = 1; depth < parts.length; depth += 1) {
    if (!(await lstatOrNull(join(root, ...parts.slice(0, depth))))?.isDirectory()) return;
  }
  const visit = async (from: string, to: string): Promise<void> => {
    const info = await lstatOrNull(from);
    if (info?.isFile()) found.push({ from, to, bytes: info.size });
    if (!info?.isDirectory()) return;
    for (const name of await readdir(from)) {
      if (name !== 'node_modules') await visit(join(from, name), join(to, name));
    }
  };
  await visit(join(root, ...parts), join(toDir, ...parts));
}

function assertWithinLimits(what: string, files: readonly FoundFile[], { maxBytes, maxFiles }: KeepLimits): void {
  if (files.length > maxFiles) throw new Error(`${what} more than ${maxFiles} files`);
  if (files.reduce((sum, { bytes }) => sum + bytes, 0) > maxBytes) {
    throw new Error(`${what} more than ${Math.round(maxBytes / (1024 * 1024))} MB`);
  }
}

/** Replaces `to` only once the new content is complete. */
async function replaceFile(to: string, write: (part: string) => Promise<void>): Promise<void> {
  await mkdir(dirname(to), { recursive: true, mode: 0o700 });
  const part = `${to}.${process.pid}.part`;
  try {
    await rm(part, { force: true });
    await write(part);
    await rename(part, to);
  } catch (error) {
    await rm(part, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function copyRegularFile({ from, to }: FoundFile): Promise<void> {
  await replaceFile(to, async (part) => {
    const source = await open(from, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      if (!(await source.stat()).isFile()) throw new Error(`${from} is no regular file any more`);
      await pipeline(source.createReadStream({ autoClose: false }), createWriteStream(part, { flags: 'wx', mode: 0o600 }));
      if ((await stat(part)).size !== (await source.stat()).size) throw new Error(`${from} changed while it was copied`);
    } finally {
      await source.close();
    }
  });
}

/**
 * The kept journal gets the lines it does not have yet: those of a second folder of the issue, or those written
 * since a removal that failed after the copy.
 */
async function addToKeptJournal(journal: FoundFile): Promise<void> {
  const kept = await readFile(journal.to, 'utf-8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (kept === null) return copyRegularFile(journal);
  const source = await open(journal.from, constants.O_RDONLY | constants.O_NOFOLLOW);
  let lines: string[];
  try {
    lines = (await source.readFile('utf-8')).split('\n').filter(Boolean);
  } finally {
    await source.close();
  }
  const keptLines = kept.split('\n').filter(Boolean);
  const known = new Set(keptLines);
  const all = [...keptLines, ...lines.filter((line) => !known.has(line))];
  await replaceFile(journal.to, (part) => writeFile(part, `${all.join('\n')}\n`, { flag: 'wx', mode: 0o600 }));
}

/** Branch and commit of the first repository of the folder; null for what git does not say. */
async function headOf(folder: string, { checkouts, roots, envs }: SettledCheckouts): Promise<Pick<RemovedFolder, 'branch' | 'head'>> {
  const dir = [folder, ...roots.map((root) => root.dir)].find((path) => checkouts.includes(path) && envs.has(path));
  if (!dir) return { branch: null, head: null };
  const git = async (...args: string[]): Promise<string | null> => {
    try {
      return (await execFileAsync('git', args, { cwd: dir, env: envs.get(dir), encoding: 'utf-8', timeout: 30_000 })).stdout.trim() || null;
    } catch {
      return null;
    }
  };
  return { branch: await git('symbolic-ref', '--quiet', '--short', 'HEAD'), head: await git('rev-parse', '--verify', '--quiet', 'HEAD') };
}

/** What a removal of the folder copies. Throws when that cannot be told, or is too much. */
async function findRecords(issueId: string, folder: string, limits: KeepLimits) {
  const kept = keptFolder(issueId);
  if (!kept) throw new Error(`cannot keep the records of ${issueId}: the id is no plain name`);
  const filesDir = join(kept, 'files');

  const records: FoundFile[] = [];
  for (const path of RECORDS) await findFiles(folder, path, filesDir, records);
  assertWithinLimits('its records are', records, limits);

  const settled = await settleWorkspaceCheckouts(folder, issueId);
  const pictures: FoundFile[] = [];
  // Git cannot list what is in a folder that is no checkout.
  if (!settled.checkouts.includes(folder)) await findFiles(folder, '.tmp', filesDir, pictures);
  for (const dir of settled.checkouts) {
    // A member worktree lies beside the folder, in `.members/<key>/`.
    const member = settled.members.get(dir);
    const toDir = join(filesDir, member ? join('.members', member.repoKey) : relative(folder, dir));
    for (const path of await findPreciousIgnoredFiles(dir, undefined, settled.envs.get(dir))) {
      if (isInTmpFolder(path)) await findFiles(dir, path, toDir, pictures);
    }
  }
  assertWithinLimits('.tmp/ holds', pictures, limits);
  return { kept, filesDir, files: [...records, ...pictures], settled };
}

const DEFAULT_LIMITS: KeepLimits = { maxBytes: MAX_BYTES, maxFiles: MAX_FILES };

/** Why {@link keepFolderRecords} would refuse the folder, or null. Copies nothing. */
export async function whyRecordsStay(issueId: string, folder: string, limits: KeepLimits = DEFAULT_LIMITS): Promise<string | null> {
  try {
    await findRecords(issueId, folder, limits);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** Does nothing when the folder is missing. Throws when a copy fails: the caller then keeps the folder. */
export async function keepFolderRecords(issueId: string, folder: string, limits: KeepLimits = DEFAULT_LIMITS): Promise<void> {
  if (!existsSync(folder)) return;
  const { kept, filesDir, files, settled } = await findRecords(issueId, folder, limits);

  const journal = join(filesDir, JOURNAL);
  for (const file of files) await (file.to === journal ? addToKeptJournal(file) : copyRegularFile(file));

  const record: RemovedFolder = {
    issueId: issueId.toUpperCase(), path: folder, ...await headOf(folder, settled), removedAt: new Date().toISOString(),
  };
  await replaceFile(join(kept, 'record.json'), (part) => writeFile(part, `${JSON.stringify(record, null, 2)}\n`, { flag: 'wx', mode: 0o600 }));
}

/** When the folder of the issue was removed, or null. Written just before the removal, so ask first whether the folder is gone. */
export function readRemovedFolder(issueId: string): RemovedFolder | null {
  const kept = keptFolder(issueId);
  if (!kept) return null;
  try {
    const record = JSON.parse(readFileSync(join(kept, 'record.json'), 'utf-8')) as Partial<RemovedFolder> | null;
    if (typeof record?.path !== 'string' || typeof record.removedAt !== 'string') return null;
    return {
      issueId: issueId.toUpperCase(), path: record.path, removedAt: record.removedAt,
      branch: typeof record.branch === 'string' ? record.branch : null,
      head: typeof record.head === 'string' ? record.head : null,
    };
  } catch {
    return null;
  }
}

/** Where display code reads the records of the issue: in its folder, or in the copy when the folder is gone. */
export function issueRecordsFolder(issueId: string, folder: string): string {
  if (existsSync(folder)) return folder;
  const kept = keptFolder(issueId);
  return kept && existsSync(join(kept, 'files')) ? join(kept, 'files') : folder;
}
