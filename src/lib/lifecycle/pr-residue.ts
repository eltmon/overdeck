/**
 * Residue disposition (PAN-3396): close stale convention PRs/MRs for
 * tracker-closed issues with no landing evidence, via `pan close --residue`.
 * Pure git-remote/gh/glab CLI operations — no state-layer dependency.
 * PAN-3917: recreated here (was lifecycle/residue.ts) since that path is on
 * the Appendix A.5 delete list even though this file's own content never
 * touched the record plane.
 */

import { execFile } from 'child_process';
import { promisify } from 'util';
import type { StepResult } from './types.js';
import { runGh } from '../github-quota/run-gh.js';
import { ownProjectMergeRequests, ownRepositoryRows } from '../pr-head-repository.js';
import { gitLabCall } from '../gitlab-quota/gate.js';

const execFileAsync = promisify(execFile);

/** PAN-5824: close-out's GitLab calls yield to merges and verdicts. */
function glabResidue(args: string[]): Promise<{ stdout: string }> {
  return gitLabCall({ op: args.slice(0, 2).join(' '), fallbackCaller: 'close-out' }, () =>
    execFileAsync('glab', args, { encoding: 'utf-8', timeout: 15_000 }));
}

/**
 * Extract GitHub owner/repo from a repository checkout path.
 * Reads the git remote URL to resolve forge coordinates.
 */
export async function extractGitHubCoordinates(repoPath: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('git', [
      '-C', repoPath,
      'remote', 'get-url', 'origin',
    ], { encoding: 'utf-8', timeout: 5_000 });

    const remoteUrl = stdout.trim();
    const match = remoteUrl.match(/github\.com[:/]([^/]+)\/(.+?)(\.git)?$/);
    if (match) {
      const owner = match[1];
      const repo = match[2];
      return `${owner}/${repo}`;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Extract GitLab project path from a repository checkout path.
 * Reads the git remote URL to resolve forge coordinates.
 */
export async function extractGitLabProject(repoPath: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('git', [
      '-C', repoPath,
      'remote', 'get-url', 'origin',
    ], { encoding: 'utf-8', timeout: 5_000 });

    const remoteUrl = stdout.trim();
    const match = remoteUrl.match(/gitlab\.com[:/](.+?)(\.git)?$/);
    if (match) {
      return match[1];
    }
    return null;
  } catch {
    return null;
  }
}

export interface CloseResidueConventionPrsContext {
  issueId: string;
  projectPath: string;
  github?: { repos: string[] };  // owner/repo paths for GitHub
  gitlab?: { projects: string[] };  // GitLab project paths
}

export async function closeResidueConventionPrs(
  ctx: CloseResidueConventionPrsContext,
): Promise<StepResult> {
  const evidence: string[] = [];
  const fatalErrors: string[] = [];
  const issueIdLower = ctx.issueId.toLowerCase();
  const possibleHeads = [`feature/${issueIdLower}`, `strike/${issueIdLower}`];

  // GitHub PR close — handle all configured repositories
  if (ctx.github?.repos) {
    for (const githubRepo of ctx.github.repos) {
      for (const head of possibleHeads) {
        try {
          const { stdout } = await runGh([
            'pr', 'list',
            '--repo', githubRepo,
            '--head', head,
            '--state', 'open',
            '--json', 'number,isCrossRepository',
            '--limit', '100',
          ], { caller: 'lifecycle', timeout: 15_000 });

          // PAN-6285: never close a stranger's PR that reuses the branch name.
          const prs = ownRepositoryRows(JSON.parse(stdout) as Array<{ number: number; isCrossRepository?: boolean }>);
          if (prs.length === 0) {
            evidence.push(`No open GitHub PRs found on ${githubRepo}/${head}`);
          }
          for (const pr of prs) {
            try {
              await runGh([
                'pr', 'close',
                `${pr.number}`,
                '--repo', githubRepo,
                '--comment', 'Closing stale residue PR with no merge claim — issue closed out without merge landing.',
              ], { caller: 'lifecycle', timeout: 15_000 });
              evidence.push(`Closed GitHub PR #${pr.number} on ${githubRepo}/${head}`);
            } catch (err) {
              fatalErrors.push(`GitHub PR #${pr.number} close failed on ${githubRepo}: ${err instanceof Error ? err.message : String(err)}`);
            }
          }
        } catch (err) {
          fatalErrors.push(`GitHub PR lookup for ${githubRepo}/${head} failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
  }

  // GitLab MR close — write note BEFORE closing to ensure auditability on retry
  if (ctx.gitlab?.projects) {
    for (const glProject of ctx.gitlab.projects) {
      for (const head of possibleHeads) {
        try {
          const { stdout } = await glabResidue([
            'mr', 'list',
            '--repo', glProject,
            '--source-branch', head,
            '--state', 'opened',
            '--output', 'json',
          ]);

          const mrs = ownProjectMergeRequests(JSON.parse(stdout) as Array<{ iid: number; source_project_id?: number | null; target_project_id?: number | null }>);
          if (mrs.length === 0) {
            evidence.push(`No open GitLab MRs found on ${glProject}/${head}`);
          }
          for (const mr of mrs) {
            try {
              // Write the audit note BEFORE closing to ensure it's recorded
              await glabResidue([
                'mr', 'note',
                '--repo', glProject,
                String(mr.iid),
                '--message', 'Closing stale residue MR with no merge claim — issue closed out without merge landing.',
              ]);

              // Now close the MR
              await glabResidue([
                'mr', 'close',
                '--repo', glProject,
                String(mr.iid),
              ]);

              evidence.push(`Closed GitLab MR !${mr.iid} on ${glProject}/${head}`);
            } catch (err) {
              fatalErrors.push(`GitLab MR !${mr.iid} operation failed on ${glProject}: ${err instanceof Error ? err.message : String(err)}`);
            }
          }
        } catch (err) {
          fatalErrors.push(`GitLab MR lookup for ${glProject}/${head} failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
  }

  // Fail on any repository/operation errors — even if some PRs/MRs closed
  if (fatalErrors.length > 0) {
    return {
      step: 'Close stale convention PRs/MRs',
      success: false,
      skipped: false,
      error: `Failed to list/close convention PRs/MRs: ${fatalErrors.join('; ')}`,
      details: evidence.length > 0 ? [`Partial progress before failure: ${evidence.join('; ')}`] : undefined,
    };
  }

  if (evidence.length === 0) {
    return {
      step: 'Close stale convention PRs/MRs',
      success: true,
      skipped: true,
      details: ['No open convention PRs/MRs found on any configured repository'],
    };
  }

  return {
    step: 'Close stale convention PRs/MRs',
    success: true,
    skipped: false,
    details: evidence,
  };
}
