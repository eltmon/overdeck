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
import { gitRemoteHost } from '../network/git-network.js';

export interface PlanPushStop {
  /** For the operator: the end of a sentence with "because", without git terms. Null when only the details say it. */
  readonly why: string | null;
  /** The message with commits and file names. */
  readonly details: string;
}

/** What the operator calls the place that a remote's URL leads to. */
export function placeOfRemote(url: string): string {
  const host = gitRemoteHost(url) ?? '';
  return host === 'github.com' ? 'GitHub' : /(^|\.)gitlab\./.test(host) ? 'GitLab' : 'the shared repository';
}

async function stoppedFile(planHome: string): Promise<string | null> {
  const dirs = await readGitDirs(planHome);
  return dirs ? join(dirs.gitDir, 'overdeck', 'plan-push-stopped.json') : null;
}

/** Best effort: it never fails the push. `null` says that nothing stopped it. */
export async function rememberPlanPushStop(planHome: string, stop: PlanPushStop | null): Promise<void> {
  try {
    const file = await stoppedFile(planHome);
    if (!file) return;
    if (stop === null) {
      await rm(file, { force: true });
      return;
    }
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(stop), 'utf8');
  } catch (cause) {
    console.warn(`[plan-artifacts] could not keep the result of the push: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
}

export async function readPlanPushStop(planHome: string): Promise<PlanPushStop | null> {
  try {
    const file = await stoppedFile(planHome);
    const stop = file ? JSON.parse(await readFile(file, 'utf8')) as Partial<PlanPushStop> | null : null;
    return typeof stop?.details === 'string' ? { why: typeof stop.why === 'string' ? stop.why : null, details: stop.details } : null;
  } catch {
    return null;
  }
}
