/**
 * The per-project feature-branch map (PAN-6151).
 *
 * Every local `feature/*` branch with its exact commit count ahead of
 * `origin/main`, its commit time, and whether `origin/<branch>` points at the same commit.
 * PAN-8011: a fetched branch without a local copy, or on another commit than it, is listed as `origin/<branch>`, on git 2.41+.
 * One `git for-each-ref` call per project builds it (git 2.41+); older git
 * uses the two-call listing from PAN-3969.
 *
 * Past `FEATURE_BRANCH_CACHE_TTL_MS` the exact listing runs again only when a
 * branch moved (`ref-store-memo.ts`, PAN-5972).
 *
 * The map is cached per project path for `FEATURE_BRANCH_CACHE_TTL_MS`, and
 * concurrent readers share one in-flight read, so the batch door and the
 * server's single-issue door never spawn `git` per issue.
 */
import type { DerivedBranchState } from '@overdeck/contracts';

import { backgroundExecFile } from '../background-exec.js';
import { createRefStoreMemo } from '../git/ref-store-memo.js';
import { settleWithin } from '../time-limit.js';

/** PAN-7164: one shared listing is given up after this; its git calls stop after 45 s at most. */
export const FEATURE_BRANCH_READ_LIMIT_MS = 60_000;

/** How long a settled branch map is reused before the next read lists again. */
export const FEATURE_BRANCH_CACHE_TTL_MS = 5_000;

/** `%(ahead-behind:<ref>)` first shipped in git 2.41. */
const AHEAD_BEHIND_MIN = { major: 2, minor: 41 } as const;

/** `<sha> <ref> <ahead> <behind> <commit time>` */
const EXACT_LINE = /^([0-9a-f]{40}|[0-9a-f]{64}) (\S+) (\d+) \d+ (\d+)$/;
const LEGACY_LINE = /^([0-9a-f]{40}|[0-9a-f]{64}) (\S+)$/;

/** Memoized only after `git --version` parses; a failed read is retried. */
let aheadBehindSupported: boolean | null = null;
let aheadBehindProbe: Promise<boolean> | null = null;

type GitRun = { ok: true; stdout: string } | GitFailure;
/** `deterministic`: cached like a listing. `lasting`: also kept until a ref changes. */
type GitFailure = { ok: false; deterministic: boolean; lasting: boolean };

/** D-9 (PAN-6174): failures that repeat until a human changes the repo. `failed to find 'origin/main'` is what `%(ahead-behind:…)` says (PAN-5972). */
const DETERMINISTIC_GIT_FAILURE = /not a git repository|failed to find '|not a valid object name|malformed object name|unknown revision|ambiguous argument/i;

/** Whether git itself refused, and would again until a human, or a ref, changes the repository. A git that did not start (`ENOENT`) said nothing. */
export function gitRefusalLasts(error: unknown): boolean {
  const { code, stderr, message } = (error ?? {}) as { code?: unknown; stderr?: unknown; message?: unknown };
  const text = `${typeof stderr === 'string' ? stderr : ''}\n${typeof message === 'string' ? message : ''}`;
  return code !== 'ENOENT' && DETERMINISTIC_GIT_FAILURE.test(text);
}

async function runGit(projectPath: string | undefined, args: string[]): Promise<GitRun> {
  try {
    const { stdout } = await backgroundExecFile('git', args, { cwd: projectPath, timeout: 15_000 });
    return { ok: true, stdout };
  } catch (error) {
    const lasting = gitRefusalLasts(error);
    return { ok: false, lasting, deterministic: lasting || (error as { code?: unknown }).code === 'ENOENT' };
  }
}

async function probeAheadBehind(): Promise<boolean> {
  const out = await runGit(undefined, ['--version']);
  const match = out.ok ? /(\d+)\.(\d+)/.exec(out.stdout) : null;
  if (!match) return false;
  const major = Number.parseInt(match[1] as string, 10);
  const minor = Number.parseInt(match[2] as string, 10);
  aheadBehindSupported = major > AHEAD_BEHIND_MIN.major
    || (major === AHEAD_BEHIND_MIN.major && minor >= AHEAD_BEHIND_MIN.minor);
  return aheadBehindSupported;
}

/**
 * Whether this host's git has `%(ahead-behind:…)`. Read once per process;
 * concurrent first reads share one `git --version` (PAN-6174, FR-12).
 * A failed or unparseable `git --version` answers `false` for this read only.
 */
export function gitSupportsAheadBehind(): Promise<boolean> {
  if (aheadBehindSupported !== null) return Promise.resolve(aheadBehindSupported);
  aheadBehindProbe ??= settleWithin(probeAheadBehind(), FEATURE_BRANCH_READ_LIMIT_MS / 2, () => new Error('no answer')).catch(() => false).finally(() => { aheadBehindProbe = null; });
  return aheadBehindProbe;
}

