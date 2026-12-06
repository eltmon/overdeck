/**
 * The per-project feature-branch map (PAN-6151).
 *
 * Every local `feature/*` branch with its exact commit count ahead of
 * `origin/main` and whether `origin/<branch>` points at the same commit.
 * One `git for-each-ref` call per project builds it (git 2.41+); older git
 * uses the two-call listing from PAN-3969.
 *
 * The map is cached per project path for `FEATURE_BRANCH_CACHE_TTL_MS`, and
 * concurrent readers share one in-flight read, so the batch door and the
 * server's single-issue door never spawn `git` per issue.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import type { DerivedBranchState } from '@overdeck/contracts';

const execFileAsync = promisify(execFile);

/** How long a settled branch map is reused before the next read lists again. */
export const FEATURE_BRANCH_CACHE_TTL_MS = 5_000;

/** `%(ahead-behind:<ref>)` first shipped in git 2.41. */
const AHEAD_BEHIND_MIN = { major: 2, minor: 41 } as const;

const EXACT_LINE = /^([0-9a-f]{40}|[0-9a-f]{64}) (\S+) (\d+) (\d+)$/;
const LEGACY_LINE = /^([0-9a-f]{40}|[0-9a-f]{64}) (\S+)$/;

/** Memoized only after `git --version` parses; a failed read is retried. */
let aheadBehindSupported: boolean | null = null;

async function runGit(projectPath: string | undefined, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('git', args, { cwd: projectPath, encoding: 'utf-8', timeout: 15_000 });
    return stdout;
  } catch {
    return null;
  }
}

/**
 * Whether this host's git has `%(ahead-behind:…)`. Read once per process.
 * A failed or unparseable `git --version` answers `false` for this read only.
 */
export async function gitSupportsAheadBehind(): Promise<boolean> {
  if (aheadBehindSupported !== null) return aheadBehindSupported;
  const out = await runGit(undefined, ['--version']);
  const match = out === null ? null : /(\d+)\.(\d+)/.exec(out);
  if (!match) return false;
  const major = Number.parseInt(match[1] as string, 10);
  const minor = Number.parseInt(match[2] as string, 10);
  aheadBehindSupported = major > AHEAD_BEHIND_MIN.major
    || (major === AHEAD_BEHIND_MIN.major && minor >= AHEAD_BEHIND_MIN.minor);
  return aheadBehindSupported;
}

function buildMap(
  localSha: ReadonlyMap<string, string>,
  remoteSha: ReadonlyMap<string, string>,
  aheadOf: (name: string) => number,
): Map<string, DerivedBranchState> {
  const branches = new Map<string, DerivedBranchState>();
  for (const [name, local] of localSha) {
    const remote = remoteSha.get(name) ?? null;
    branches.set(name, { name, aheadOfMain: aheadOf(name), pushed: remote !== null && remote === local });
  }
  return branches;
}

/** One call with exact ahead counts, or `null` when the listing fails. */
async function readExact(projectPath: string): Promise<Map<string, DerivedBranchState> | null> {
  const out = await runGit(projectPath, [
    'for-each-ref',
    '--format=%(objectname) %(refname:short) %(ahead-behind:origin/main)',
    'refs/heads/feature/',
    'refs/remotes/origin/feature/',
  ]);
  if (out === null) return null;
  const localSha = new Map<string, string>();
  const remoteSha = new Map<string, string>();
  const ahead = new Map<string, number>();
  for (const line of out.split('\n')) {
    const match = EXACT_LINE.exec(line.trim());
    if (!match) continue;
    const [, sha, ref, aheadCount] = match as unknown as [string, string, string, string, string];
    if (ref.startsWith('origin/')) {
      remoteSha.set(ref.slice('origin/'.length), sha);
    } else {
      localSha.set(ref, sha);
      ahead.set(ref, Number.parseInt(aheadCount, 10));
    }
  }
  return buildMap(localSha, remoteSha, (name) => ahead.get(name) ?? 0);
}

