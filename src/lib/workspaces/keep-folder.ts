/**
 * PAN-7991: the mark that keeps a work folder on purpose, `<workspace>/.overdeck/keep-folder.json`. `workLostByRemoval`
 * reads it, so no automatic removal takes the folder. `pan workspace pin` is about containers only.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const keepPath = (folder: string): string => join(folder, '.overdeck', 'keep-folder.json');

/** Null without a mark. A mark that cannot be read still keeps the folder; then `keptAt` is null. */
export function readFolderKeep(folder: string): { keptAt: string | null } | null {
  if (!existsSync(keepPath(folder))) return null;
  try {
    const { keptAt } = JSON.parse(readFileSync(keepPath(folder), 'utf-8')) as { keptAt?: unknown };
    return { keptAt: typeof keptAt === 'string' ? keptAt : null };
  } catch {
    return { keptAt: null };
  }
}

/** Creates `<folder>/.overdeck/` if needed, never the folder itself. */
export function writeFolderKeep(folder: string, now: Date): void {
  if (!existsSync(folder)) throw new Error(`workspace not found: ${folder}`);
  mkdirSync(join(folder, '.overdeck'), { recursive: true });
  writeFileSync(keepPath(folder), `${JSON.stringify({ keptAt: now.toISOString() })}\n`);
}

/** Removes the mark; true when there was one. */
export function removeFolderKeep(folder: string): boolean {
  if (!readFolderKeep(folder)) return false;
  rmSync(keepPath(folder), { force: true });
  return true;
}
