/**
 * GitLab merge request reads for PR facts (PAN-6442, moved out of pr-facts.ts
 * to keep it under the file-size ceiling): the MR view, its approvals, and the
 * project path parsed from an MR web URL. Each read asks the direct GitLab
 * client first (PAN-6442 FR-18) and runs glab only when it is not used.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { tryGitLabSlugApi } from '../overdeck/gitlab-http-client.js';
import type { GitLabMrApprovals, GitLabMrView } from './gitlab-mr-types.js';

const execFileAsync = promisify(execFile);

export async function readGitLabMrApprovals(projectPath: string, iid: number): Promise<GitLabMrApprovals> {
  const direct = await tryGitLabSlugApi<GitLabMrApprovals>(projectPath, (p) => `projects/${p}/merge_requests/${iid}/approvals`);
  if (direct.used) return direct.data;
  const { stdout } = await execFileAsync(
    'glab',
    ['api', `projects/${encodeURIComponent(projectPath)}/merge_requests/${iid}/approvals`],
    { encoding: 'utf-8', timeout: 30_000, maxBuffer: 8 * 1024 * 1024 },
  );
  return JSON.parse(stdout) as GitLabMrApprovals;
}

/** The REST single-MR response carries every GitLabMrView field that `glab mr view -F json` does. */
export async function viewGitLabMr(projectPath: string, iid: number): Promise<GitLabMrView> {
  const direct = await tryGitLabSlugApi<GitLabMrView>(projectPath, (p) => `projects/${p}/merge_requests/${iid}`);
  if (direct.used) return direct.data;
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
