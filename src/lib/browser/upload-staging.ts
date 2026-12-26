/**
 * Where the dashboard stages files that a later step reads by path (PAN-6257): the drop's files,
 * which Chromium opens itself, and a linked machine's bridged upload bytes. The root is
 * `<OVERDECK_HOME>/browser/staging`, outside every root an isolated agent can write
 * (`sharedWritableRoots`), so no agent can plant or swap an entry there. Each folder and file is
 * created exclusively, so an existing entry or a link fails with EEXIST and is never followed.
 * File-chooser uploads are not staged: they reach the page as buffers (routes/browser-stream.ts).
 */
import { randomUUID } from 'node:crypto';
import { mkdir, open, type FileHandle } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { getOverdeckHome } from '../paths.js';

export const browserStagingRoot = (): string => join(getOverdeckHome(), 'browser', 'staging');

/** A new folder path `<root>/<prefix>-<uuid>`; `makeStagingDir` creates it. */
export const newStagingDirPath = (prefix: string, root: string = browserStagingRoot()): string => join(root, `${prefix}-${randomUUID()}`);

/** Creates `dir` (0700) and its parent; rejects with EEXIST when `dir` already exists. */
export async function makeStagingDir(dir: string): Promise<void> {
  await mkdir(dirname(dir), { recursive: true, mode: 0o700 });
  await mkdir(dir, { mode: 0o700 });
}

/** Creates a new file for writing (0600); rejects with EEXIST when anything, a link included, is at `path`. */
export const createStagedFile = (path: string): Promise<FileHandle> => open(path, 'wx', 0o600);
