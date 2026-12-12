/**
 * GitLab merge request reads for PR facts (PAN-6442, moved out of pr-facts.ts
 * to keep it under the file-size ceiling): the MR view, its approvals, and the
 * project path parsed from an MR web URL.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import type { GitLabMrApprovals, GitLabMrView } from './gitlab-mr-types.js';

const execFileAsync = promisify(execFile);

export async function readGitLabMrApprovals(projectPath: string, iid: number): Promise<GitLabMrApprovals> {
  const { stdout } = await execFileAsync(
    'glab',
    ['api', `projects/${encodeURIComponent(projectPath)}/merge_requests/${iid}/approvals`],
    { encoding: 'utf-8', timeout: 30_000, maxBuffer: 8 * 1024 * 1024 },
  );
  return JSON.parse(stdout) as GitLabMrApprovals;
}

export async function viewGitLabMr(projectPath: string, iid: number): Promise<GitLabMrView> {
  const { stdout } = await execFileAsync(
    'glab',
    ['mr', 'view', String(iid), '-R', projectPath, '-F', 'json'],
    { encoding: 'utf-8', timeout: 30_000, maxBuffer: 8 * 1024 * 1024 },
  );
  return JSON.parse(stdout) as GitLabMrView;
}

/** Derive `projectPath` (group/subgroup/repo) from a GitLab MR web URL. */
export function parseGitLabProjectPath(url: string | undefined | null): string | null {
  if (!url) return null;
  const match = url.match(/:\/\/[^/]+\/(.+?)\/-\/merge_requests\/\d+/);
  return match ? match[1] : null;
}
