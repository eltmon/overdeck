/**
 * Keeps the diagnostic logs in `<OVERDECK_HOME>/logs` under a size limit (PAN-7193).
 *
 * Rotation loses old lines, so it must never touch a record. The audit logs in
 * the same folder (`team-audit.jsonl`, `budget-audit.jsonl`) promise that no line
 * is ever removed, and read their next `seq` from the file. A `.jsonl` file is
 * therefore rotated only when {@link DIAGNOSTIC_JSONL} names it; a new one is
 * left alone until someone decides that its old lines may go.
 *
 * A file over {@link LOG_MAX_BYTES} is copied to
 * `<name>.1`, which replaces the previous copy, and is then emptied in place.
 * It is not renamed: the dashboard, the webhook client and the speech server
 * keep their log open for as long as they run, and would go on writing to the
 * renamed file. All of them open it for append, so their next line lands at
 * the start of the emptied file.
 *
 * The hooks write a line on every tool call, so they never check a size.
 */
import type { Dirent, Stats } from 'node:fs';
import { constants } from 'node:fs';
import { copyFile, open, readdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { getOverdeckHome } from '../paths.js';
import { isDeaconGloballyPaused } from '../overdeck/control-settings.js';

export const LOG_MAX_BYTES = 50 * 1024 * 1024;

/** `.jsonl` files that only help to find a fault: no code reads them back. */
const DIAGNOSTIC_JSONL: ReadonlySet<string> = new Set(['handoffs.jsonl', 'sendkeys.jsonl']);
const CHUNK_BYTES = 1024 * 1024;

const isDiagnosticLog = (name: string): boolean => name.endsWith('.log') || DIAGNOSTIC_JSONL.has(name);

export interface LogRotationOptions {
  dir?: string;
  maxBytes?: number;
  isPaused?: () => boolean;
}

/** Appends what `file` gained after its first `from` bytes to `copy`. Returns the size copied. */
async function appendRest(file: string, copy: string, from: number): Promise<number> {
  const source = await open(file, 'r');
  try {
    const target = await open(copy, 'a');
    try {
      const buffer = Buffer.alloc(CHUNK_BYTES);
      let position = from;
      for (;;) {
        const { bytesRead } = await source.read(buffer, 0, CHUNK_BYTES, position);
        if (bytesRead === 0) return position;
        await target.appendFile(buffer.subarray(0, bytesRead));
        position += bytesRead;
      }
    } finally {
      await target.close();
    }
  } finally {
    await source.close();
  }
}

async function rotate(file: string): Promise<void> {
  // A copy that fails midway must not replace the previous one.
  const partial = `${file}.1.partial`;
  try {
    await copyFile(file, partial, constants.COPYFILE_FICLONE);
    // Copying a large log takes a moment; fetch the lines written meanwhile. A line
    // written between this read and the truncate is lost.
    await appendRest(file, partial, (await stat(partial)).size);
    const handle = await open(file, 'r+');
    try {
      await rename(partial, `${file}.1`);
      await handle.truncate(0);
    } finally {
      await handle.close();
    }
  } catch (error) {
    await rm(partial, { force: true });
    throw error;
  }
}

export async function rotateLogs(options: LogRotationOptions = {}): Promise<string[]> {
  if ((options.isPaused ?? isDeaconGloballyPaused)()) return [];
  const dir = options.dir ?? join(getOverdeckHome(), 'logs');
  const maxBytes = options.maxBytes ?? LOG_MAX_BYTES;

  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }

  const actions: string[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !isDiagnosticLog(entry.name)) continue; // a symlink is not a file here
    const file = join(dir, entry.name);
    let stats: Stats;
    try {
      stats = await stat(file);
    } catch {
      continue;
    }
    if (stats.size <= maxBytes) continue;
    try {
      await rotate(file);
      actions.push(`Log rotation: moved ${Math.round(stats.size / 1024 ** 2)} MiB of ${entry.name} to ${entry.name}.1`);
    } catch (error) {
      actions.push(`Log rotation: ${entry.name} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return actions;
}
