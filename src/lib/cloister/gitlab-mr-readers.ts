/**
 * GitLab merge request reads for PR facts (PAN-6442, moved out of pr-facts.ts
 * to keep it under the file-size ceiling): the MR view, its approvals, and the
 * project path parsed from an MR web URL. Each read asks the direct GitLab
 * client first (PAN-6442 FR-18) and runs glab only when it is not used.
 */

import { gitLabCall } from '../gitlab-quota/gate.js';
import { tryGitLabSlugApi } from '../overdeck/gitlab-http-client.js';
import type { GitLabMrApprovals, GitLabMrView } from './gitlab-mr-types.js';
import { execFileRead } from '../spawn-helper/client.js';


/** `host` is the MR web URL's host; without it the direct client is not used. */
export async function readGitLabMrApprovals(projectPath: string, iid: number, host?: string | null): Promise<GitLabMrApprovals> {
  const direct = await tryGitLabSlugApi<GitLabMrApprovals>(projectPath, (p) => `projects/${p}/merge_requests/${iid}/approvals`, host);
  if (direct.used) return direct.data;
  const { stdout } = await gitLabCall({ op: 'GET merge_requests/:iid/approvals', host }, () => execFileRead(
    'glab',
    ['api', `projects/${encodeURIComponent(projectPath)}/merge_requests/${iid}/approvals`],
    { encoding: 'utf-8', timeout: 30_000, maxBuffer: 8 * 1024 * 1024 },
  ));
  return JSON.parse(stdout) as GitLabMrApprovals;
}

/**
 * The REST single-MR response carries every GitLabMrView field that `glab mr view -F json` does.
 * `host` is the MR web URL's host; without it the direct client is not used.
 */
export async function viewGitLabMr(projectPath: string, iid: number, host?: string | null): Promise<GitLabMrView> {
  const direct = await tryGitLabSlugApi<GitLabMrView>(projectPath, (p) => `projects/${p}/merge_requests/${iid}`, host);
  if (direct.used) return direct.data;
  const { stdout } = await gitLabCall({ op: 'mr view', host }, () => execFileRead(
    'glab',
    ['mr', 'view', String(iid), '-R', projectPath, '-F', 'json'],
    { encoding: 'utf-8', timeout: 30_000, maxBuffer: 8 * 1024 * 1024 },
  ));
  return JSON.parse(stdout) as GitLabMrView;
}

/** One GitLab issue. `host` is the one of its address; without it the direct client is not used. */
export async function viewGitLabIssue(projectPath: string, iid: number, host: string): Promise<{ title?: string; description?: string | null }> {
  const direct = await tryGitLabSlugApi<{ title?: string; description?: string | null }>(projectPath, (p) => `projects/${p}/issues/${iid}`, host);
  if (direct.used) return direct.data;
  const { stdout } = await gitLabCall({ op: 'GET issues/:iid', host }, () => execFileRead(
    'glab',
    ['api', '--hostname', host, `projects/${encodeURIComponent(projectPath)}/issues/${iid}`],
    { encoding: 'utf-8', timeout: 30_000, maxBuffer: 8 * 1024 * 1024 },
  ));
  return JSON.parse(stdout) as { title?: string; description?: string | null };
}

/** The host (with any port) of a GitLab MR web URL, or null. */
export function parseGitLabHost(url: string | undefined | null): string | null {
  if (!url) return null;
  try {
    return new URL(url).host.toLowerCase() || null;
  } catch {
    return null;
  }
}

/** Derive `projectPath` (group/subgroup/repo) from a GitLab MR web URL. */
export function parseGitLabProjectPath(url: string | undefined | null): string | null {
  if (!url) return null;
  const match = url.match(/:\/\/[^/]+\/(.+?)\/-\/merge_requests\/\d+/);
  return match ? match[1] : null;
}
