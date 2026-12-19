/**
 * PAN-6481: a gauntlet lane's git facts for the lane views, with as few git
 * processes as the lane's state allows. Lane checkouts can sit on
 * single-threaded FUSE, where each spawn is expensive.
 *
 * - `readLaneGitFacts`: one `git --no-optional-locks status --porcelain=v2 --branch -z --ignore-submodules=dirty`.
 * - `laneGitFingerprint`: HEAD, branch, index mtime and directory mtime from disk; no git.
 * - `readLaneGitFactsCached`: reuses a real read while the fingerprint holds, for
 *   60 s (5 min for a read taken after the lane settled), and joins a read already
 *   running for the same directory. The fingerprint cannot see an edit to a tracked
 *   file in a subdirectory, so every reuse has a time limit.
 */
import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { gitEnvForFolder } from '../git/folder-git.js';
import { readGitDirs, readHeadFs } from '../git/git-dir-fs.js';
import { parsePorcelainV2BranchStatus } from '../overdeck/conversation-change-repo-state.js';
import type { LaneGitFacts } from './types.js';

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 10_000;
const GIT_MAX_BUFFER = 16 * 1024 * 1024;
export const GIT_FACTS_REUSE_MS = 60_000;
export const SETTLED_GIT_FACTS_REUSE_MS = 5 * 60_000;
const GIT_FACTS_CACHE_MAX = 512;

/** NFR-3 (PAN-4223): branch, head, ahead of upstream and dirtiness in one git call; null when not a readable worktree or unborn. */
export async function readLaneGitFacts(cwd: string): Promise<LaneGitFacts | null> {
  let raw: string;
  try {
    const env = await gitEnvForFolder(cwd); // PAN-6850: never through the folder's own .git
    ({ stdout: raw } = await execFileAsync(
      'git',
      ['--no-optional-locks', 'status', '--porcelain=v2', '--branch', '-z', '--ignore-submodules=dirty'],
      { cwd, ...(env ? { env } : {}), encoding: 'utf8', timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER },
    ));
  } catch {
    return null;
  }
  const state = parsePorcelainV2BranchStatus(raw);
  if (!state.head) return null;
  return { branch: state.branch, head: state.head, ahead: state.ahead, dirty: state.status.length > 0 };
}

export interface LaneGitFingerprint {
  head: string | null;
  branch: string | null;
  indexMtimeMs: number | null;
  cwdMtimeMs: number;
}

/** The fingerprint from disk with no git process; null when `cwd` does not exist. */
export async function laneGitFingerprint(cwd: string): Promise<LaneGitFingerprint | null> {
  const cwdStat = await stat(cwd).catch(() => null);
  if (!cwdStat) return null;
  const dirs = await readGitDirs(cwd);
  const [headFs, indexStat] = dirs
    ? await Promise.all([readHeadFs(cwd), stat(join(dirs.gitDir, 'index')).catch(() => null)])
    : [null, null];
  const symref = headFs?.symref ?? null;
  return {
    head: headFs?.sha ?? null,
    branch: symref?.startsWith('refs/heads/') ? symref.slice('refs/heads/'.length) : null,
    indexMtimeMs: indexStat?.mtimeMs ?? null,
    cwdMtimeMs: cwdStat.mtimeMs,
  };
}

/** `live`: reuse any read up to 60 s old. `settled`: reuse a read taken while settled up to 5 min old. */
export type LaneGitNeed = 'live' | 'settled';

export interface LaneGitReadInput {
  cwd: string;
  need: LaneGitNeed;
  now: number;
}

interface CacheEntry { need: LaneGitNeed; fingerprint: LaneGitFingerprint; at: number; facts: LaneGitFacts }
const cache = new Map<string, CacheEntry>();
const inFlight = new Map<string, Promise<LaneGitFacts | null>>();

function sameFingerprint(a: LaneGitFingerprint, b: LaneGitFingerprint): boolean {
  return a.head === b.head && a.branch === b.branch && a.indexMtimeMs === b.indexMtimeMs && a.cwdMtimeMs === b.cwdMtimeMs;
}

function reusable(entry: CacheEntry | undefined, input: LaneGitReadInput, fingerprint: LaneGitFingerprint): entry is CacheEntry {
  if (!entry || fingerprint.head === null || !sameFingerprint(entry.fingerprint, fingerprint)) return false;
  const window = input.need === 'settled' && entry.need === 'settled' ? SETTLED_GIT_FACTS_REUSE_MS : GIT_FACTS_REUSE_MS;
  return input.now - entry.at < window;
}

export async function readLaneGitFactsCached(
  input: LaneGitReadInput,
  runGit: (cwd: string) => Promise<LaneGitFacts | null> = readLaneGitFacts,
): Promise<LaneGitFacts | null> {
  const fingerprint = await laneGitFingerprint(input.cwd);
  if (!fingerprint) {
    cache.delete(input.cwd);
    return null;
  }
  const cached = cache.get(input.cwd);
  if (reusable(cached, input, fingerprint)) return cached.facts;
  const running = inFlight.get(input.cwd);
  if (running) return running;
  const read = runGit(input.cwd).then((facts) => {
    cache.delete(input.cwd);
    if (facts) {
      cache.set(input.cwd, { need: input.need, fingerprint, at: input.now, facts });
      if (cache.size > GIT_FACTS_CACHE_MAX) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
      }
    }
    return facts;
  }).finally(() => inFlight.delete(input.cwd));
  inFlight.set(input.cwd, read);
  return read;
}

/** Test seam: empties the read cache and in-flight reads. */
export function __resetLaneGitFactsCacheForTests(): void {
  cache.clear();
  inFlight.clear();
}
