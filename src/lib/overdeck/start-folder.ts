/**
 * Where a new conversation without a project starts (PAN-8318): in a folder of its own for a thing from the
 * first screen, and on Windows without `~/Projects`, where Codex cannot protect the whole home folder.
 * All others start in `getDefaultCwd()`.
 */
import { existsSync } from 'node:fs';
import { constants, copyFile, mkdir, rmdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, extname, join } from 'node:path';

import { getDefaultCwd } from '../default-cwd.js';
import { isImageAttachmentPath } from './conversation-attachment-stage.js';
import { makeThingFolder } from './thing-folder.js';

export interface StartFolder {
  readonly cwd: string;
  /** True for a folder that was made now: it gets the files, and goes again when the start fails. */
  readonly made: boolean;
}

export async function startFolder(
  { simple, text, platform = process.platform }: { simple: boolean; text: string; platform?: NodeJS.Platform },
): Promise<StartFolder> {
  const own = simple || (platform === 'win32' && !existsSync(join(homedir(), 'Projects')));
  return own ? { cwd: await makeThingFolder(text), made: true } : { cwd: getDefaultCwd(), made: false };
}

/** Takes an unused folder away again; one that holds anything stays. */
export async function leaveStartFolder(folder: StartFolder): Promise<void> {
  if (!folder.made) return;
  await rmdir(folder.cwd).catch((error: unknown) => console.warn(`[conversations] empty folder ${folder.cwd} stays:`, error));
}

const UPLOAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-/i;

/** Copies to the first of `names(1)`, `names(2)`, … that nothing has. */
async function copyToFree(from: string, folder: string, names: (number: number) => string): Promise<void> {
  await mkdir(folder, { recursive: true });
  for (let number = 1; number <= 1_000; number++) {
    try {
      await copyFile(from, join(folder, names(number)), constants.COPYFILE_EXCL);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  throw new Error(`No free name in ${folder}`);
}

/**
 * The files of the first message, in the folder: pictures as `Pictures/Picture 1.png`, others under their own
 * name in `Files`. Never at the top level, and never over a file. A copy that fails stops nothing.
 */
export async function copyFirstFiles(cwd: string, paths: readonly string[]): Promise<void> {
  let pictures = 0;
  for (const path of paths) {
    try {
      if (isImageAttachmentPath(path)) {
        const first = ++pictures;
        await copyToFree(path, join(cwd, 'Pictures'), (number) => `Picture ${first + number - 1}${extname(path)}`);
        continue;
      }
      const own = basename(path).replace(UPLOAD_ID, '');
      const extension = extname(own);
      const stem = basename(own, extension);
      await copyToFree(path, join(cwd, 'Files'), (number) => (number === 1 ? own : `${stem} ${number}${extension}`));
    } catch (error) {
      console.warn(`[conversations] could not copy ${path} into ${cwd}:`, error);
    }
  }
}
