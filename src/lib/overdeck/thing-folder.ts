/**
 * The one rule for the folder of a thing (PAN-8318): its parent below the home folder, its name out of the
 * person's words, and how it is made. `thingOf` in the contracts package reads the same paths back.
 * `homedir()` is read at the time of use.
 */
import { lstat, mkdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { thingOf } from '@overdeck/contracts';

import { isWithin } from '../projects/path-containment.js';
import { getOverdeckDatabase } from './infra.js';

const NAME_LIMIT = 50;
const FALLBACK_NAME = 'My thing';
const RESERVED_ON_WINDOWS = /^(con|prn|aux|nul|com\d|lpt\d)$/i;
const TRIES = 10_000;

/** A folder name out of a text, valid on Windows, macOS and Linux: 1 to 50 code points. */
export function thingName(text: string): string {
  const words = text
    // First, or "COM¹" stays a name that Windows refuses.
    .normalize('NFKC')
    // Apostrophes, invisible format characters, and the marks that only change how an emoji looks.
    .replace(/['’‘ʼ]|\p{Cf}|\p{Variation_Selector}|\p{Me}/gu, '')
    .replace(/[^\p{L}\p{M}\p{N}-]+/gu, ' ')
    .replace(/(^|[ -])\p{M}+/gu, '$1')
    .replace(/ {2,}/g, ' ');
  const name = cut(trimEnds(words));
  return !/[\p{L}\p{N}]/u.test(name) || RESERVED_ON_WINDOWS.test(name) ? FALLBACK_NAME : name;
}

function trimEnds(text: string): string {
  return text.replace(/^[ -]+|(?<![ -])[ -]+$/g, '');
}

/** At most 50 code points: at the last space that fits, or hard when there is none. */
function cut(text: string): string {
  const points = Array.from(text);
  if (points.length <= NAME_LIMIT) return text;
  const space = points.lastIndexOf(' ', NAME_LIMIT);
  return trimEnds(points.slice(0, space > 0 ? space : NAME_LIMIT).join(''));
}

const codeOf = (error: unknown) => (error as NodeJS.ErrnoException).code;

/** Makes `path`, and says false when something has that name. */
async function makeNew(path: string): Promise<boolean> {
  try {
    await mkdir(path);
    return true;
  } catch (error) {
    if (codeOf(error) === 'EEXIST') return false;
    throw error;
  }
}

/** True for a folder (or a link to one) that is no Git repository and no worktree. Makes it when nothing is there. */
async function canHold(parent: string): Promise<boolean> {
  if (await makeNew(parent)) return true;
  // A broken link: mkdir says it exists, stat says it does not.
  const isFolder = await stat(parent).then((found) => found.isDirectory(), () => false);
  if (!isFolder) return false;
  return lstat(join(parent, '.git')).then(() => false, (error: unknown) => {
    if (codeOf(error) === 'ENOENT') return true;
    throw error;
  });
}

async function parentFolder(): Promise<string> {
  for (let index = 0; index < TRIES; index++) {
    const own = index === 0 ? 'Overdeck' : index === 1 ? 'Overdeck things' : `Overdeck things ${index}`;
    const parent = join(homedir(), own);
    if (await canHold(parent)) return parent;
  }
  throw new Error('No folder for new things could be made in the home folder');
}

/** The folders of stored conversations, in lower case: a deleted thing keeps its name. */
function foldersOfConversations(): Set<string> {
  const rows = getOverdeckDatabase().prepare('SELECT DISTINCT cwd FROM conversations').all<{ cwd: string | null }>();
  return new Set(rows.flatMap((row) => row.cwd ? [row.cwd.toLowerCase()] : []));
}

/** Makes a new, empty folder for a thing and returns its path. Two calls never get the same one. */
export async function makeThingFolder(text: string): Promise<string> {
  const parent = await parentFolder();
  const name = thingName(text);
  const used = foldersOfConversations();
  for (let number = 1; number <= TRIES; number++) {
    const folder = join(parent, number === 1 ? name : `${name} ${number}`);
    if (!used.has(folder.toLowerCase()) && await makeNew(folder)) return folder;
  }
  throw new Error(`No free folder name for "${name}" in ${parent}`);
}

/** The folder of a conversation that is a thing of this computer's home folder, else null. */
export function thingFolderOf(row: { cwd?: string | null; projectKey?: string | null }): string | null {
  if (!row.cwd || !thingOf(row)) return null;
  return resolve(dirname(dirname(row.cwd))) === resolve(homedir()) ? row.cwd : null;
}

/** The real folder, or null when it is gone, or when a link to another place stands where it was. */
export async function realFolderOf(folder: string): Promise<string | null> {
  try {
    const [real, parent] = await Promise.all([realpath(folder), realpath(dirname(folder))]);
    if (real === parent || !isWithin(parent, real)) return null;
    return (await stat(real)).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

const database = () => getOverdeckDatabase(undefined, { readOnly: true });

/**
 * Whether the conversation is a simple thing (PAN-8319): it began in the simple view and has the folder of a
 * thing. The folder alone is not enough: without `~/Projects` a conversation of the full view can get one too.
 */
export function beganAsSimpleThing(row: { name: string; cwd?: string | null; projectKey?: string | null }): boolean {
  return thingFolderOf(row) !== null
    && database().prepare('SELECT 1 FROM conversations WHERE name = ? AND began_in_simple_view = 1').get(row.name) !== undefined;
}

/** Whether `cwd` is the folder of a simple thing. */
export function isSimpleThingFolder(cwd: string): boolean {
  return thingFolderOf({ cwd }) !== null
    && database().prepare('SELECT 1 FROM conversations WHERE cwd = ? AND began_in_simple_view = 1 LIMIT 1').get(cwd) !== undefined;
}

/** Whether a real path lies in the real folder of a simple thing. The home folder may be a link, so names do not decide. */
export async function isInSimpleThing(realFile: string): Promise<boolean> {
  const rows = database().prepare('SELECT DISTINCT cwd FROM conversations WHERE began_in_simple_view = 1').all<{ cwd: string | null }>();
  const folders = await Promise.all(rows.flatMap((row) => thingFolderOf(row) ? [realFolderOf(row.cwd!)] : []));
  return folders.some((folder) => folder !== null && isWithin(folder, realFile));
}
