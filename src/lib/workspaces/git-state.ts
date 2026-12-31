/**
 * Workspace git state and fast-forward pull (PAN-3331).
 *
 * Two entry points:
 *   - getWorkspaceGitState(path, { fetch, target })  — branch/dirty/ahead/behind/remote log
 *   - pullWorkspaceFastForward(path)         — `git pull --ff-only`, guarded
 *
 * Correctness note: ahead/behind is computed against the checked-out branch's
 * OWN upstream (`@{u}`), falling back to `origin/HEAD` only when no upstream is
 * configured. The pre-existing issue-workspace helper compares against
 * `origin/HEAD` unconditionally, which reports the wrong "behind" for a feature
 * branch tracking its own remote branch.
 *
 * Every git invocation spawns through execFileAsync argument vectors — no shell
 * strings, no execSync (this module is reachable from dashboard routes).
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ensureSyncGitQuiescent } from '../cloister/sync-main-git.js';
import { hostGitEnv } from '../git/folder-git.js';
import type {
  PullResult,
  RemoteCommit,
  WorkspaceGitState,
} from './types.js';
import type { IssueTarget } from './issue-target.js';
import { throughGitDoor } from '../network/git-network.js';

const execFileAsync = promisify(execFile);

/** Field separator for the remote-commit log format (never appears in git output). */
const UNIT_SEP = '\x1f';

const REMOTE_COMMIT_LIMIT = 10;

const GIT_TIMEOUT_MS = 15_000;
const FETCH_TIMEOUT_MS = 30_000;

/** What `git fetch` says (with `LC_ALL=C`) when a branch it was asked for is not on the remote. */
const MISSING_REMOTE_BRANCH = /couldn't find remote ref/i;

interface GitResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

/**
 * `git status` on a checkout with a large untracked tree (a stray node_modules,
 * a build output directory) can far exceed execFile's 1 MB default, and an
 * overflowed buffer surfaces as a command failure. That must not be mistaken
 * for a clean tree — see countDirtyFiles.
 */
const MAX_GIT_OUTPUT_BYTES = 16 * 1024 * 1024;

/** PAN-6875: a checkout with the environment its git must run with (`hostGitEnv`), or why git is refused there. */
interface Checkout {
  readonly path: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly refused?: string;
}

async function openCheckout(path: string): Promise<Checkout> {
  return hostGitEnv(path).then((env) => ({ path, env }), (error: Error) => ({ path, refused: error.message }));
}

async function git({ path: cwd, env, refused }: Checkout, args: string[], timeout = GIT_TIMEOUT_MS, network = false): Promise<GitResult> {
  if (refused !== undefined) return { ok: false, stdout: '', stderr: refused };
  try {
    const run = () => execFileAsync('git', args, {
      cwd,
      // A fetch's message is read below, so it must not be translated.
      env: network ? { ...(env ?? process.env), LC_ALL: 'C' } : env,
      encoding: 'utf-8',
      timeout,
      maxBuffer: MAX_GIT_OUTPUT_BYTES,
    });
    const { stdout, stderr } = await (network ? throughGitDoor(cwd, args, run) : run());
    return { ok: true, stdout: stdout.trim(), stderr: stderr.trim() };
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string; message?: string };
    return {
      ok: false,
      stdout: (err.stdout ?? '').trim(),
      stderr: (err.stderr ?? err.message ?? '').trim(),
    };
  }
}

/** The branch's configured remote + remote branch name, when it tracks one. */
interface UpstreamInfo {
  /** Abbreviated tracking ref, e.g. `origin/feature/pan-3331`. */
  ref: string;
  /** Remote name, e.g. `origin`. */
  remote: string;
  /** Branch name on the remote, e.g. `feature/pan-3331`. */
  remoteBranch: string;
}

