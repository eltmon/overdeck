/**
 * Why the last push of planning files stopped (PAN-7324).
 *
 * `pushPlanArtifacts` runs in a CLI process as often as in the dashboard, and git keeps no trace of a push that did not
 * happen. So the reason lies in one small file in the checkout's git directory, until a later push goes through. "Needs you"
 * shows it beside a drift. Nothing decides by it.
 */
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { readGitDirs } from '../git/git-dir-fs.js';

async function stoppedFile(planHome: string): Promise<string | null> {
  const dirs = await readGitDirs(planHome);
  return dirs ? join(dirs.gitDir, 'overdeck', 'plan-push-stopped.txt') : null;
}

/** Best effort: it never fails the push. `null` says that nothing stopped it. */
export async function rememberPlanPushStop(planHome: string, reason: string | null): Promise<void> {
  try {
    const file = await stoppedFile(planHome);
    if (!file) return;
    if (reason === null) {
      await rm(file, { force: true });
      return;
    }
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, reason, 'utf8');
  } catch (cause) {
    console.warn(`[plan-artifacts] could not keep the result of the push: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
}

export async function readPlanPushStop(planHome: string): Promise<string | null> {
  try {
    const file = await stoppedFile(planHome);
    return file ? (await readFile(file, 'utf8')).trim() || null : null;
  } catch {
    return null;
  }
}
