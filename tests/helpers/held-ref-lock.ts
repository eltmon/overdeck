/** PAN-7775: holds the lock of a ref as another git does that runs in the same clone, and lets it go after `ms`. */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** `gitDir` is the common one, which all worktrees of the clone share. Resolves when the lock is gone. */
export function holdRefLock(gitDir: string, ref: string, ms: number): Promise<void> {
  const lock = join(gitDir, `${ref}.lock`);
  mkdirSync(dirname(lock), { recursive: true });
  writeFileSync(lock, '');
  return new Promise((released) => {
    setTimeout(() => {
      rmSync(lock, { force: true });
      released();
    }, ms);
  });
}