async function resolveUpstream(checkout: Checkout, branch: string): Promise<UpstreamInfo | null> {
  const ref = await git(checkout, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
  if (!ref.ok || !ref.stdout) return null;

  const remote = await git(checkout, ['config', '--get', `branch.${branch}.remote`]);
  const merge = await git(checkout, ['config', '--get', `branch.${branch}.merge`]);
  if (!remote.ok || !remote.stdout) return null;

  const remoteBranch = merge.ok && merge.stdout
    ? merge.stdout.replace(/^refs\/heads\//, '')
    : branch;

  return { ref: ref.stdout, remote: remote.stdout, remoteBranch };
}

/** Does `origin/HEAD` resolve? Used as the fallback comparison ref. */
async function originHeadRef(checkout: Checkout): Promise<string | null> {
  const result = await git(checkout, ['rev-parse', '--verify', '--quiet', 'origin/HEAD']);
  return result.ok && result.stdout ? 'origin/HEAD' : null;
}

/**
 * Dirty-file count, or null when git could not tell us. The distinction
 * matters: the pull guard must refuse on "unknown" rather than assume clean,
 * or a checkout whose status output failed — an overflowed buffer, a broken
 * index — would sail past the dirty-tree refusal the whole feature advertises.
 *
 * Line-counted rather than NUL-delimited on purpose. `--porcelain` C-quotes any
 * path with a special character, so no literal newline ever reaches this
 * output, and one line is one entry — whereas `-z` emits a rename as two
 * NUL-separated paths and would count it twice.
 */
async function countDirtyFiles(checkout: Checkout): Promise<number | null> {
  const status = await git(checkout, ['status', '--porcelain', '--ignore-submodules=dirty']);
  if (!status.ok) return null;
  if (!status.stdout) return 0;
  return status.stdout.split('\n').filter((line) => line.length > 0).length;
}

/**
 * Ahead/behind counts, or null when the probe failed. Null is not zero: 0/0
 * renders as "up to date", which is the same "unknown presented as good news"
 * mistake the dirty-status count already avoids.
 */
async function countAheadBehind(checkout: Checkout, ref: string): Promise<{ ahead: number; behind: number } | null> {
  const result = await git(checkout, ['rev-list', '--left-right', '--count', `HEAD...${ref}`]);
  if (!result.ok) return null;
  const [left, right] = result.stdout.split(/\s+/);
  return {
    ahead: Number.parseInt(left ?? '0', 10) || 0,
    behind: Number.parseInt(right ?? '0', 10) || 0,
  };
}

/** Commits of the target branch that HEAD lacks, or null when git cannot count them. */
async function countBehindTarget(checkout: Checkout, ref: string): Promise<number | null> {
  const result = await git(checkout, ['rev-list', '--count', `HEAD..${ref}`]);
  return result.ok && /^\d+$/.test(result.stdout) ? Number.parseInt(result.stdout, 10) : null;
}

/** Does `git fetch origin` bring every branch of origin into its tracking ref? A narrowed checkout does not. */
async function fetchesEveryOriginBranch(checkout: Checkout): Promise<boolean> {
  const specs = await git(checkout, ['config', '--get-all', 'remote.origin.fetch']);
  return specs.ok && specs.stdout.split('\n').some((spec) => spec.replace(/^\+/, '') === 'refs/heads/*:refs/remotes/origin/*');
}

/**
 * Refreshes the tracking refs of the upstream and, for an issue, of its target branch; true only when every part
 * succeeded. The target joins the fetch of the upstream when both are on `origin`. It is always named with its
 * tracking ref, so a checkout that fetches only some branches updates it too, and its name can never be read as
 * an option.
 */
async function fetchRemoteRefs(checkout: Checkout, upstream: UpstreamInfo | null, target: IssueTarget | null): Promise<boolean> {
  const fetch = (args: string[]) => git(checkout, ['fetch', ...args], FETCH_TIMEOUT_MS, true);
  // Each runs, also after another failed: each brings refs of its own.
  const fetchEach = async (commands: string[][]) => {
    let ok = true;
    for (const args of commands) ok = (await fetch(args)).ok && ok;
    return ok;
  };
  const targetSpec = target?.ref.startsWith('origin/') ? `+refs/heads/${target.branch}:refs/remotes/origin/${target.branch}` : null;
  const targetOnly = targetSpec ? [['origin', targetSpec]] : [];

  // Without an upstream this takes every branch of origin, the target too, unless the checkout is narrowed.
  if (!upstream) {
    const needsTarget = targetSpec !== null && !(await fetchesEveryOriginBranch(checkout));
    return fetchEach([['origin'], ...(needsTarget ? targetOnly : [])]);
  }
  const own = [upstream.remote, upstream.remoteBranch];
  if (!targetSpec || upstream.remote !== 'origin') return fetchEach([own, ...targetOnly]);
  if (upstream.remoteBranch === target?.branch) return fetchEach(targetOnly);
  const joined = await fetch([...own, targetSpec]);
  // One request is the normal case. git brings nothing when one of the named branches is not on the remote.
  if (!joined.ok && MISSING_REMOTE_BRANCH.test(joined.stderr)) return fetchEach([own, ...targetOnly]);
  return joined.ok;
}

async function listRemoteCommits(checkout: Checkout, ref: string): Promise<RemoteCommit[]> {
  const format = ['%H', '%s', '%an', '%aI'].join(UNIT_SEP);
  const result = await git(checkout, [
    'log',
    `HEAD..${ref}`,
    `--format=${format}`,
    `-n`,
    String(REMOTE_COMMIT_LIMIT),
  ]);
  if (!result.ok || !result.stdout) return [];
  return result.stdout
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => {
      const [sha, subject, author, date] = line.split(UNIT_SEP);
      return {
        sha: sha ?? '',
        subject: subject ?? '',
        author: author ?? '',
        date: date ?? '',
      };
    })
    .slice(0, REMOTE_COMMIT_LIMIT);
}

/** What one `git status --porcelain=v2 --branch` says (PAN-6441 FR-4). */
export interface PorcelainV2Status {
  /** The branch name; null when detached or the branch is unborn (as `rev-parse --abbrev-ref HEAD` reads it). */
  branch: string | null;
  detached: boolean;
  /** The tracking ref (`origin/feature/x`), when the branch has one configured. */
  upstreamRef: string | null;
  /** Ahead/behind against the upstream; null when it has none or it is gone. */
  ab: { ahead: number; behind: number } | null;
  /** Changed, unmerged and untracked entries: one line each, as `--porcelain` counts them. */
  dirtyFiles: number;
}

/** Parse `git status --porcelain=v2 --branch` output (no `-z`). */
export function parsePorcelainV2Status(stdout: string): PorcelainV2Status {
  let head: string | null = null;
  let unborn = false;
  let upstreamRef: string | null = null;
  let ab: { ahead: number; behind: number } | null = null;
  let dirtyFiles = 0;
  for (const line of stdout.split('\n')) {
    if (line.length === 0) continue;
    if (!line.startsWith('# ')) {
      dirtyFiles += 1;
      continue;
    }
    const [key, ...rest] = line.slice(2).split(' ');
    const value = rest.join(' ');
    if (key === 'branch.oid') unborn = value === '(initial)';
    else if (key === 'branch.head') head = value;
    else if (key === 'branch.upstream') upstreamRef = value || null;
    else if (key === 'branch.ab') {
      const match = /^\+(\d+) -(\d+)$/.exec(value);
      if (match) ab = { ahead: Number.parseInt(match[1]!, 10), behind: Number.parseInt(match[2]!, 10) };
    }
  }
  // An unborn branch has no HEAD commit: `rev-parse --abbrev-ref HEAD` fails
  // there, which this module has always reported as detached.
  const detached = head === null || head === '(detached)' || unborn;
  return { branch: detached ? null : head, detached, upstreamRef, ab, dirtyFiles };
}

/**
 * Read the checkout's git state. Pass `{ fetch: true }` to refresh remote-tracking
 * refs first — callers are responsible for rate-limiting that (the dashboard route
 * holds a per-path last-fetch map).
 *
 * PAN-6441: one `git status --porcelain=v2 --branch` gives the branch, the
 * upstream, ahead/behind and the dirty count. `origin/HEAD` is resolved only
 * when the branch tracks nothing (or its upstream is gone), and the remote log
 * is read only when the checkout is behind.
 *
 * PAN-8030: `target` (from `issueTarget`) adds how far HEAD is behind the branch
 * the issue merges into, and each fetch takes that branch along.
 */
export async function getWorkspaceGitState(
  workspacePath: string,
  options: { fetch?: boolean; target?: IssueTarget | null } = {},
): Promise<WorkspaceGitState> {
  const checkout = await openCheckout(workspacePath);
  const target = options.target ?? null;
  let fetchedAt: number | null = null;
  let fetchFailed = false;
  if (options.fetch) {
    const headRef = await git(checkout, ['rev-parse', '--abbrev-ref', 'HEAD']);
    const fetchBranch = !headRef.ok || headRef.stdout === 'HEAD' || headRef.stdout === '' ? null : headRef.stdout;
    const fetchUpstream = fetchBranch ? await resolveUpstream(checkout, fetchBranch) : null;
    // The counts below still come back after a failure, but from refs nobody just
    // refreshed — the card has to say so rather than imply they are current.
    fetchFailed = !(await fetchRemoteRefs(checkout, fetchUpstream, target));
    if (!fetchFailed) fetchedAt = Date.now();
  }

  const status = await git(checkout, ['status', '--porcelain=v2', '--branch', '--ignore-submodules=dirty']);
  const parsed = status.ok ? parsePorcelainV2Status(status.stdout) : null;

  let branch: string | null;
  let detached: boolean;
  let upstreamRef: string | null;
  let counts: { ahead: number; behind: number } | null = null;
  if (parsed) {
    ({ branch, detached } = parsed);
    // A configured upstream whose ref is gone prints no `branch.ab` and fails
    // `@{u}`, so, as before, it counts as no upstream.
    upstreamRef = parsed.ab ? parsed.upstreamRef : null;
    counts = upstreamRef ? parsed.ab : null;
  } else {
    // git could not report status (an overflowed buffer, a broken index): ask
    // the old questions one by one, and leave the dirty count unknown.
    const headRef = await git(checkout, ['rev-parse', '--abbrev-ref', 'HEAD']);
    detached = !headRef.ok || headRef.stdout === 'HEAD' || headRef.stdout === '';
    branch = detached ? null : headRef.stdout;
    upstreamRef = branch ? (await resolveUpstream(checkout, branch))?.ref ?? null : null;
  }

  const comparisonRef = upstreamRef ?? (await originHeadRef(checkout));
  // Null with no comparison ref as well as on a failed probe: a checkout with
  // no remote to compare against is not "up to date" with anything, and 0/0
  // is exactly how the card renders that claim.
  if (comparisonRef && !counts) counts = await countAheadBehind(checkout, comparisonRef);
  const recentRemoteCommits = comparisonRef && (counts === null || counts.behind > 0)
    ? await listRemoteCommits(checkout, comparisonRef)
    : [];

  return {
    branch,
    detached,
    // Passed through as null when git could not tell us. Projecting it to zero
    // here would make the card say "clean" about a tree whose cleanliness was
    // never established.
    dirtyFiles: parsed ? parsed.dirtyFiles : null,
    ahead: counts?.ahead ?? null,
    behind: counts?.behind ?? null,
    hasUpstream: upstreamRef !== null,
    upstreamRef: comparisonRef,
    recentRemoteCommits,
    fetchedAt,
    fetchFailed,
    target: target && { branch: target.branch, behind: await countBehindTarget(checkout, target.ref) },
  };
}

/**
 * Lightweight unpushed-commit count for patrol checks (PAN-6441 FR-4).
 * Compares HEAD against its tracked upstream `@{u}`, falling back to
 * `origin/HEAD` when untracked (or the upstream is gone), exactly as
 * `getWorkspaceGitState(...).ahead` does. Never runs `git status` or
 * `git log`. Null when neither ref resolves.
 */
export async function countUnpushedCommits(workspacePath: string): Promise<number | null> {
  const checkout = await openCheckout(workspacePath);
  for (const range of ['@{u}..HEAD', 'origin/HEAD..HEAD']) {
    const result = await git(checkout, ['rev-list', '--count', range]);
    if (result.ok && /^\d+$/.test(result.stdout)) return Number.parseInt(result.stdout, 10);
  }
  return null;
}

const NOT_FAST_FORWARD = /not possible to fast-forward|non-fast-forward|diverging branches|need to specify how to reconcile/i;

/**
 * Fast-forward the checkout onto its upstream. Never throws and never merges:
 * every unsafe condition comes back as a typed refusal the UI renders verbatim.
 */
export async function pullWorkspaceFastForward(workspacePath: string): Promise<PullResult> {
  const checkout = await openCheckout(workspacePath);
  if (checkout.refused !== undefined) return { ok: false, reason: 'error', detail: checkout.refused };
  const headRef = await git(checkout, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (!headRef.ok || headRef.stdout === 'HEAD' || headRef.stdout === '') {
    return { ok: false, reason: 'detached', detail: 'HEAD is detached — check out a branch before pulling.' };
  }
  const branch = headRef.stdout;

  const upstream = await resolveUpstream(checkout, branch);
  if (!upstream) {
    return {
      ok: false,
      reason: 'no-upstream',
      detail: `Branch ${branch} has no upstream configured.`,
    };
  }

  const dirtyFiles = await countDirtyFiles(checkout);
  // Fail closed on "git could not tell us". Treating an unreadable status as
  // clean would fast-forward over uncommitted work — the exact thing the dirty
  // refusal exists to prevent.
  if (dirtyFiles === null) {
    return {
      ok: false,
      reason: 'dirty',
      detail: 'Could not read the working tree status — refusing to pull over possible uncommitted work.',
    };
  }
  if (dirtyFiles > 0) {
    return {
      ok: false,
      reason: 'dirty',
      detail: `${dirtyFiles} uncommitted file${dirtyFiles === 1 ? '' : 's'} — commit or discard before pulling.`,
    };
  }

  try {
    // abortMerge: false — an in-flight merge/rebase is a refusal, never something we clean up.
    await ensureSyncGitQuiescent(workspacePath, false, undefined, checkout.env);
  } catch (error) {
    return {
      ok: false,
      reason: 'operation-in-progress',
      detail: error instanceof Error ? error.message : String(error),
    };
  }

  const pulled = await git(
    checkout,
    ['pull', '--ff-only', upstream.remote, upstream.remoteBranch],
    FETCH_TIMEOUT_MS,
  );
  if (!pulled.ok) {
    const output = `${pulled.stderr}\n${pulled.stdout}`;
    if (NOT_FAST_FORWARD.test(output)) {
      return {
        ok: false,
        reason: 'not-fast-forward',
        detail: `${branch} has diverged from ${upstream.ref} — resolve it in a terminal.`,
      };
    }
    return { ok: false, reason: 'error', detail: pulled.stderr || 'git pull failed' };
  }

  return { ok: true, state: await getWorkspaceGitState(workspacePath) };
}
