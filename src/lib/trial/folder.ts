/**
 * The folder of a trial of the first day: its mark, what was made in it, and its end (PAN-8467, D-1, D-2, D-14, D-15).
 * Only a folder with the mark is ever removed.
 */
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { thingOf, type TrialMade } from '@overdeck/contracts';

import { readConversationTitlesOf } from '../overdeck/conversation-titles.js';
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
  await makeTrialSubfolders(folder);
  return mark;
}

/** Also for a kept trial: it has its mark first, so a full disk or a crash can leave it without some of them. */
export async function makeTrialSubfolders(folder: string): Promise<void> {
  const { overdeckHome, home, configHome, tmp } = trialLayout(folder);
  for (const path of [overdeckHome, home, configHome, tmp]) await mkdir(path, { mode: 0o700, recursive: true });
}

function firstNames(names: string[]): { names: string[]; total: number } {
  return { names: names.slice(0, NAMES_SHOWN), total: names.length };
}

/** What a person would see in a folder, or null when it is none. */
async function seenIn(folder: string): Promise<string[] | null> {
  const names = await readdir(folder).catch(() => null);
  return names && names.filter((name) => !name.startsWith('.')).sort();
}

/**
 * The files of a trial as a person knows them. Each wish has a folder of its own (`Overdeck/<name>`, PAN-8318), which
 * is there before anything is in it, so what such a folder holds is named and not the folder.
 */
async function filesMade(home: string): Promise<string[]> {
  const files: string[] = [];
  for (const top of await seenIn(home) ?? []) {
    if (MADE_BY_THE_SYSTEM.has(top)) continue;
    const holdsThings = thingOf({ cwd: join(home, top, 'thing') }) !== null;
    const things = holdsThings ? await seenIn(join(home, top)) : null;
    if (things === null) files.push(top);
    else for (const thing of things) files.push(...await seenIn(join(home, top, thing)) ?? [thing]);
  }
  return files;
}

export async function whatWasMade(folder: string): Promise<TrialMade> {
  return {
    conversations: firstNames(readConversationTitlesOf(trialLayout(folder).overdeckHome)),
    files: firstNames(await filesMade(trialLayout(folder).home)),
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
