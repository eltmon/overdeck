/**
 * PAN-7036: what `pan reload --green` builds. The newest commit on
 * `origin/main` that is green (its CI passed) and strictly newer, by git
 * ancestry, than the commit the running dashboard was built from.
 *
 * `greenCommits` (the CI view's field, PAN-7036 WI-1) can hold a commit
 * nobody ever pushed to `main` — a wait can name any SHA. So a green commit
 * is only a candidate until `git rev-list --ancestry-path` confirms it sits
 * between the running build and the tip.
 */
import { dashboardFetch } from '../dashboard-client/agent-credential.js';
import { parseRepoUrl } from '../projects/repo-url.js';
import { isAncestorCommit, runGitAsync, type BuildFromOriginDeps } from './build-from-origin.js';
import { requireRunningBuildCommit } from './running-boot-gates.js';

export interface GreenTargetInput {
  repoRoot: string;
  originMainSha: string;
  apiPort: number;
}

export interface GreenTargetDeps {
  runGit?: BuildFromOriginDeps['runGit'];
  /** The running build's commit; rejects with the cause when it cannot be read. */
  readRunningCommit?: (apiPort: number) => Promise<string>;
  /** GET on the dashboard; `path` starts with `/api/`. */
  fetchDashboard?: (path: string) => Promise<Response>;
}

export type GreenTarget =
  | { kind: 'target'; sha: string; message: string }
  | { kind: 'unchanged'; message: string };

const short = (sha: string): string => sha.slice(0, 12);

function describeError(error: unknown): string {
  const cause = error instanceof Error ? (error.cause ?? error) : error;
  return cause instanceof Error ? cause.message : String(cause);
}

const defaultRunGit: NonNullable<GreenTargetDeps['runGit']> = runGitAsync;
const defaultReadRunningCommit: NonNullable<GreenTargetDeps['readRunningCommit']> = (apiPort) => requireRunningBuildCommit(apiPort);
const defaultFetchDashboard: NonNullable<GreenTargetDeps['fetchDashboard']> = (path) =>
  dashboardFetch(path, { signal: AbortSignal.timeout(20_000) });

interface ResolvedDeps {
  runGit: NonNullable<GreenTargetDeps['runGit']>;
  readRunningCommit: NonNullable<GreenTargetDeps['readRunningCommit']>;
  fetchDashboard: NonNullable<GreenTargetDeps['fetchDashboard']>;
}

function resolveDeps(deps: GreenTargetDeps | undefined): ResolvedDeps {
  return {
    runGit: deps?.runGit ?? defaultRunGit,
    readRunningCommit: deps?.readRunningCommit ?? defaultReadRunningCommit,
    fetchDashboard: deps?.fetchDashboard ?? defaultFetchDashboard,
  };
}

async function readRunning(apiPort: number, deps: ResolvedDeps): Promise<string> {
  try {
    return await deps.readRunningCommit(apiPort);
  } catch (error) {
    throw new Error(`the running dashboard did not report its build (${describeError(error)}), so --green cannot tell what is newer`);
  }
}

