/**
 * The Flywheel health strip and shipped-today timeline (PAN-5283 WI-8).
 *
 * Server-only (D7): the status route calls `deriveFlywheelHealth()` and
 * merges its answer into `GET /api/flywheel/status` as the optional `health`
 * and `shipped` fields; `pan flywheel status` never computes them. Every fact
 * is derived on read — the newest completed main CI run, the running build
 * against it, the gate queue, the next train batch, release tags and the pull
 * requests that landed today (PAN-7629) — and nothing is stored. An in-memory memo keeps the
 * 5 s page poll cheap (D6, NFR-5): the whole result per project root for 30 s.
 * The CI run comes from the dashboard's shared CI state (PAN-6698), which
 * reads GitHub only when a webhook or its repair interval makes a read due. Any sub-read that fails nulls its own field
 * only. Git runs through promisified `execFile`, never a sync child (NFR-3).
 */

import { deriveProjectCi, pullRequestsLandedBy, type FlywheelHealth, type FlywheelShippedEvent, type FlywheelShippedMerge, type ProjectCiSnapshot } from '@overdeck/contracts';

import { hostGitEnv } from '../git/folder-git.js';
import { landedCommits, landedLogArgs } from '../git/landed-commits.js';
import { createRefStoreMemo } from '../git/ref-store-memo.js';
import type { QualityGateQueueSnapshot } from '../cloister/quality-gate-admission.js';
import { getBuildInfo } from '../deploy/build-info.js';
import type { RestartStatus } from '../restart-status.js';
import { execFileRead } from '../spawn-helper/client.js';

/** Whole-result memo per project root (D6). */
export const FLYWHEEL_HEALTH_MEMO_MS = 30_000;

export interface FlywheelNextBatch {
  name: string;
  status: string;
  members: readonly string[];
  createdAt: string;
}

export interface FlywheelMainCiState {
  /** The branch's newest decisive CI result. */
  verdict: { sha: string; conclusion: string; url: string | null; at: string } | null;
  /** The read model's record of the CI head (`ciByProjectKey`). */
  record: ProjectCiSnapshot | null;
}

export interface FlywheelHealthDeps {
  /** `git -C <projectRoot> <args>`; resolves stdout, rejects on a non-zero exit. */
  git?: (args: readonly string[]) => Promise<string>;
  /** The default branch's CI state from the dashboard's shared CI state. Unknown when absent. */
  readMainCi?: (repo: string, branch: string) => FlywheelMainCiState | Promise<FlywheelMainCiState>;
  githubRepo?: () => string | null | Promise<string | null>;
  defaultBranch?: () => string | Promise<string>;
  buildCommit?: () => string | null;
  readGateQueue?: () => Promise<QualityGateQueueSnapshot>;
  nextBatch?: () => FlywheelNextBatch | null | Promise<FlywheelNextBatch | null>;
  batchingPausedUntil?: () => string | null | Promise<string | null>;
  restartEvents?: () => readonly RestartStatus[] | Promise<readonly RestartStatus[]>;
  trackerTitle?: (issueId: string) => string | null | Promise<string | null>;
  now?: () => number;
}

export interface FlywheelHealthResult {
  health: FlywheelHealth;
  shipped: { merges: FlywheelShippedMerge[]; events: FlywheelShippedEvent[] };
}

// ─── memos (derived caches, not status: NFR-1) ───────────────────────────────

const healthMemo = new Map<string, { at: number; value: Promise<FlywheelHealthResult> }>();

/** PAN-5972: every question below is about commits, the default branch and tags, so it is asked again only after a ref moved. */
const gitAnswers = createRefStoreMemo<string>();

/** Test seam: forget every memoized read. */
export function resetFlywheelHealthMemo(): void {
  healthMemo.clear();
  gitAnswers.clear();
}

// ─── lazy defaults ───────────────────────────────────────────────────────────

function defaultGit(projectRoot: string): (args: readonly string[]) => Promise<string> {
  return async (args) => (await execFileRead('git', ['-C', projectRoot, ...args], {
    env: await hostGitEnv(projectRoot),
    maxBuffer: 8 * 1024 * 1024,
    timeout: 15_000,
  })).stdout;
}

async function projectConfig(projectRoot: string) {
  const { findProjectByPath } = await import('../projects.js');
  return findProjectByPath(projectRoot);
}

function defaultBuildCommit(): string | null {
  return getBuildInfo().buildCommit;
}

async function defaultReadGateQueue(): Promise<QualityGateQueueSnapshot> {
  const { readQualityGateQueue } = await import('../cloister/quality-gate-admission.js');
  return readQualityGateQueue();
}

/** Same name test as `isWindowBatch` in the server's merge-train batching. */
const WINDOW_BATCH_RE = /^uat\/[a-z0-9]+-train-/i;

