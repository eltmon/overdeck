/**
 * Input guards for the Command Deck planning routes (PAN-5687 F-3).
 *
 * The planning routes build a workspace path from the `:issueId` URL segment.
 * `status-review` used to read git through shell strings
 * (`cd "${workspacePath}" && git …`), so an id such as `pan-1$(…)` ran a
 * command once `upload` had created that directory. Every planning route now
 * rejects an id `parseIssueId` does not accept, and git runs with argv only.
 */
import { execFile } from 'node:child_process';
import { join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';

import { GitRefusedError, hostGitEnv } from '../../../lib/git/folder-git.js';
import { parseIssueId } from '../../../lib/issue-id.js';
import { jsonResponse } from '../http-helpers.js';

const execFileAsync = promisify(execFile);

/**
 * PAN-5687 F-3: the status review's git context, read with argv-only `git`
 * calls in the workspace. The old shell strings (`cd "${workspacePath}" && …`)
 * expanded `$()` and backticks in the path, which carries the issue id from
 * the URL. Each read falls back the way the shell `||` chain did.
 */
export async function collectWorkspaceGitContext(workspacePath: string): Promise<{ gitDiff: string; gitDiffFull: string; gitLog: string; filesChanged: string }> {
  let env: NodeJS.ProcessEnv | undefined;
  try {
    env = await hostGitEnv(workspacePath);
  } catch (error) {
    if (error instanceof GitRefusedError && error.noRepository) {
      return { gitDiff: 'No git diff available\n', gitDiffFull: '\n', gitLog: 'No git log available\n', filesChanged: 'No files changed\n' };
    }
    // Unknown, not unchanged: the review must not read a refusal as "no files changed".
    const unknown = `Unknown: ${(error as Error).message}\n`;
    return { gitDiff: unknown, gitDiffFull: unknown, gitLog: unknown, filesChanged: unknown };
  }
  const git = async (args: string[], options: { timeout?: number; maxBuffer?: number } = {}): Promise<string | null> => {
    try {
      const { stdout } = await execFileAsync('git', args, { cwd: workspacePath, env, encoding: 'utf-8', timeout: options.timeout ?? 10000, maxBuffer: options.maxBuffer ?? 1024 * 1024 });
      return stdout;
    } catch { return null; }
  };
  const firstOf = async (fallback: string, options: { timeout?: number; maxBuffer?: number }, ...attempts: string[][]): Promise<string> => {
    for (const args of attempts) {
      const out = await git(args, options);
      if (out !== null) return out;
    }
    return fallback;
  };
  const big = { timeout: 15000, maxBuffer: 2 * 1024 * 1024 };
  const [gitDiff, gitDiffFull, gitLog, filesChanged] = await Promise.all([
    firstOf('No git diff available\n', {}, ['diff', '--ignore-submodules=dirty', '--stat', 'main'], ['diff', '--ignore-submodules=dirty', '--stat', 'HEAD~5']),
    firstOf('\n', big, ['diff', '--ignore-submodules=dirty', 'main'], ['diff', '--ignore-submodules=dirty', 'HEAD~5']),
    firstOf('No git log available\n', {}, ['log', '--oneline', '-20']),
    firstOf('No files changed\n', {}, ['diff', '--ignore-submodules=dirty', '--name-only', 'main'], ['diff', '--ignore-submodules=dirty', '--name-only', 'HEAD~5']),
  ]);
  return { gitDiff, gitDiffFull, gitLog, filesChanged };
}

/** PAN-5687 F-3: a 400 for a planning route whose `:issueId` is not a plain issue id (it reaches a workspace path). */
export function invalidPlanningIssueId(issueId: string) {
  return parseIssueId(issueId) ? null : jsonResponse({ error: 'Invalid issue ID' }, { status: 400 });
}

/**
 * PAN-5704: the status review's "generating with" log line. It names the
 * provider and the env vars it sets, never their values: the old line
 * printed `ANTHROPIC_AUTH_TOKEN="<key>"` (and `KIMI_API_KEY` for kimi) into
 * dashboard.log.
 */
export function statusReviewLogLine(
  issueId: string,
  providerName: string,
  providerEnv: Readonly<Record<string, string>>,
  cliCmd: string,
  modelFlag: string,
): string {
  const names = Object.keys(providerEnv);
  const env = names.length > 0 ? ` env=[${names.join(', ')}] (values redacted)` : '';
  return `[status-review] ${issueId}: generating with provider=${providerName}${env}: ${cliCmd}${modelFlag}`;
}

/**
 * PAN-5687: `parent/name` when it resolves to a path strictly inside `parent`, else null. Defense
 * in depth behind the route's id check, for paths built from request input.
 */
export function containedChildPath(parent: string, name: string): string | null {
  const child = join(parent, name);
  return resolve(child).startsWith(resolve(parent) + sep) ? child : null;
}

/** Throws `message`; for `?? fail(...)` on a value that must exist. */
export function fail(message: string): never {
  throw new Error(message);
}
