import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { withConcurrencyLimit } from '../concurrency.js';
import { gitLabCall } from '../gitlab-quota/gate.js';
import { tryGitLabRepoApi } from '../overdeck/gitlab-http-client.js';
import { textNamesTicket } from './ticket-key.js';
import { readRemoteBranches } from './ticket-remote-branches.js';
import type { TicketCandidatePr, TicketSearchPage, TicketSourceCallOptions, TicketWorkSource } from './ticket-work-search.js';

const execFileAsync = promisify(execFile);

export interface GitLabTicketSourceInput {
  projectKey: string;
  repoKey: string;
  repoPath: string;
  repository: string;
}

export type GitLabRepoGet = (repoPath: string, apiPath: string, timeoutMs: number) => Promise<unknown>;

export interface GitLabTicketSourceDeps {
  get?: GitLabRepoGet;
  remoteBranches?: typeof readRemoteBranches;
}

const MAX_BUFFER = 16 * 1024 * 1024;
const MAX_BRANCH_LOOKUPS = 50;
const MAX_COMMIT_READS = 10;
const BRANCH_LOOKUP_CONCURRENCY = 4;
const COMMIT_READ_CONCURRENCY = 4;

const GL_STATE: Record<string, 'open' | 'merged' | 'closed'> = {
  opened: 'open',
  merged: 'merged',
  closed: 'closed',
  locked: 'closed',
};

interface GitLabTicketMrRow {
  iid: number;
  web_url: string;
  title: string;
  description?: string | null;
  state: string;
  source_branch: string;
  target_branch: string;
  sha: string;
  source_project_id: number;
  target_project_id: number;
  author?: { username?: string } | null;
}

interface GitLabCommitRow {
  message: string;
}

const defaultGet: GitLabRepoGet = async (repoPath, apiPath, timeoutMs) => {
  const direct = await tryGitLabRepoApi<unknown>(repoPath, (p) => `projects/${p}/${apiPath}`);
  if (direct.used) return direct.data;
  const { stdout } = await gitLabCall({ op: 'GET merge_requests', fallbackCaller: 'ui' }, () =>
    execFileAsync('glab', ['api', `projects/:fullpath/${apiPath}`], {
      cwd: repoPath,
      encoding: 'utf-8',
      timeout: timeoutMs,
      maxBuffer: MAX_BUFFER,
    }),
  );
  return JSON.parse(stdout || '[]');
};

function toCandidatePr(row: GitLabTicketMrRow, commitMessages: string[] = [], commitsTruncated = false): TicketCandidatePr {
  return {
    number: row.iid,
    url: row.web_url,
    title: row.title,
    body: row.description ?? '',
    state: GL_STATE[row.state] ?? 'closed',
    headRef: row.source_branch,
    headSha: row.sha,
    baseRef: row.target_branch,
    isCrossRepository: row.source_project_id !== row.target_project_id,
    author: row.author?.username ?? null,
    commitMessages,
    commitsTruncated,
  };
}

export function createGitLabTicketSource(input: GitLabTicketSourceInput, deps: GitLabTicketSourceDeps = {}): TicketWorkSource {
  const get = deps.get ?? defaultGet;
  const remoteBranchesFn = deps.remoteBranches ?? readRemoteBranches;

  async function candidatePullRequests(key: string, opts: TicketSourceCallOptions): Promise<TicketSearchPage> {
    const deadline = Date.now() + opts.timeoutMs;
    const remaining = (): number => {
      const left = deadline - Date.now();
      if (left <= 0) throw new Error('timed out before a GitLab read');
      return left;
    };

    const rows = (await get(
      input.repoPath,
      `merge_requests?search=${encodeURIComponent(key)}&state=all&per_page=50`,
      remaining(),
    )) as GitLabTicketMrRow[];
    const searchTruncated = rows.length === 50;

    const needsCommits = opts.skipCommitReads ? [] : rows.filter(
      (row) => !textNamesTicket(row.source_branch, key) && !textNamesTicket(row.title, key) && !textNamesTicket(row.description ?? '', key),
    );
    const toRead = needsCommits.slice(0, MAX_COMMIT_READS);
    const skippedSome = needsCommits.length > MAX_COMMIT_READS;

    const commitsByIid = new Map<number, { messages: string[]; truncated: boolean }>();
    await withConcurrencyLimit(
      toRead.map((row) => async () => {
        const commitRows = (await get(input.repoPath, `merge_requests/${row.iid}/commits?per_page=100`, remaining())) as GitLabCommitRow[];
        commitsByIid.set(row.iid, { messages: commitRows.map((c) => c.message), truncated: commitRows.length === 100 });
      }),
      COMMIT_READ_CONCURRENCY,
    );

    const prs = rows.map((row) => {
      const commits = commitsByIid.get(row.iid);
      return toCandidatePr(row, commits?.messages ?? [], commits?.truncated ?? false);
    });

    return { prs, truncated: searchTruncated || skippedSome };
  }

  async function pullRequestsForBranches(
    branches: string[],
    opts: TicketSourceCallOptions,
  ): Promise<Map<string, TicketCandidatePr[]>> {
    const deadline = Date.now() + opts.timeoutMs;
    const result = new Map<string, TicketCandidatePr[]>();
    const capped = branches.slice(0, MAX_BRANCH_LOOKUPS);
    await withConcurrencyLimit(
      capped.map((branch) => async () => {
        const left = deadline - Date.now();
        if (left <= 0) throw new Error('timed out before a branch lookup');
        const rows = (await get(
          input.repoPath,
          `merge_requests?source_branch=${encodeURIComponent(branch)}&state=all&per_page=5`,
          left,
        )) as GitLabTicketMrRow[];
        result.set(branch, rows.map((row) => toCandidatePr(row)));
      }),
      BRANCH_LOOKUP_CONCURRENCY,
    );
    return result;
  }

  return {
    projectKey: input.projectKey,
    repoKey: input.repoKey,
    forge: 'gitlab',
    repository: input.repository,
    repoPath: input.repoPath,
    candidatePullRequests,
    pullRequestsForBranches,
    remoteBranches: (opts) => remoteBranchesFn(input.repoPath, opts.timeoutMs),
  };
}