/** The repository's main CI state, read fresh: never cached between calls. */
async function readMainGreenCommits(repoRoot: string, deps: ResolvedDeps): Promise<string[]> {
  const originUrl = (await deps.runGit(['remote', 'get-url', 'origin'], repoRoot)).stdout.trim();
  // `git remote get-url` always answers a transport URL, never the bare
  // `owner/repo` shorthand parseRepoUrl also accepts, so its provider/slug
  // reading is exactly githubRepoFromRemoteUrl's (infer-tracker.ts) without
  // that module's own eager `execFile`-based setup.
  const parsed = parseRepoUrl(originUrl);
  const repo = parsed?.provider === 'github' ? parsed.slug : null;
  if (!repo) throw new Error('this checkout has no GitHub origin, so --green cannot read its CI');

  let response: Response;
  try {
    response = await deps.fetchDashboard(`/api/github/ci/${repo}?branch=main`);
  } catch (error) {
    throw new Error(`the dashboard could not be asked for main's CI (${describeError(error)})`);
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch (error) {
    throw new Error(`the dashboard could not be asked for main's CI (${describeError(error)})`);
  }

  if (response.status !== 200) {
    const errorField = (body as { error?: unknown } | null)?.error;
    throw new Error(`the dashboard could not answer for main's CI (HTTP ${response.status}: ${String(errorField)})`);
  }

  const view = body as { greenCommits?: unknown; hasCiWorkflow?: unknown };
  if (!Array.isArray(view.greenCommits)) {
    throw new Error('the running dashboard is older than --green; see "Deploy the newest green commit" in docs/MERGE-WORKFLOW.md for the one-time update');
  }
  if (view.hasCiWorkflow === false) {
    throw new Error('this repository has no ci.yml workflow, so no commit can be green');
  }
  if (view.hasCiWorkflow !== true) {
    throw new Error("the dashboard has not read main's CI from GitHub yet; try again in a minute");
  }
  return view.greenCommits as string[];
}

async function isNewerAncestor(repoRoot: string, ancestor: string, descendant: string, runGit: NonNullable<GreenTargetDeps['runGit']>): Promise<boolean> {
  try {
    return await isAncestorCommit(repoRoot, ancestor, descendant, runGit);
  } catch {
    return false;
  }
}

/** The commits strictly after `running`, up to and including `tip`, newest first. */
async function candidatesBetween(repoRoot: string, running: string, tip: string, runGit: NonNullable<GreenTargetDeps['runGit']>): Promise<string[]> {
  const result = await runGit(['rev-list', '--topo-order', '--ancestry-path', `${running}..${tip}`], repoRoot);
  return result.stdout.split('\n').map((line) => line.trim()).filter(Boolean);
}

/** Throws, with the reason, when the answer is unknown. */
export async function resolveGreenTarget(input: GreenTargetInput, deps?: GreenTargetDeps): Promise<GreenTarget> {
  const resolved = resolveDeps(deps);
  const running = await readRunning(input.apiPort, resolved);

  const greenCommits = await readMainGreenCommits(input.repoRoot, resolved);

  if (!(await isNewerAncestor(input.repoRoot, running, input.originMainSha, resolved.runGit))) {
    throw new Error(`the running build ${short(running)} is not a commit of origin/main, so --green cannot tell what is newer; see "Deploy the newest green commit" in docs/MERGE-WORKFLOW.md`);
  }

  const candidates = await candidatesBetween(input.repoRoot, running, input.originMainSha, resolved.runGit);
  const greenSet = new Set(greenCommits);
  const target = candidates.find((sha) => greenSet.has(sha));
  const runningShort = short(running);
  const tipShort = short(input.originMainSha);

  if (target) {
    return {
      kind: 'target',
      sha: target,
      message: `Building ${short(target)}, the newest commit on origin/main whose CI passed (running ${runningShort}, tip ${tipShort}).`,
    };
  }
  if (candidates.length === 0) {
    return { kind: 'unchanged', message: `Nothing to deploy: the dashboard already runs the tip of origin/main (${runningShort}). Nothing was built or restarted.` };
  }
  return { kind: 'unchanged', message: `Nothing to deploy: no commit on origin/main newer than the running build ${runningShort} is known to have passed CI (tip ${tipShort}). Nothing was built or restarted.` };
}

/** Under the lock: null when the target may still be built, else the message that says why not. Throws when the answer is unknown. */
export async function recheckGreenTarget(input: Omit<GreenTargetInput, 'originMainSha'>, targetSha: string, deps?: GreenTargetDeps): Promise<string | null> {
  const resolved = resolveDeps(deps);
  const running = await readRunning(input.apiPort, resolved);

  const greenCommits = await readMainGreenCommits(input.repoRoot, resolved);

  const runningShort = short(running);
  const targetShort = short(targetSha);
  if (running === targetSha || !(await isNewerAncestor(input.repoRoot, running, targetSha, resolved.runGit))) {
    return `Nothing to deploy: the running build ${runningShort} is not older than ${targetShort}. Nothing was built or restarted.`;
  }
  if (!greenCommits.includes(targetSha)) {
    return `Nothing to deploy: ${targetShort} is no longer known to have passed CI. Nothing was built or restarted.`;
  }
  return null;
}
