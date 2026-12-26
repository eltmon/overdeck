/**
 * PAN-7390: which contract checks passed on the tree a repository is at, so `pan done` does not run them again
 * when an agent or an earlier `pan done` already did.
 *
 * The record is `<repository root>/.overdeck/passed-checks.json`, for one tree and merge base at a time. It is
 * advisory: an agent can write it, and it only skips a local check that `--force` skips too. The verification
 * gate and CI never read it. Whenever something is unclear nothing is recorded or used, and the check runs.
 *
 * Node built-ins only: `scripts/test-related.mjs` loads this file through `tsx`.
 */
import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, open, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const RECORD = '.overdeck/passed-checks.json';

/** What a check's result depends on. `related-tests` picks its tests from the merge base. */
export interface CheckState {
  /** The tree of `HEAD`. */
  readonly tree: string;
  /** The merge base of `HEAD` and the target. */
  readonly base: string;
}

interface PassedChecksRecord extends CheckState {
  /** Command to the ISO time it passed at. */
  readonly passed: Readonly<Record<string, string>>;
}

/** The state of the repository at `dir`; null when git fails or the work tree is not exactly `HEAD`. */
export async function readCheckState(dir: string, baseRef: string, env?: NodeJS.ProcessEnv): Promise<CheckState | null> {
  const git = async (...args: string[]) =>
    (await execFileAsync('git', args, { cwd: dir, encoding: 'utf8', timeout: 60_000, ...(env ? { env } : {}) })).stdout.trim();
  try {
    const tree = await git('rev-parse', '--verify', 'HEAD^{tree}');
    const base = await git('merge-base', baseRef, 'HEAD');
    const changes = await git('status', '--porcelain', '-uall', '--ignore-submodules=dirty', '--', '.', `:(exclude)${RECORD}`);
    return changes === '' ? { tree, base } : null;
  } catch {
    return null;
  }
}

/** The commands that passed in `state`, each with its time. Empty when the record is for another state or unreadable. */
export async function readPassedChecks(dir: string, state: CheckState): Promise<Readonly<Record<string, string>>> {
  try {
    // `pan done` reads this outside the agent's sandbox: follow no link, and do not wait on a pipe.
    if (!(await lstat(join(dir, '.overdeck'))).isDirectory()) return {};
    const file = await open(join(dir, RECORD), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!(await file.stat()).isFile()) return {};
      const record = JSON.parse(await file.readFile('utf8')) as PassedChecksRecord;
      if (record.tree !== state.tree || record.base !== state.base) return {};
      // The time is printed, so only a real one counts.
      return Object.fromEntries(Object.entries(record.passed).map(([command, time]) => [command, new Date(time).toISOString()]));
    } finally {
      await file.close();
    }
  } catch {
    return {};
  }
}

/**
 * Record that `commands` passed. `before` is the state read before they ran: nothing is recorded when the
 * repository is in another state by now, because the checks then saw a mix of trees.
 */
export async function recordPassedChecks(
  dir: string,
  baseRef: string,
  before: CheckState,
  commands: readonly string[],
  env?: NodeJS.ProcessEnv,
): Promise<void> {
  if (commands.length === 0) return;
  const now = await readCheckState(dir, baseRef, env);
  if (now?.tree !== before.tree || now.base !== before.base) return;
  const path = join(dir, RECORD);
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    // An agent could make `.overdeck` a link to a folder it cannot write itself.
    if (!(await lstat(join(dir, '.overdeck'))).isDirectory()) return;
    const time = new Date().toISOString();
    const passed = { ...await readPassedChecks(dir, now), ...Object.fromEntries(commands.map((command) => [command, time])) };
    await writeFile(temporary, `${JSON.stringify({ ...now, passed } satisfies PassedChecksRecord, null, 2)}\n`, { flag: 'wx' });
    try {
      await rename(temporary, path);
    } catch {
      await rm(temporary, { force: true });
    }
  } catch {
    // Not recorded: the check runs again next time.
  }
}
