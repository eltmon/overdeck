/**
 * PAN-6174: cached, single-flight reads behind the workspace detail route
 * (`GET /api/workspaces/:issueId`) and the agents listing. Each viewer polls
 * every 30 s per workspace; these caches make N viewers cost one read.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { backgroundExecFile } from '../../../lib/background-exec.js';
import { createSettledTtlPromiseCache } from '../../../lib/concurrency.js';
import { gitEnvForFolder } from '../../../lib/git/folder-git.js';
import {
  getCachedDockerContainerLifecycleObservedAt,
  getCachedDockerContainerLifecycleSnapshot,
} from '../../../lib/docker-stats.js';

const execFileAsync = promisify(execFile);

export const WORKSPACE_GIT_STATUS_TTL_MS = 10_000;
export const DOCKER_PS_SNAPSHOT_MAX_AGE_MS = 15_000;
export const DOCKER_PS_TTL_MS = 5_000;
export const CONTAINER_STATUS_TTL_MS = 10_000;
export const MR_URL_TTL_MS = 30_000;
const GIT_TIMEOUT_MS = 15_000;
const DOCKER_TIMEOUT_MS = 10_000;

export interface WorkspaceGitStatus { branch: string; uncommittedFiles: number; latestCommit: string }
export interface WorkspaceAheadBehind { ahead: number; behind: number; hasOrigin: boolean }
export interface DockerNameStatus { name: string; status: string }

async function git(cwd: string, args: string[]): Promise<string> {
  const env = await gitEnvForFolder(cwd); // PAN-6850: never through the folder's own .git
  const { stdout } = await backgroundExecFile('git', args, { cwd, env: { ...(env ?? process.env), GIT_OPTIONAL_LOCKS: '0' }, timeout: GIT_TIMEOUT_MS });
  return stdout;
}

/** `git status --porcelain=v2 --branch`: the branch and the changed-entry count (D-8). */
export function parsePorcelainV2Status(out: string): { branch: string; uncommittedFiles: number } {
  let branch = '';
  let uncommittedFiles = 0;
  for (const line of out.split('\n')) {
    if (line.startsWith('# branch.head ')) {
      const head = line.slice('# branch.head '.length).trim();
      branch = head === '(detached)' ? 'HEAD' : head;
    } else if (line.length > 0 && !line.startsWith('#')) {
      uncommittedFiles += 1;
    }
  }
  return { branch, uncommittedFiles };
}

async function loadGitStatus(repoDir: string): Promise<WorkspaceGitStatus | null> {
  const [status, log] = await Promise.allSettled([
    git(repoDir, ['status', '--porcelain=v2', '--branch', '--no-ahead-behind', '--ignore-submodules=dirty']),
    git(repoDir, ['log', '-1', '--format=%s']),
  ]);
  if (status.status === 'rejected') return null; // not a git repo, or git failed
  return {
    ...parsePorcelainV2Status(status.value),
    latestCommit: log.status === 'fulfilled' ? log.value.trim() : '', // no commits yet
  };
}

async function loadAheadBehind(repoDir: string): Promise<WorkspaceAheadBehind | null> {
  try {
    const out = await git(repoDir, ['rev-list', '--left-right', '--count', 'HEAD...origin/HEAD']);
    const [ahead = '0', behind = '0'] = out.trim().split(/\s+/);
    return { ahead: Number.parseInt(ahead, 10) || 0, behind: Number.parseInt(behind, 10) || 0, hasOrigin: true };
  } catch {
    // D-7: only now ask whether an origin exists at all.
    try {
      const remotes = await git(repoDir, ['remote']);
      return { ahead: 0, behind: 0, hasOrigin: remotes.split('\n').some((name) => name.trim() === 'origin') };
    } catch {
      return null;
    }
  }
}

const gitStatusCache = createSettledTtlPromiseCache<string, WorkspaceGitStatus | null>(WORKSPACE_GIT_STATUS_TTL_MS);
const aheadBehindCache = createSettledTtlPromiseCache<string, WorkspaceAheadBehind | null>(WORKSPACE_GIT_STATUS_TTL_MS);
const dockerPsCache = createSettledTtlPromiseCache<'ps', DockerNameStatus[]>(DOCKER_PS_TTL_MS);
const containerStatusCache = createSettledTtlPromiseCache<string, unknown>(CONTAINER_STATUS_TTL_MS);
const mrUrlCache = createSettledTtlPromiseCache<string, string | null>(MR_URL_TTL_MS);

/** Branch, uncommitted-entry count and last commit subject; `null` when `repoDir` is not a git checkout. */
export function readWorkspaceGitStatus(repoDir: string): Promise<WorkspaceGitStatus | null> {
  return gitStatusCache(repoDir, () => loadGitStatus(repoDir));
}

/** Commits ahead of / behind `origin/HEAD`; `null` when `repoDir` is not a git checkout. */
export function readWorkspaceAheadBehind(repoDir: string): Promise<WorkspaceAheadBehind | null> {
  return aheadBehindCache(repoDir, () => loadAheadBehind(repoDir));
}

async function runDockerPs(): Promise<DockerNameStatus[]> {
  const { stdout } = await execFileAsync('docker', ['ps', '-a', '--format', '{{.Names}}\t{{.Status}}'], {
    encoding: 'utf-8',
    timeout: DOCKER_TIMEOUT_MS,
  });
  return stdout.split('\n').filter(Boolean).map((line) => {
    const [name = '', ...status] = line.split('\t');
    return { name, status: status.join('\t') };
  });
}

/**
 * Every container's name and status: the collector's snapshot when fresh, else
 * one shared `docker ps -a`. `fresh: true` (an issue with a pending stack
 * operation, WI-4) skips both and runs its own `docker ps -a`, because a
 * snapshot taken before the operation finished would show the old containers.
 * Rejects when docker fails.
 */
export async function readDockerContainerNames(
  options: { fresh?: boolean } = {},
  now: () => number = Date.now,
): Promise<DockerNameStatus[]> {
  if (options.fresh) return runDockerPs();
  const observedAt = getCachedDockerContainerLifecycleObservedAt();
  if (observedAt !== null && now() - Date.parse(observedAt) <= DOCKER_PS_SNAPSHOT_MAX_AGE_MS) {
    return getCachedDockerContainerLifecycleSnapshot().map(({ name, status }) => ({ name, status }));
  }
  return dockerPsCache('ps', runDockerPs);
}

/**
 * One issue's whole container status (inspect and port probes included), reused
 * for 10 s. The caller builds `key` from the issue id and its pending stack
 * operation (WI-4), so a started or finished operation reads fresh.
 */
export function readContainerStatusCached<T>(key: string, load: () => Promise<T>): Promise<T> {
  return containerStatusCache(key, load) as Promise<T>;
}

/** One issue's MR/PR URL (or null), reused for 30 s. */
export function readMrUrlCached(issueId: string, load: () => Promise<string | null>): Promise<string | null> {
  return mrUrlCache(issueId.toUpperCase(), load);
}

export function _resetWorkspaceStatusReaderForTests(): void {
  for (const cache of [gitStatusCache, aheadBehindCache, dockerPsCache, containerStatusCache, mrUrlCache]) {
    cache.invalidate(undefined, { includeInFlight: true });
  }
}
