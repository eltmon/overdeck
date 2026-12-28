import { cpSync, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';

/**
 * What other build steps put into `dist` (PAN-7828). `build:cli` empties `dist`, and it also runs alone: `npm test`
 * starts with it. So it moves these aside first and back afterwards. A step that writes its own folder belongs here.
 */
export const KEPT = ['dashboard', 'okf-viewer', 'hooks'];

function move(from, to) {
  try {
    renameSync(from, to);
  } catch (error) {
    if (error?.code !== 'EXDEV') throw error;
    cpSync(from, to, { recursive: true });
    rmSync(from, { recursive: true, force: true });
  }
}

/** Moves what is there from `dist` to `shelf`. When one cannot be moved, the others go back. */
export function setAside(dist, shelf) {
  try {
    for (const name of KEPT) {
      if (!existsSync(join(dist, name))) continue;
      mkdirSync(shelf, { recursive: true });
      move(join(dist, name), join(shelf, name));
    }
  } catch (error) {
    putBack(dist, shelf);
    throw error;
  }
}

/** Moves everything from `shelf` back to `dist`, over what the build may have put there. */
export function putBack(dist, shelf) {
  for (const name of KEPT) {
    if (!existsSync(join(shelf, name))) continue;
    mkdirSync(dist, { recursive: true });
    rmSync(join(dist, name), { recursive: true, force: true });
    move(join(shelf, name), join(dist, name));
  }
}
