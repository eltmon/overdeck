/**
 * PAN-6006: the content hash of each file Overdeck writes into a workspace
 * root at setup (the rendered `.env`, the agent template's rendered targets
 * and its `copy_dirs` files), kept in `.overdeck/written-files.json`.
 *
 * The closed-issue reaper force-removes the folder. It treats these files as
 * regenerable only while their content still has the recorded hash; an edited
 * one is work and keeps the workspace (`overdeck-written-paths.ts`). The
 * `.claude/.overdeck-manifest.json` of the skills sync does the same for the
 * files it places, but its keys are relative to `.claude/` and the sync prunes
 * it, so these files have a record of their own.
 *
 * A workspace set up before PAN-6006 has no record. Nothing can tell whether
 * its files were edited, so the reaper keeps the path rule for it.
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/** The record, relative to the workspace root (a `RUNTIME_FILES` name in `overdeck-runtime-files.ts`). */
export const WRITTEN_FILES_RECORD = '.overdeck/written-files.json';

/** Path (relative to the workspace root, `/`-separated) to `sha256:<hex>`. */
export type WrittenFiles = Record<string, string>;

/** `sha256:<hex>` of the file at `path`, or null when it cannot be read. */
export async function fileHash(path: string): Promise<string | null> {
  try {
    return `sha256:${createHash('sha256').update(await readFile(path)).digest('hex')}`;
  } catch {
    return null;
  }
}

async function writeRecord(workspacePath: string, files: WrittenFiles): Promise<void> {
  const recordPath = join(workspacePath, WRITTEN_FILES_RECORD);
  await mkdir(dirname(recordPath), { recursive: true });
  await writeFile(recordPath, `${JSON.stringify({ version: 1, files }, null, 2)}\n`, 'utf-8');
}

/**
 * The workspace's record, or null when it has none (set up before PAN-6006).
 * Throws when the record exists and cannot be read as one.
 */
export async function readWrittenFilesRecord(workspacePath: string): Promise<WrittenFiles | null> {
  let raw: string;
  try {
    raw = await readFile(join(workspacePath, WRITTEN_FILES_RECORD), 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  const parsed = JSON.parse(raw) as { version?: unknown; files?: unknown };
  if (parsed.version !== 1 || !parsed.files || typeof parsed.files !== 'object' || Array.isArray(parsed.files)) {
    throw new Error(`${WRITTEN_FILES_RECORD} is not a written-files record`);
  }
  const files: WrittenFiles = {};
  for (const [path, hash] of Object.entries(parsed.files)) {
    if (typeof hash === 'string') files[path] = hash;
  }
  return files;
}

/**
 * Replace the workspace's record with the current hash of each of `paths`
 * that exists. Setup calls it after it has written them all.
 */
export async function recordWrittenFiles(workspacePath: string, paths: readonly string[]): Promise<void> {
  const files: WrittenFiles = {};
  for (const path of paths) {
    const hash = await fileHash(join(workspacePath, path));
    if (hash !== null) files[path] = hash;
  }
  await writeRecord(workspacePath, files);
}

/**
 * Record the current hash of `paths` after Overdeck rewrote them in a
 * workspace that already has a record. A workspace without one keeps the path
 * rule, so no record is started for it here: one that named only these paths
 * would turn every other file setup wrote into work.
 */
export async function refreshRecordedFiles(workspacePath: string, paths: readonly string[]): Promise<void> {
  const files = await readWrittenFilesRecord(workspacePath);
  if (files === null) return;
  for (const path of paths) {
    const hash = await fileHash(join(workspacePath, path));
    if (hash === null) delete files[path];
    else files[path] = hash;
  }
  await writeRecord(workspacePath, files);
}
