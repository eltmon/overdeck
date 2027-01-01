/**
 * The folder of a trial of the first day: its mark, what was made in it, and its end (PAN-8467, D-1, D-2, D-14, D-15).
 * Only a folder with the mark is ever removed.
 */
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import type { TrialMade } from '@overdeck/contracts';

import { openDatabase } from '../database/driver.js';
import { trialLayout } from './identity.js';
import { trialProcesses } from './processes.js';

export interface TrialMark {
  version: 1;
  madeAt: string;
  pid: number | null;
  port: number | null;
  /** Set by "End the trial": ask now whether to delete or to keep it. */
  endedAt: string | null;
}

const NAMES_SHOWN = 5;
const DELETING = /^trial-deleting-\d+$/;
/** Folders that programs make in a home folder by themselves. */
const MADE_BY_THE_SYSTEM = new Set(['AppData', 'Library']);

export function trialFolderOf(overdeckHome: string): string {
  return join(overdeckHome, 'trial');
}

async function isRealFolder(path: string): Promise<boolean> {
  return (await lstat(path).catch(() => null))?.isDirectory() ?? false;
}

/** The mark of a trial, or null when there is none: no folder, a link, or a folder that Overdeck did not mark. */
export async function readTrialMark(folder: string): Promise<TrialMark | null> {
  if (!await isRealFolder(folder)) return null;
  const { mark } = trialLayout(folder);
  if (!(await lstat(mark).catch(() => null))?.isFile()) return null;
  try {
    const read = JSON.parse(await readFile(mark, 'utf-8')) as Partial<TrialMark>;
    return read.version === 1 && typeof read.madeAt === 'string'
      ? { version: 1, madeAt: read.madeAt, pid: read.pid ?? null, port: read.port ?? null, endedAt: read.endedAt ?? null }
      : null;
  } catch {
    return null;
  }
}

/** Written beside and moved into its place, so a crash leaves the old mark and never half of one. */
export async function writeTrialMark(folder: string, mark: TrialMark): Promise<void> {
  const path = trialLayout(folder).mark;
  await writeFile(`${path}.new`, `${JSON.stringify(mark)}\n`, { mode: 0o600 });
  await rename(`${path}.new`, path);
}

/** Makes the folder and its mark. Throws when something else is in that place. */
export async function makeTrialFolder(folder: string): Promise<TrialMark> {
  // A crash between the folder and its mark leaves an empty one; `rmdir` removes nothing else.
  await rmdir(folder).catch(() => undefined);
  await mkdir(folder, { mode: 0o700 });
  const mark: TrialMark = { version: 1, madeAt: new Date().toISOString(), pid: null, port: null, endedAt: null };
  await writeTrialMark(folder, mark);
  const { overdeckHome, home, configHome, tmp } = trialLayout(folder);
  for (const path of [overdeckHome, home, configHome, tmp]) await mkdir(path, { mode: 0o700 });
  return mark;
}

function firstNames(names: string[]): { names: string[]; total: number } {
  return { names: names.slice(0, NAMES_SHOWN), total: names.length };
}

/** The titles of its conversations, read only. An empty list when its database does not open. */
function conversationTitles(folder: string): string[] {
  try {
    const db = openDatabase(join(trialLayout(folder).overdeckHome, 'overdeck.db'), { readOnly: true });
    try {
      const rows = db.prepare('SELECT title, name FROM conversations WHERE cleared_to_conv_id IS NULL ORDER BY created_at').all();
      return (rows as Array<{ title: string | null; name: string }>).map((row) => row.title || row.name);
    } finally {
      db.close();
    }
  } catch {
    return [];
  }
}

export async function whatWasMade(folder: string): Promise<TrialMade> {
  const atTop = await readdir(trialLayout(folder).home).catch(() => []);
  return {
    conversations: firstNames(conversationTitles(folder)),
    files: firstNames(atTop.filter((name) => !name.startsWith('.') && !MADE_BY_THE_SYSTEM.has(name)).sort()),
  };
}

export class TrialNotDeletedError extends Error {}

/** Removes the folder of a trial. It gets another name first, so a trial that is half deleted is never offered. */
export async function deleteTrialFolder(folder: string): Promise<void> {
  if (await readTrialMark(folder) === null) throw new TrialNotDeletedError('This folder is not a trial.');
  const parent = dirname(folder);
  if (await realpath(folder) !== join(await realpath(parent), 'trial')) throw new TrialNotDeletedError('This folder is not a trial.');
  if ((await trialProcesses(folder)).length > 0) throw new TrialNotDeletedError('A program of the trial still runs.');
  const deleting = join(parent, `trial-deleting-${Date.now()}`);
  await rename(folder, deleting);
  await rm(deleting, { recursive: true, force: true, maxRetries: 3 });
}

/** Finishes a delete that a crash interrupted. */
export async function finishTrialDeletes(overdeckHome: string): Promise<void> {
  for (const name of await readdir(overdeckHome).catch(() => [])) {
    const path = join(overdeckHome, name);
    if (DELETING.test(name) && await isRealFolder(path)) await rm(path, { recursive: true, force: true, maxRetries: 3 });
  }
}
