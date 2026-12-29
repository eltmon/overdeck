/**
 * PAN-7858: the `outside:<folder>` root of an outside file that a person allowed. Only the file read
 * (`explorerReadFile`) and the download route come here. `resolveExplorerRoot` does not know the
 * root, so listing, search, git, watching, writing and uploading refuse it with ROOT_NOT_FOUND.
 */
import type { FileHandle } from 'node:fs/promises';

import type { ExplorerReadFileResult } from '@overdeck/contracts';

import { OutsideFileError, openOutsideFile, outsidePath } from '../outside-files.js';
import { explorerError } from './errors.js';
import { readOpenFile } from './read.js';

export function isOutsideRoot(rootId: string): boolean {
  return rootId.startsWith('outside:');
}

/** Opens one file of an `outside:` root. The caller closes the handle. */
export async function openOutsideRootFile(rootId: string, name: string): Promise<{ handle: FileHandle; realPath: string }> {
  const path = outsidePath(rootId, name);
  if (path === null) throw explorerError('PATH_OUTSIDE_ROOT', `${JSON.stringify(name)} is not a file name in ${JSON.stringify(rootId)}`);
  try {
    return await openOutsideFile(path);
  } catch (error) {
    if (!(error instanceof OutsideFileError)) throw error;
    throw explorerError(error.reason === 'not-allowed' ? 'OUTSIDE_NOT_ALLOWED' : 'NOT_FOUND', error.message);
  }
}

export async function readOutsideFile(
  rootId: string,
  name: string,
  opts: { ref?: string } = {},
): Promise<ExplorerReadFileResult> {
  if (opts.ref !== undefined) throw explorerError('INVALID_TARGET', 'A file outside of your projects has no committed version');
  const { handle, realPath } = await openOutsideRootFile(rootId, name);
  try {
    return await readOpenFile(handle, realPath, { rel: name, writable: false });
  } finally {
    await handle.close();
  }
}
