/**
 * The file beside the cost archive that keeps what was counted twice (PAN-7841, double-count-correction.ts).
 *
 * The correction overwrites lines in place with spaces, which changes neither the inode nor the size of the archive. So a reader that
 * keeps sums of what it has read takes this mark BEFORE it reads and begins again when it changes: the file gets its last
 * line after the last change of the archive.
 */
import { stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export function doubleCountedPath(archivePath: string): string {
  return join(dirname(archivePath), 'double-counted.jsonl');
}

/** Empty when nothing was taken out, or when it is back. */
export async function doubleCountedMark(archivePath: string): Promise<string> {
  const info = await stat(doubleCountedPath(archivePath)).catch(() => null);
  return info === null ? '' : `${info.size}:${info.mtimeMs}`;
}

/** The size in a mark. The file only grows until a person puts everything back, so a greater one is a later one. */
export const markedSize = (mark: string): number => Number(mark.split(':')[0]);