async function defaultNextBatch(projectRoot: string): Promise<FlywheelNextBatch | null> {
  const { listUatGenerations } = await import('../overdeck/merge-sync.js');
  const gen = listUatGenerations({ projectRoot, statuses: ['assembling', 'ready'], limit: 20 })
    .find((candidate) => WINDOW_BATCH_RE.test(candidate.name));
  return gen
    ? { name: gen.name, status: gen.status, members: gen.members.map((member) => member.issueId.toUpperCase()), createdAt: gen.createdAt }
    : null;
}

async function defaultBatchingPausedUntil(projectRoot: string): Promise<string | null> {
  const { projectBatchCiPausedUntil } = await import('../cloister/merge-route.js');
  return projectBatchCiPausedUntil(projectRoot);
}

async function defaultRestartEvents(): Promise<readonly RestartStatus[]> {
  const { readRestartEvents } = await import('../restart-status.js');
  return readRestartEvents();
}

// ─── helpers ─────────────────────────────────────────────────────────────────

async function attempt<T>(read: () => T | Promise<T>, fallback: T): Promise<T> {
  try {
    return await read();
  } catch {
    return fallback;
  }
}

/** Local midnight of `nowMs` on the server host (H5). */
export function localMidnightIso(nowMs: number): string {
  const midnight = new Date(nowMs);
  midnight.setHours(0, 0, 0, 0);
  return midnight.toISOString();
}

const SEP = '\x1f';

const FAILED_CONCLUSIONS = new Set(['failure', 'timed_out', 'action_required', 'startup_failure', 'stale']);

/**
 * The main CI fact, from state the dashboard already holds (PAN-6698): the
 * newest decisive run (PAN-6765: a queued, running or cancelled run is no
 * verdict), else the read model's CI head record once all its suites finished.
 */
function mainCiFrom({ verdict, record }: FlywheelMainCiState): FlywheelHealth['mainCi'] {
  if (verdict) return { conclusion: verdict.conclusion, sha: verdict.sha, url: verdict.url, at: verdict.at };
  const suites = Object.values(record?.suites ?? {});
  if (!record || suites.length === 0 || suites.some((suite) => suite.status !== 'completed')) return null;
  const conclusions = suites.map((suite) => suite.conclusion?.toLowerCase() ?? 'unknown');
  return {
    conclusion: conclusions.some((conclusion) => FAILED_CONCLUSIONS.has(conclusion)) ? 'failure'
      : conclusions.find((conclusion) => conclusion === 'cancelled' || conclusion === 'unknown') ?? 'success',
    sha: record.headSha,
    url: deriveProjectCi(record).href,
    at: record.updatedAt,
  };
}

// ─── the deriver ─────────────────────────────────────────────────────────────

/**
 * Health strip and shipped-today facts for the project (D7, D8, D12, D13).
 * Memoized 30 s per project root; concurrent callers share one read.
 */
export async function deriveFlywheelHealth(options: {
  projectRoot: string;
  deps?: FlywheelHealthDeps;
}): Promise<FlywheelHealthResult> {
  const deps = options.deps ?? {};
  const nowMs = (deps.now ?? Date.now)();
  const cached = healthMemo.get(options.projectRoot);
  if (cached && nowMs - cached.at < FLYWHEEL_HEALTH_MEMO_MS) return cached.value;
  const value = computeHealth(options.projectRoot, deps, nowMs);
  healthMemo.set(options.projectRoot, { at: nowMs, value });
  // A rejected read must not be served for 30 s.
  value.catch(() => healthMemo.delete(options.projectRoot));
  return value;
}