/**
 * The PAN-3969 two-call listing, for git older than 2.41 and for a read
 * whose exact listing failed. Its counts are membership-based: a branch in
 * `--no-merged=origin/main` reports 1, any other 0. A failed listing (not a
 * git repo, no `origin/main`) is the empty map.
 */
async function readLegacy(projectPath: string): Promise<Map<string, DerivedBranchState>> {
  const [refsOut, aheadOut] = await Promise.all([
    runGit(projectPath, ['for-each-ref', '--format=%(objectname) %(refname:short)', 'refs/heads/feature/', 'refs/remotes/origin/feature/']),
    runGit(projectPath, ['for-each-ref', '--format=%(refname:short)', '--no-merged=origin/main', 'refs/heads/feature/']),
  ]);
  // `rev-list origin/main..<branch>` fails per issue when `origin/main` is
  // missing, so the per-issue reader reports null for every branch; mirror
  // that here by treating a failed listing as "no branches".
  if (refsOut === null || aheadOut === null) return new Map();
  const localSha = new Map<string, string>();
  const remoteSha = new Map<string, string>();
  for (const line of refsOut.split('\n')) {
    const match = LEGACY_LINE.exec(line.trim());
    if (!match) continue;
    const [, sha, ref] = match as unknown as [string, string, string];
    if (ref.startsWith('origin/')) remoteSha.set(ref.slice('origin/'.length), sha);
    else localSha.set(ref, sha);
  }
  const ahead = new Set(aheadOut.split('\n').map((line) => line.trim()).filter((line) => line.length > 0));
  return buildMap(localSha, remoteSha, (name) => (ahead.has(name) ? 1 : 0));
}

/**
 * Every local `feature/*` branch at once: one `for-each-ref` with exact
 * `aheadOfMain` on git 2.41+, else the two-call membership listing.
 *
 * A branch absent from the map yields `null` from the caller, exactly as
 * `readBranchWithGit` returns `null` when its `rev-list` fails. A failed
 * exact listing falls back to the legacy pair for this read only; nothing
 * remembers a listing failure. Never rejects: every failure is the empty map.
 */
export async function readFeatureBranchesWithGit(projectPath: string): Promise<Map<string, DerivedBranchState>> {
  try {
    if (await gitSupportsAheadBehind()) {
      const exact = await readExact(projectPath);
      if (exact !== null) return exact;
    }
    return await readLegacy(projectPath);
  } catch {
    return new Map();
  }
}

interface BranchMapEntry {
  promise: Promise<Map<string, DerivedBranchState>>;
  /** `null` while the read is in flight. */
  settledAt: number | null;
}

const branchMaps = new Map<string, BranchMapEntry>();

/**
 * The project's branch map, shared by concurrent callers and reused for
 * `FEATURE_BRANCH_CACHE_TTL_MS` after it settles.
 */
export function readFeatureBranchesCached(
  projectPath: string,
  now: () => number = Date.now,
): Promise<Map<string, DerivedBranchState>> {
  const hit = branchMaps.get(projectPath);
  if (hit && (hit.settledAt === null || now() - hit.settledAt < FEATURE_BRANCH_CACHE_TTL_MS)) return hit.promise;
  const entry: BranchMapEntry = { promise: readFeatureBranchesWithGit(projectPath), settledAt: null };
  entry.promise = entry.promise.finally(() => { entry.settledAt = now(); });
  branchMaps.set(projectPath, entry);
  return entry.promise;
}

/** Drop-in for `IssueStateLoaderDeps.readBranch`. */
export async function readFeatureBranchCached(projectPath: string, branch: string): Promise<DerivedBranchState | null> {
  return (await readFeatureBranchesCached(projectPath)).get(branch) ?? null;
}

export function _resetFeatureBranchCacheForTests(): void {
  branchMaps.clear();
  aheadBehindSupported = null;
}
