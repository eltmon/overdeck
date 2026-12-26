import { readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';

const DAY_MS = 24 * 60 * 60_000;

/** Whether a process has `path` in its environment, as the workers of a test run do. False where /proc is missing. */
function isUsed(path: string): boolean {
  try {
    return readdirSync('/proc').filter((pid) => /^\d+$/.test(pid)).some((pid) => {
      try { return readFileSync(`/proc/${pid}/environ`, 'utf8').includes(path); } catch { return false; }
    });
  } catch { return false; }
}

/** PAN-7192: remove the `pt-` folders of test runs that were killed: this user's, untouched for a day and unused. */
export function removeAbandonedTestRoots(tmp: string, now = Date.now()): void {
  for (const name of readdirSync(tmp).filter((entry) => /^pt-[A-Za-z0-9]{6}$/.test(entry))) {
    const path = join(tmp, name);
    try {
      const info = statSync(path);
      if (!info.isDirectory() || info.uid !== process.getuid?.() || now - info.mtimeMs < DAY_MS || isUsed(path)) continue;
      rmSync(path, { recursive: true, force: true });
    } catch { /* another run removed it, or it is not ours to remove */ }
  }
}
