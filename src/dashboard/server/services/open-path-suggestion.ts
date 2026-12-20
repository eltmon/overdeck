/**
 * `pan project` command suggestion for a path outside every project (PAN-6653).
 *
 * It runs `realpath` and `stat` on the given path, and, only for a path outside
 * every project, `git rev-parse` in its folder to name the repository root. It
 * never lists a directory or reads file contents.
 */
import { realpath as fsRealpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { registeredCommonDir } from '../../../lib/git/host-git-dir.js';
import { runGit } from './explorer/git-exec.js';

export interface OutsideSuggestion {
  folder: string;
  suggestion: string;
  worktreeOf?: string;
}

export interface GitTopInfo {
  toplevel: string;
  commonDir: string;
}

/** `git rev-parse --show-toplevel --git-common-dir` in `dir`, realpath'd; null when git fails. */
export async function gitTopInfo(dir: string): Promise<GitTopInfo | null> {
  let run;
  try {
    run = await runGit(dir, ['rev-parse', '--show-toplevel', '--git-common-dir'], { timeoutMs: 5_000 });
  } catch {
    return null;
  }
  if (run.code !== 0) return null;
  const [line1, line2] = run.stdout.toString('utf8').split('\n');
  if (!line1 || !line2) return null;
  try {
    const toplevel = await fsRealpath(line1);
    const commonDir = await fsRealpath(await registeredCommonDir(resolve(dir, line2))); // pinned git names Overdeck's folder
    return { toplevel, commonDir };
  } catch {
    return null;
  }
}

export async function suggestForOutsidePath(
  dir: string,
  projects: readonly { key: string; path: string }[],
  deps: { gitTopInfo: typeof gitTopInfo; realpath: (p: string) => Promise<string> },
): Promise<OutsideSuggestion> {
  const info = await deps.gitTopInfo(dir);
  const folder = info?.toplevel ?? dir;
  if (info) {
    for (const p of [...projects].sort((a, b) => a.key.localeCompare(b.key))) {
      const projectGit = await deps.realpath(join(p.path, '.git')).catch(() => null);
      if (projectGit === info.commonDir) {
        return { folder, worktreeOf: p.key, suggestion: `pan project add-target ${p.key} --path ${folder}` };
      }
    }
  }
  return { folder, suggestion: `pan project add ${folder}` };
}