async function computeHealth(projectRoot: string, deps: FlywheelHealthDeps, nowMs: number): Promise<FlywheelHealthResult> {
  const [repo, branch] = await Promise.all([
    attempt(async () => deps.githubRepo ? deps.githubRepo() : (await projectConfig(projectRoot))?.github_repo ?? null, null),
    attempt(async () => deps.defaultBranch ? deps.defaultBranch() : (await projectConfig(projectRoot))?.workspace?.default_branch ?? 'main', 'main'),
  ]);
  const buildCommit = (deps.buildCommit ?? defaultBuildCommit)();
  const midnight = localMidnightIso(nowMs);
  const midnightMs = Date.parse(midnight);
  const mainRef = `origin/${branch}`;
  const run = deps.git ?? defaultGit(projectRoot);
  // A default branch inside a folder is not watched.
  const git: typeof run = branch.includes('/') ? run : (args) => gitAnswers(projectRoot, args.join('\0'), () => run(args));

  const [ci, deployApplies, gateQueue, nextBatch, batchingPausedUntil, restartEvents, tags, logOut] = await Promise.all([
    attempt(async () => (repo && deps.readMainCi ? deps.readMainCi(repo, branch) : null), null),
    // D13: deploy facts apply only when the running build is a commit of this repo.
    buildCommit ? git(['cat-file', '-e', `${buildCommit}^{commit}`]).then(() => true, () => false) : Promise.resolve(false),
    attempt<QualityGateQueueSnapshot | null>(() => (deps.readGateQueue ?? defaultReadGateQueue)(), null),
    attempt(() => (deps.nextBatch ?? (() => defaultNextBatch(projectRoot)))(), null),
    attempt(() => (deps.batchingPausedUntil ?? (() => defaultBatchingPausedUntil(projectRoot)))(), null),
    attempt<readonly RestartStatus[]>(() => (deps.restartEvents ?? defaultRestartEvents)(), []),
    attempt(() => git(['for-each-ref', '--sort=-creatordate', '--count=20', '--format=%(refname:short)%1f%(creatordate:iso-strict)', 'refs/tags/v*']), ''),
    // A project without a remote has no `origin/<branch>`; the project page falls back the same way.
    attempt<string | null>(() => git(landedLogArgs(mainRef, midnight)).catch(() => git(landedLogArgs(branch, midnight))), null),
  ]);

  const mainCi = ci && mainCiFrom(ci);
  // The commit of what was known before the start is no measure for the version that runs now (PAN-7662).
  const isLastKnown = !ci?.verdict && ci?.record?.lastKnown === true;
  const notDeployed = deployApplies && buildCommit
    ? await attempt<Set<string> | null>(
        async () => new Set((await git(['rev-list', `${buildCommit}..${mainRef}`])).split('\n').map((line) => line.trim()).filter(Boolean)),
        null,
      )
    : null;
  const behindVerdict = deployApplies && buildCommit && mainCi?.sha && !isLastKnown
    ? await attempt<number | null>(async () => {
        const count = Number.parseInt((await git(['rev-list', '--count', `${buildCommit}..${mainCi.sha}`])).trim(), 10);
        return Number.isFinite(count) ? count : null;
      }, null)
    : null;

  const releaseUrl = (tag: string) => (repo ? `https://github.com/${repo}/releases/tag/${encodeURIComponent(tag)}` : null);
  const releases = tags.split('\n').map((line) => line.split(SEP)).filter((parts) => parts[0] && parts[1])
    .map(([tag, at]) => ({ tag: tag!, at: at!, url: releaseUrl(tag!) }));

  const merges: FlywheelShippedMerge[] = [];
  for (const { sha, committedAt: at, subject } of landedCommits(logOut ?? '', branch)) {
    for (const { prNumber, issueId } of pullRequestsLandedBy(subject)) {
      merges.push({
        sha,
        at,
        subject,
        prNumber,
        prUrl: repo && prNumber !== null ? `https://github.com/${repo}/pull/${prNumber}` : null,
        issueId,
        title: issueId && deps.trackerTitle ? await attempt(() => deps.trackerTitle!(issueId), null) : null,
        deployed: notDeployed ? !notDeployed.has(sha) : null,
      });
    }
  }

  const since = (iso: string) => {
    const ms = Date.parse(iso);
    return Number.isFinite(ms) && ms >= midnightMs;
  };
  const events: FlywheelShippedEvent[] = [
    ...merges.map((merge): FlywheelShippedEvent => ({ kind: 'merge', at: merge.at, merge })),
    ...(deployApplies
      ? restartEvents
          .filter((event) => event.trigger === 'pan reload' && event.success && event.phase !== 'stopping' && since(event.ts))
          .map((event): FlywheelShippedEvent => ({
            kind: 'deploy',
            at: event.ts,
            trigger: event.trigger,
            issueId: event.issueId ?? null,
            initiator: event.initiator ?? null,
          }))
      : []),
    ...releases.filter((release) => since(release.at))
      .map((release): FlywheelShippedEvent => ({ kind: 'release', at: release.at, tag: release.tag, url: release.url })),
  ].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));

  return {
    health: {
      mainCi,
      deployed: deployApplies && buildCommit ? { buildCommit, behindVerdict } : null,
      gateQueue: gateQueue
        ? {
            running: gateQueue.owners.length,
            queued: gateQueue.waiters.length,
            slots: gateQueue.slots,
            oldestWaitSince: gateQueue.waiters[0] ? new Date(gateQueue.waiters[0].createdAt).toISOString() : null,
          }
        : { running: 0, queued: 0, slots: 0, oldestWaitSince: null },
      nextBatch: nextBatch ? { ...nextBatch, members: [...nextBatch.members] } : null,
      batchingPausedUntil,
      lastRelease: releases[0] ?? null,
    },
    shipped: { merges, events },
  };
}
