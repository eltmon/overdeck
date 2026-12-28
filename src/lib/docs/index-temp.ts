/**
 * PAN-7770: `buildDocsIndex` builds in a file of its own and moves it to its place at the end. A build that is killed leaves the
 * file. The next build removes it, and it does not keep the folder of a closed ticket.
 */
import { readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';

export const INDEX_TEMP_DIR = '.pan-docs-index-tmp';
const NAME = /^docs-index\.(\d+)\.\d+\.tmp\.sqlite(?:-(?:wal|shm|journal))?$/;
const DAY_MS = 24 * 60 * 60_000;

/** The file that this process builds in. */
export function newIndexTempName(): string {
  return `docs-index.${process.pid}.${Date.now()}.tmp.sqlite`;
}

function isDead(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

/** Removes the files of builds whose process is dead. A process id that was given out again keeps its file. */
export async function removeDeadIndexTemps(dir: string): Promise<void> {
  const names = await readdir(dir).catch((): string[] => []);
  await Promise.all(names.map(async (name) => {
    const pid = NAME.exec(name)?.[1];
    if (pid && isDead(Number(pid))) await rm(join(dir, name), { force: true });
  }));
}

/** Whether `path`, relative to the checkout at `root`, is such a file and was not changed for a day. */
export async function isOldIndexTemp(root: string, path: string): Promise<boolean> {
  const [dir, name, ...more] = path.split('/');
  if (dir !== INDEX_TEMP_DIR || more.length > 0 || !NAME.test(name ?? '')) return false;
  const changedAt = await stat(join(root, path)).then(({ mtimeMs }) => mtimeMs, () => null);
  return changedAt !== null && Date.now() - changedAt > DAY_MS;
}
