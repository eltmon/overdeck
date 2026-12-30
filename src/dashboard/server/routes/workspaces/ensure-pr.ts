/**
 * Resolve the pull request a merge lands: reuse the open (or merged) PR for the
 * issue branch, or open one with the text of `buildPullRequestText`. Split out of
 * merge-ops.ts, which re-exports it.
 */
import { Effect } from 'effect';
import { runGh } from '../../../../lib/github-quota/run-gh.js';
import { ownRepositoryRows } from '../../../../lib/pr-head-repository.js';
import { assertTicketNotHeld } from '../../../../lib/projects/separate-tickets-hold.js';
import { resolveGitHubPullRequestRepo } from '../../../../lib/tracker-utils.js';
import { findPlan } from '../../../../lib/xbrief/io.js';
import { buildPullRequestText } from '../../../../lib/pull-request-text.js';

export async function ensurePRExists(
  issueId: string,
  /** `env` (PAN-6735): the workspace's trusted git environment, for `gh`, which runs git in `cwd`. */
  options?: { cwd?: string; branchName?: string; targetBranch?: string; issueTitle?: string; env?: NodeJS.ProcessEnv }
): Promise<{ created: boolean; prUrl?: string; error?: string }> {
  try {
    assertTicketNotHeld(issueId); // PAN-8020
    const issueLower = issueId.toLowerCase();
    const branchName = options?.branchName ?? `feature/${issueLower}`;
    const targetBranch = options?.targetBranch ?? 'main';
    const execOptions = { caller: 'merge', cwd: options?.cwd, timeout: 0, env: options?.env } as const;
    // PAN-6285: the project's own repository, the one the merge gate reads. In a
    // fork's checkout `gh` would otherwise pick the upstream repository.
    const repo = resolveGitHubPullRequestRepo(issueId);
    const repoArgs = repo ? ['--repo', `${repo.owner}/${repo.repo}`] : [];

    // Reuse an open PR for this head/base pair, or a merged PR for terminal reconciliation.
    // A closed unmerged PR must not prevent a fresh PR for new branch commits, and a
    // fork's PR on the same branch name is never this issue's.
    try {
      const { stdout } = await runGh(['pr', 'list', ...repoArgs, '--head', branchName, '--base', targetBranch, '--state', 'all', '--json', 'url,state,isCrossRepository', '--limit', '100'], execOptions);
      const pullRequests = ownRepositoryRows(JSON.parse(String(stdout)) as Array<{ url?: string; state?: string; isCrossRepository?: boolean }>);
      const existing = pullRequests.find(pr => pr.state === 'OPEN') ?? pullRequests.find(pr => pr.state === 'MERGED');
      if (existing?.url) return { created: false, prUrl: existing.url };
    } catch { /* no reusable PR */ }

    const cwd = options?.cwd ?? null;
    const { title, body: prBody } = await buildPullRequestText(issueId, {
      workspacePath: cwd, dir: cwd, targetBranch, env: options?.env, title: options?.issueTitle,
      planPath: cwd ? await Effect.runPromise(findPlan(cwd)).catch(() => null) : null,
    });

    // Write body to a temp file to avoid shell escaping issues
    const { tmpdir } = await import('os');
    const { join: pathJoin } = await import('path');
    const { writeFile: writeFileAsync, unlink: unlinkAsync } = await import('fs/promises');
    const bodyFile = pathJoin(tmpdir(), `pan-pr-body-${issueId}-${Date.now()}.md`);
    await writeFileAsync(bodyFile, prBody, 'utf-8');

    try {
      const { stdout: rawOut } = await runGh(['pr', 'create', ...repoArgs, '--head', branchName, '--base', targetBranch, '--title', title, '--body-file', bodyFile], execOptions);
      const createOut = String(rawOut);
      // gh pr create prints the PR URL as the last line of stdout
      const prUrl = createOut.trim().split('\n').pop()?.trim() || createOut.trim();
      return { created: true, prUrl };
    } catch (createErr: unknown) {
      // The lookup above can fail transiently and fall through to create. gh then
      // refuses with the existing PR's URL, which is the PR this merge wants.
      const message = createErr instanceof Error ? createErr.message : String(createErr);
      const existingUrl = /already exists:\s*(https:\/\/\S+\/pull\/\d+)/.exec(message)?.[1];
      if (existingUrl) return { created: false, prUrl: existingUrl };
      throw createErr;
    } finally {
      unlinkAsync(bodyFile).catch(() => {});
    }
  } catch (err: unknown) {
    return { created: false, error: err instanceof Error ? err.message : String(err) };
  }
}

