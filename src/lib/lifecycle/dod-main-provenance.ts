/**
 * PAN-6591: later-green provenance for DoD row 6. A candidate on origin/main's
 * first-parent line was main's tip, so its CI tested main. A candidate reached
 * only through a merge's second parent counts only when GitHub Actions ran a
 * push build of it on main; a PR or uat/** run never tested main.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { runGh, type GhExecFn } from '../github-quota/run-gh.js';
import { codeRepositoryFor } from './code-repository.js';
import type { LifecycleContext } from './types.js';

const execFileAsync = promisify(execFile);

/** Number of `push` workflow runs on `main` for `sha` (GitHub Actions API `total_count`). */
export async function countMainPushRuns(owner: string, repo: string, sha: string, exec?: GhExecFn): Promise<number> {
  const { stdout } = await runGh(
    ['api', `repos/${owner}/${repo}/actions/runs?head_sha=${encodeURIComponent(sha)}&branch=main&event=push&per_page=1`,
      '-H', 'Accept: application/vnd.github+json'],
    { caller: 'lifecycle', timeout: 15000, maxBuffer: 8 * 1024 * 1024, exec },
  );
  const payload = JSON.parse(stdout) as { total_count?: number };
  return payload.total_count ?? 0;
}

export interface MainProvenanceDeps {
  readFirstParentCommits: (ctx: LifecycleContext, mergeCommit: string) => Promise<string[]>;
  countMainPushRuns: (ctx: LifecycleContext, sha: string) => Promise<number>;
}

export const defaultMainProvenanceDeps: MainProvenanceDeps = {
  readFirstParentCommits: async (ctx, mergeCommit) => {
    const { stdout } = await execFileAsync('git', ['rev-list', '--first-parent', `${mergeCommit}..origin/main`],
      { cwd: ctx.projectPath, encoding: 'utf-8', timeout: 10000, maxBuffer: 8 * 1024 * 1024 });
    return stdout.split('\n').map(line => line.trim()).filter(Boolean);
  },
  countMainPushRuns: async (ctx, sha) => {
    const code = codeRepositoryFor(ctx);
    return code ? countMainPushRuns(code.owner, code.repo, sha) : 0;
  },
};

export async function confirmMainPushProvenance(
  ctx: LifecycleContext,
  mergeCommit: string,
  sha: string,
  deps: MainProvenanceDeps = defaultMainProvenanceDeps,
): Promise<boolean> {
  if ((await deps.readFirstParentCommits(ctx, mergeCommit)).includes(sha)) return true;
  return (await deps.countMainPushRuns(ctx, sha)) > 0;
}