function buildMap(
  localSha: ReadonlyMap<string, string>,
  remoteSha: ReadonlyMap<string, string>,
  aheadOf: (name: string) => number,
  committedAt?: ReadonlyMap<string, string>,
): Map<string, DerivedBranchState> {
  const branches = new Map<string, DerivedBranchState>();
  for (const [name, local] of localSha) {
    const remote = remoteSha.get(name) ?? null;
    const at = committedAt?.get(name);
    branches.set(name, { name, aheadOfMain: aheadOf(name), pushed: remote !== null && remote === local, ...(at ? { committedAt: at } : {}) });
  }
  return branches;
}

type ExactRead = { ok: true; branches: Map<string, DerivedBranchState> } | GitFailure;

/** A refusal (no `origin/main`) also lasts until a ref changes. */
const exactReads = createRefStoreMemo<ExactRead>({ keep: (read) => read.ok || read.lasting });

/** One call with exact ahead counts, or the failure kind when the listing fails. */
async function readExact(projectPath: string): Promise<ExactRead> {
  const out = await runGit(projectPath, [
    'for-each-ref',
    '--format=%(objectname) %(refname:short) %(ahead-behind:origin/main) %(committerdate:unix)',
    'refs/heads/feature/',
    'refs/remotes/origin/feature/',
  ]);
  if (!out.ok) return out;
  const localSha = new Map<string, string>();
  const remoteSha = new Map<string, string>();
  const ahead = new Map<string, number>();
  const committedAt = new Map<string, string>();
  for (const line of out.stdout.split('\n')) {
    const match = EXACT_LINE.exec(line.trim());
    if (!match) continue;
    const [, sha, ref, aheadCount, seconds] = match as unknown as [string, string, string, string, string];
    ahead.set(ref, Number.parseInt(aheadCount, 10));
    committedAt.set(ref, new Date(Number(seconds) * 1000).toISOString());
    if (ref.startsWith('origin/')) remoteSha.set(ref.slice('origin/'.length), sha);
    else localSha.set(ref, sha);
  }
  const branches = buildMap(localSha, remoteSha, (name) => ahead.get(name) ?? 0, committedAt);
  for (const [name, sha] of remoteSha) {
    const ref = `origin/${name}`;
    if (localSha.get(name) !== sha) branches.set(ref, { name: ref, aheadOfMain: ahead.get(ref) ?? 0, pushed: true, committedAt: committedAt.get(ref)! });
  }
  return { ok: true, branches };
}

/**
 * The PAN-3969 two-call listing, for git older than 2.41 and for a read
 * whose exact listing failed. Its counts are membership-based: a branch in
 * `--no-merged=origin/main` reports 1, any other 0. A failed listing (not a
 * git repo, no `origin/main`) is the empty map, cacheable only when every
 * failed call was deterministic (PAN-6174, D-9).
 */
async function readLegacy(projectPath: string): Promise<BranchRead> {
  const [refsOut, aheadOut] = await Promise.all([
    runGit(projectPath, ['for-each-ref', '--format=%(objectname) %(refname:short)', 'refs/heads/feature/', 'refs/remotes/origin/feature/']),
    runGit(projectPath, ['for-each-ref', '--format=%(refname:short)', '--no-merged=origin/main', 'refs/heads/feature/']),
  ]);
  // `rev-list origin/main..<branch>` fails per issue when `origin/main` is
  // missing, so the per-issue reader reports null for every branch; mirror
  // that here by treating a failed listing as "no branches".
  if (!refsOut.ok || !aheadOut.ok) {
    const cacheable = (refsOut.ok || refsOut.deterministic) && (aheadOut.ok || aheadOut.deterministic);
    return { branches: new Map(), cacheable };
  }
  const localSha = new Map<string, string>();
  const remoteSha = new Map<string, string>();
  for (const line of refsOut.stdout.split('\n')) {
    const match = LEGACY_LINE.exec(line.trim());
    if (!match) continue;
    const [, sha, ref] = match as unknown as [string, string, string];
    if (ref.startsWith('origin/')) remoteSha.set(ref.slice('origin/'.length), sha);
    else localSha.set(ref, sha);
  }
  const ahead = new Set(aheadOut.stdout.split('\n').map((line) => line.trim()).filter((line) => line.length > 0));
  return { branches: buildMap(localSha, remoteSha, (name) => (ahead.has(name) ? 1 : 0)), cacheable: true };
}

interface BranchRead {
  branches: Map<string, DerivedBranchState>;
  /** Whether this answer may replace the project's cached map (PAN-6174, D-9). */
  cacheable: boolean;
}

