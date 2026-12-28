/**
 * PAN-7513: the newest push runs of `ci.yml` on a default branch, read once for everybody who asks within seconds.
 *
 * A caller gets the last read when that one
 * - began after the last event of the branch,
 * - began less than 30 seconds ago, which is how old a verdict about main may be, and
 * - holds a run of the commit that the event named: GitHub can list a run only after the first event of it.
 *
 * Whoever asks `live` gets only a read that began after the question. A failed read answers nobody else.
 *
 * PAN-7576: for a look (`standingMs`) the last list stands longer, as long as neither an event nor the pulse shows a
 * change. It is always a list that GitHub sent; an event never changes it. A red and the end of a red need a new read.
 */
import { rememberCallers } from '../call-site.js';
import { ReadsAfterEvents } from '../cloister/reads-after-events.js';
import { gitHubLocalState } from '../github-state/local-state.js';
import { ciWorkflowMissingAt, isNotFoundAnswer, MAIN_CI_WORKFLOW_FILE, noteCiWorkflowMissing, projectCiGhApi, resolveDefaultBranchHead, type ProjectCiGhApi } from './project-ci-github.js';

/** A workflow run as GitHub lists it; the fields that the readers use. */
export interface MainPushRun {
  id: number;
  name?: string | null;
  path?: string;
  head_sha: string;
  check_suite_id?: number;
  status: string;
  conclusion: string | null;
  run_attempt?: number;
  html_url: string;
  created_at?: string;
  updated_at: string;
}

export const MAIN_RUNS_SHARED_MS = 30_000;
/** How long a list stands for a look when nothing changed. An event can get lost, and the pulse shows only the sum of all checks. */
export const MAIN_RUNS_STANDING_MS = 15 * 60_000;
/** The same while a run is unfinished. */
export const UNFINISHED_RUNS_STANDING_MS = 5 * 60_000;
/** GitHub can list a run only after the first event of its commit. A commit that has none after this time starts none, such as a plan. */
export const RUN_LISTED_MS = 2 * 60_000;
const ROWS = 30;
const MAX_SUITES = 100;

interface Listed { runs: MainPushRun[]; holdsNewest: boolean }
/** `shaAt`: when the first event named the commit. */
interface Branch { event: number; sha: string | null; shaAt: number; suites: Map<string, string> }
/** What was known when a read began: a change after that is not in its answer. */
interface Began { at: number; event: number; mark: string | null; doubts: number }

const reads = new ReadsAfterEvents<Listed>(({ holdsNewest }) => holdsNewest);
const began = new Map<string, number>();
const branches = new Map<string, Branch>();
const lists = new Map<string, Began & { runs: MainPushRun[] }>();
/** What a reader that asks for changes only got last. An answer "unchanged" is about that list and no other. */
const conditional = new Map<string, MainPushRun[]>();
/** How often events may have been lost. A read that began before the last time is not kept (PAN-7614). */
let doubts = 0;
const keyOf = (repo: string, branch: string): string => `${repo.toLowerCase()}@${branch}`;

function branchOf(key: string): Branch {
  let branch = branches.get(key);
  if (!branch) branches.set(key, branch = { event: 0, sha: null, shaAt: 0, suites: new Map() });
  return branch;
}

const saysOf = ({ status, conclusion }: { status: string; conclusion: string | null }): string => `${status}:${conclusion ?? ''}`;

function noteSuite(suites: Branch['suites'], id: string, says: string): void {
  suites.delete(id);
  suites.set(id, says);
  if (suites.size > MAX_SUITES) suites.delete(suites.keys().next().value!);
}

/**
 * Something happened on the branch: a push, or a suite that says something new. Each job of a run reports its suite
 * again, and one event can come in through two handlers; those move nothing.
 */
export function mainRunsMoved(repo: string, branch: string, sha: string, suite?: { id: string; status: string; conclusion: string | null }): void {
  const known = branchOf(keyOf(repo, branch));
  if (suite) {
    const says = saysOf(suite);
    if (known.suites.get(suite.id) === says) return;
    noteSuite(known.suites, suite.id, says);
  } else if (known.sha === sha) return;
  if (known.sha !== sha) known.shaAt = Date.now();
  known.sha = sha;
  known.event = reads.event();
}

/** Overdeck did something to the runs itself, such as running failed jobs again: the next one who asks reads. */
export function mainRunsChanged(repo: string, branch: string): void {
  reads.forget(keyOf(repo, branch));
  lists.delete(keyOf(repo, branch));
}

/** There was no network, so events may be missing. */
export function doubtMainRuns(): void {
  doubts += 1;
  lists.clear();
}

/** The commit of the default branch and the sum of its checks, as the pulse names them. */
function pulseMark(repo: string): string | null {
  const known = gitHubLocalState()?.defaultBranch(repo)?.value;
  return known ? JSON.stringify([known.sha, known.checks]) : null;
}

/** Whether the list holds a run of the commit that the last event named, or that commit has none. GitHub can be a moment behind its events. */
const holdsNewest = (key: string, runs: readonly MainPushRun[], beganAt: number): boolean => {
  const { sha, shaAt } = branchOf(key);
  return sha === null || beganAt - shaAt >= RUN_LISTED_MS || runs.some((run) => run.head_sha === sha);
};

