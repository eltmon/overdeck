/**
 * Unpushed commits before delegating to another machine (PAN-4651 FR-2,
 * D-4651-7; epic D-11). The other machine starts from its own view of
 * `origin`, so commits that exist only here would be missing there.
 *
 * Counts `git rev-list --count @{u}..HEAD` in the parent's working directory.
 * More than zero refuses with the exact re-run choices, unless `--push-first`
 * (runs `git push` and proceeds only on exit 0) or `--ignore-unpushed`. A
 * configured branch whose remote ref is unborn falls back to commits absent
 * from origin. A truly unconfigured branch counts as zero, with a one-line
 * note. Every git call is an async `execFile` with a timeout.
 */
import { execFile as nodeExecFile } from 'node:child_process';

import { hostGitEnv } from '../../lib/git/folder-git.js';

export type GitRunner = (args: readonly string[], cwd: string, timeoutMs: number) => Promise<{ stdout: string }>;

interface GitProcessError extends Error {
  code?: number | string;
}

function isMissingConfigValue(error: unknown): boolean {
  return (error as GitProcessError | undefined)?.code === 1;
}

async function readConfigValue(
  git: GitRunner,
  cwd: string,
  key: string,
): Promise<string> {
  try {
    return (await git(['config', '--get-all', key], cwd, 10_000)).stdout.trim();
  } catch (error) {
    if (isMissingConfigValue(error)) return '';
    throw error;
  }
}

export const runGit: GitRunner = async (args, cwd, timeoutMs) => {
  const env = await hostGitEnv(cwd);
  return new Promise((resolve, reject) => {
    nodeExecFile('git', [...args], { cwd, env, timeout: timeoutMs, windowsHide: true }, (error, stdout) => {
      if (error) reject(Object.assign(error, { stdout: String(stdout ?? '') }));
      else resolve({ stdout: String(stdout) });
    });
  });
};

export interface PushCheckOptions {
  /** The machine the work will start on, for the message. */
  label: string;
  pushFirst?: boolean;
  ignoreUnpushed?: boolean;
  /** Push nothing: with `pushFirst`, the note says what a start would push (PAN-8202). */
  dryRun?: boolean;
}

export type PushCheckResult = { ok: true; note: string | null } | { ok: false; message: string };

export async function checkUnpushedCommits(cwd: string, options: PushCheckOptions, git: GitRunner = runGit): Promise<PushCheckResult> {
  if (options.ignoreUnpushed) return { ok: true, note: null };
  let count: number;
  let branch: string | null = null;
  try {
    count = Number.parseInt((await git(['rev-list', '--count', '@{u}..HEAD'], cwd, 10_000)).stdout.trim(), 10) || 0;
  } catch {
    try {
      branch = (await git(['branch', '--show-current'], cwd, 10_000)).stdout.trim();
      if (!branch) {
        return { ok: true, note: `This branch has no upstream; ${options.label} starts from origin's default branch state.` };
      }
      const remote = await readConfigValue(git, cwd, `branch.${branch}.remote`);
      const merge = await readConfigValue(git, cwd, `branch.${branch}.merge`);
      if (!remote || !merge) {
        return { ok: true, note: `This branch has no upstream; ${options.label} starts from origin's default branch state.` };
      }
      count = Number.parseInt(
        (await git(['rev-list', '--count', 'HEAD', '--not', '--remotes=origin'], cwd, 10_000)).stdout.trim(),
        10,
      ) || 0;
    } catch (error) {
      return {
        ok: false,
        message: `Could not check commits absent from origin, so nothing was started on ${options.label}: ${(error as Error).message.split('\n')[0]}. Re-run with --ignore-unpushed to bypass this check.`,
      };
    }
  }
  if (count === 0) return { ok: true, note: null };
  branch ??= (await git(['rev-parse', '--abbrev-ref', 'HEAD'], cwd, 10_000).catch(() => ({ stdout: 'HEAD' }))).stdout.trim() || 'HEAD';
  if (options.pushFirst && options.dryRun) {
    return { ok: true, note: `Would first push ${count} commit${count === 1 ? '' : 's'} on ${branch}.` };
  }
  if (options.pushFirst) {
    try {
      await git(['push'], cwd, 120_000);
      return { ok: true, note: `Pushed ${count} commit${count === 1 ? '' : 's'} on ${branch}.` };
    } catch (error) {
      return { ok: false, message: `git push failed, so nothing was started on ${options.label}: ${(error as Error).message.split('\n')[0]}` };
    }
  }
  const commits = count === 1 ? '1 commit' : `${count} commits`;
  return {
    ok: false,
    message: `${commits} on ${branch} ${count === 1 ? 'is' : 'are'} not pushed; ${options.label} starts from origin. Re-run with --push-first to push them, or --ignore-unpushed.`,
  };
}