/**
 * Every local `feature/*` branch at once: one `for-each-ref` with exact
 * `aheadOfMain` on git 2.41+, else the two-call membership listing.
 *
 * A branch absent from the map yields `null` from the caller, exactly as
 * `readBranchWithGit` returns `null` when its `rev-list` fails. A deterministic
 * exact-listing failure (not a repo, no `origin/main`) is the empty map,
 * cacheable, with no legacy calls: the legacy pair lists against
 * `origin/main` too and would fail the same way (PAN-6185). A transient exact
 * failure never falls through to the legacy pair's 0/1 counts as a
 * cacheable answer — it answers with the legacy branches (so something is
 * shown) but marks the read uncacheable, so a retry follows soon rather
 * than this transient failure overwriting the last good exact map.
 */
async function readFeatureBranchesRead(projectPath: string): Promise<BranchRead> {
  try {
    if (await gitSupportsAheadBehind()) {
      const exact = await exactReads(projectPath, 'feature-branches', () => readExact(projectPath));
      if (exact.ok) return { branches: exact.branches, cacheable: true };
      // A deterministic failure (not a repo, no origin/main) fails the legacy pair the same way (PAN-6185).
      if (exact.deterministic) return { branches: new Map(), cacheable: true };
      return { branches: (await readLegacy(projectPath)).branches, cacheable: false };
    }
    return await readLegacy(projectPath);
  } catch {
    return { branches: new Map(), cacheable: false };
  }
}

/** Drop-in for callers that only want the map, never the cacheability. */
export async function readFeatureBranchesWithGit(projectPath: string): Promise<Map<string, DerivedBranchState>> {
  return (await readFeatureBranchesRead(projectPath)).branches;
}

interface BranchMapEntry {
  promise: Promise<Map<string, DerivedBranchState>>;
  /** `null` while the read is in flight. */
  settledAt: number | null;
  /** The TTL this settled read earned: the normal one, or the transient retry floor. */
  ttlMs: number;
}

const branchMaps = new Map<string, BranchMapEntry>();

/** PAN-6174 (D-9): after a transient failure, the last good map is served this long before the next listing. */
export const FEATURE_BRANCH_TRANSIENT_RETRY_MS = 1_000;
const lastGoodBranchMaps = new Map<string, Map<string, DerivedBranchState>>();

/**
 * The project's branch map, shared by concurrent callers and reused for
 * `FEATURE_BRANCH_CACHE_TTL_MS` after it settles. A deterministic failure
 * (not a repo, no `origin/main`) is cached like a listing, as the empty map.
 * A transient failure (a timeout, a lock, a killed child) is never stored as
 * the project's map: the project's last good map (or the empty map when
 * there is none) is served instead, for the shorter
 * `FEATURE_BRANCH_TRANSIENT_RETRY_MS` floor, before the next listing is tried.
 */
export function readFeatureBranchesCached(
  projectPath: string,
  now: () => number = Date.now,
): Promise<Map<string, DerivedBranchState>> {
  const hit = branchMaps.get(projectPath);
  if (hit && (hit.settledAt === null || now() - hit.settledAt < hit.ttlMs)) return hit.promise;
  const entry: BranchMapEntry = { promise: Promise.resolve(new Map()), settledAt: null, ttlMs: FEATURE_BRANCH_CACHE_TTL_MS };
  const listing = settleWithin(readFeatureBranchesRead(projectPath), FEATURE_BRANCH_READ_LIMIT_MS, () => new Error('no answer'))
    .catch((): BranchRead => {
      console.warn(`[shared-read] branch listing for ${projectPath} did not answer within ${FEATURE_BRANCH_READ_LIMIT_MS / 1000} s; the next caller starts a new read`);
      return { branches: new Map(), cacheable: false };
    });
  entry.promise = listing.then((read) => {
    entry.settledAt = now();
    if (read.cacheable) {
      lastGoodBranchMaps.set(projectPath, read.branches);
      return read.branches;
    }
    // A transient failure is never stored as the map; the last good one is served for the retry floor.
    entry.ttlMs = FEATURE_BRANCH_TRANSIENT_RETRY_MS;
    return lastGoodBranchMaps.get(projectPath) ?? read.branches;
  });
  branchMaps.set(projectPath, entry);
  return entry.promise;
}

/** Drop-in for `IssueStateLoaderDeps.readBranch`. */
export async function readFeatureBranchCached(projectPath: string, branch: string): Promise<DerivedBranchState | null> {
  return (await readFeatureBranchesCached(projectPath)).get(branch) ?? null;
}

export function _resetFeatureBranchCacheForTests(): void {
  branchMaps.clear();
  exactReads.clear();
  lastGoodBranchMaps.clear();
  aheadBehindSupported = null;
  aheadBehindProbe = null;
}