/** Keeps the list for looks, unless it lacks the newest commit or a read that began later has answered already. */
function keepList(key: string, begun: Began, runs: MainPushRun[]): void {
  if (begun.doubts === doubts && holdsNewest(key, runs, begun.at) && (lists.get(key)?.at ?? 0) <= begun.at) lists.set(key, { ...begun, runs });
}

/** The last list when it still stands for a look, or null. */
function standingRuns(repo: string, branch: string, standingMs: number): MainPushRun[] | null {
  const key = keyOf(repo, branch);
  const list = lists.get(key);
  if (!list || list.mark === null || list.mark !== pulseMark(repo) || branchOf(key).event !== list.event) return null;
  const most = list.runs.every(({ status }) => status === 'completed') ? standingMs : Math.min(standingMs, UNFINISHED_RUNS_STANDING_MS);
  return Date.now() - list.at < most ? list.runs : null;
}

export interface MainRunsOptions {
  /** Only a read that begins now answers, as for a merge. */
  live?: boolean;
  /** Whether the answer is shared. By default the one of `projectCiGhApi` is; a caller with a reader of its own says so. */
  shared?: boolean;
  /** The caller asks for changes only. Whether this failure of its `ghApi` is the answer "unchanged"; it is thrown all the same. */
  isUnchanged?: (error: unknown) => boolean;
  /** For a look: the last list also answers when it is no older than this and nothing changed since. */
  standingMs?: number;
}

/** Newest first. Rejects as `ghApi` does, also with "HTTP 404" when the repository has no such workflow. */
export async function newestPushRuns(repo: string, branch: string, ghApi: ProjectCiGhApi = projectCiGhApi, options: MainRunsOptions = {}): Promise<MainPushRun[]> {
  const list = async (): Promise<MainPushRun[]> => ((await ghApi(
    `repos/${repo}/actions/workflows/${MAIN_CI_WORKFLOW_FILE}/runs?branch=${encodeURIComponent(branch)}&event=push&per_page=${ROWS}`,
  )) as { workflow_runs?: MainPushRun[] }).workflow_runs ?? [];
  const standing = options.standingMs !== undefined && !options.live ? standingRuns(repo, branch, options.standingMs) : null;
  if (standing) return standing;
  if (!(options.shared ?? ghApi === projectCiGhApi)) return list();

  const key = keyOf(repo, branch);
  if (Date.now() - (began.get(key) ?? -Infinity) >= MAIN_RUNS_SHARED_MS) reads.forget(key);
  let isMine = false;
  const read = async (): Promise<Listed> => {
    isMine = true;
    began.set(key, Date.now());
    const begun: Began = { at: Date.now(), event: branchOf(key).event, mark: pulseMark(repo), doubts };
    const runs = await rememberCallers(list).catch((error: unknown) => {
      const before = conditional.get(key);
      if (before && options.isUnchanged?.(error)) keepList(key, begun, before);
      throw error;
    });
    if (options.isUnchanged) conditional.set(key, runs);
    keepList(key, begun, runs);
    const { suites } = branchOf(key);
    // What was listed is no news when its event comes in (PAN-7530). An event that came in meanwhile is counted all the same.
    for (const run of runs) if (run.check_suite_id != null) noteSuite(suites, String(run.check_suite_id), saysOf(run));
    return { runs, holdsNewest: holdsNewest(key, runs, begun.at) };
  };
  const event = options.live ? reads.event() : branchOf(key).event;
  try {
    return (await reads.read(key, key, event, read)).runs;
  } catch (error) {
    // Somebody else's read failed: it may have been refused in its lane, or it asked only for what changed.
    if (isMine) throw error;
    const begun: Began = { at: Date.now(), event: branchOf(key).event, mark: pulseMark(repo), doubts };
    const runs = await list();
    if (options.isUnchanged) {
      // Its next answer "unchanged" is about this list (PAN-7615).
      conditional.set(key, runs);
      keepList(key, begun, runs);
    }
    return runs;
  }
}

/**
 * PAN-4618: the newest default-branch commit CI was started for — the head_sha
 * of the newest push run of the CI workflow. Bookkeeping pushes start no CI
 * run, so this is usually older than the branch head. Falls back to the branch
 * head when the project has no such workflow (404) or no push run of it yet.
 *
 * With `workflows`, the `workflowsMark` of the local GitHub state, a missing
 * workflow is asked about once per mark. The branch is still read, because the local
 * state does not say which branch it answered for.
 */
export async function resolveCiHead(
  repo: string,
  branch: string,
  ghApi: ProjectCiGhApi = projectCiGhApi,
  workflows?: string,
  options: MainRunsOptions = {},
): Promise<string | null> {
  let newest: MainPushRun | undefined;
  if (workflows === undefined || !ciWorkflowMissingAt(repo, workflows)) {
    try {
      [newest] = await newestPushRuns(repo, branch, ghApi, options);
    } catch (error) {
      if (!isNotFoundAnswer(error)) throw error;
      if (workflows !== undefined) noteCiWorkflowMissing(repo, workflows);
    }
  }
  return newest?.head_sha ?? resolveDefaultBranchHead(repo, branch, ghApi);
}

export function resetMainRunsForTests(): void {
  reads.clear();
  began.clear();
  branches.clear();
  lists.clear();
  conditional.clear();
}
