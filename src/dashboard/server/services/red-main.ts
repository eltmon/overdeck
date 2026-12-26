/**
 * PAN-7272: what Overdeck does while `main` is red.
 *
 * - {@link redMainHold} is asked by every automatic merge, and by a merge that
 *   an agent asks for: nothing merges but a pull request that repairs `main`.
 *   An unknown verdict holds nothing.
 * - {@link runRedMainTick} says at the first red which merges came in since the
 *   last green commit, and lets GitHub run only the failed jobs again, once.
 *   Without that a flaky test would hold every merge for ever, because `main`
 *   gets no new run while nothing merges. A test that failed first and then
 *   passed gets an issue with a count.
 *
 * Overdeck also runs for other people, on repositories of their companies. So
 * {@link redMainRole} decides per project, for the hold and the patrol alike:
 *
 * - `act`: Overdeck merges there by itself, and no tracker owns the status of
 *   the tickets (PAN-7108). Everything above applies. Flaky-test issues need
 *   the project's tracker to be GitHub too; anywhere else they would lie where
 *   the team does not look.
 * - `show`: every other project with a GitHub repository. One activity entry
 *   names the red commit and the merges since the last green one, from what the
 *   dashboard knows anyway. No GitHub read, no write, no hold, no message.
 *
 * For `act` the state is read from GitHub; "said once" is the id of the activity
 * entry, "run again once" the newest attempt number of the run, "counted once" the
 * run id in the issue, and the daily limit the creation dates of the issues.
 *
 * All runs of the default branch share one concurrency group: GitHub keeps one of
 * them waiting and cancels it when another joins, and a re-run joins too. So
 * nothing runs again while a newer run is unfinished: that would cancel it, and
 * it may be the run of the repair. A re-run that was itself cancelled is not
 * tried again; a person is told instead.
 */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';

import { deriveProjectCi, type ProjectCiSnapshot } from '@overdeck/contracts';

import { emitActivityEntryOnce, emitActivityEntryOncePortable, type EmitActivityOptions } from '../../../lib/activity-logger.js';
import { isPeerDashboardProcess } from '../../../lib/boot-gates.js';
import { projectCiGhApi } from '../../../lib/ci/project-ci-github.js';
import {
  readFailedTests, readMainCiState, readMergesSince, readRepairBranches, repairsMain,
  type FailedTest, type MainCiState, type MainMerge, type MainRun, type RedMain,
} from '../../../lib/ci/red-main.js';
import { redMainRepairsKnown, setRedMainRepairs } from '../../../lib/ci/red-main-repairs.js';
import { projectHoldsForUat } from '../../../lib/cloister/auto-merge-policy.js';
import { manualMergeReason } from '../../../lib/cloister/manual-merge-reason.js';
import { findCommitAuthorConversation } from '../../../lib/cloister/feedback-commit-author.js';
import { hostGitEnv } from '../../../lib/git/folder-git.js';
import { runGh } from '../../../lib/github-quota/run-gh.js';
import { isFlywheelRequireUatBeforeMerge } from '../../../lib/overdeck/control-settings.js';
import { issueIdFromBranch } from '../../../lib/overdeck/derived-issue-state.js';
import { getProjectSync, listProjectsSync, resolveProjectFromIssueSync, type ProjectConfig } from '../../../lib/projects.js';
import { inferProjectForge } from '../../../lib/project-repos.js';
import { projectIssuePrefixes } from '../../../lib/project-tracker-type.js';
import { isShutdownDrainingSync } from '../../../lib/shutdown/drain-record.js';
import { projectStatusOwner } from '../../../lib/tracker/status-owner.js';
import { resolveTrackerType } from '../../../lib/tracker-utils.js';
import { isNoAnswer } from '../../../lib/github-quota/no-answer.js';
import { withNetworkLane } from '../../../lib/network/network-call.js';
import { readProjectCi } from './github-wait/project-ci-view.js';
import { forgetWatchedCi, heldRedCi, noteRecoveredWritten, recoveredWritten, resetRedMainWatchForTests, watchCi, watchPrText, watchRepairBranches, type CiAnswer } from './red-main-watch.js';

/** How old a verdict may be when a merge asks for it. */
const STATE_TTL_MS = 30_000;
/** Recovered runs older than this are history, not news. */
const RECOVERED_WINDOW_MS = 24 * 60 * 60_000;
/** More failed tests than this in one run is a broken run, not that many flaky tests. */
const MAX_FLAKY_TESTS_PER_RUN = 5;
/** New issues per repository in 24 hours. A bad day must not flood the tracker. */
export const MAX_NEW_ISSUES_PER_DAY = 3;
const DAY_MS = 24 * 60 * 60_000;
/** Requests for one re-run that GitHub may refuse before a person is told. */
const MAX_RERUN_REQUESTS = 3;
/** How long a flaky-test issue that could not be written waits for the next try. */
const FLAKY_RETRY_MS = 60 * 60_000;

const execFileAsync = promisify(execFile);

interface WatchedProject { key: string; path: string; repo: string; branch: string; role: 'act' | 'show'; filesIssues: boolean }

/** What Overdeck may do about a red default branch of this project. */
export function redMainRole(key: string, config: ProjectConfig, env: NodeJS.ProcessEnv = process.env): 'act' | 'show' | null {
  if (!config.github_repo) return null;
  const mergesByItself = config.workspace?.type !== 'polyrepo'
    && manualMergeReason({ env, workspaceType: config.workspace?.type, forge: () => inferProjectForge(config) ?? 'github' }) === null
    && !projectHoldsForUat(config, isFlywheelRequireUatBeforeMerge());
  // `projectStatusOwner` answers 'overdeck' for a Linear or Rally project that names a GitHub repository, because
  // GitHub wins when the tracker is resolved. Here a project that says `status_owner: tracker` is taken at its word.
  const trackerOwns = config.status_owner === 'tracker' || projectStatusOwner(key, config) === 'tracker';
  return mergesByItself && !trackerOwns ? 'act' : 'show';
}

function watched(key: string, config: ProjectConfig | null | undefined): WatchedProject | null {
  const role = config ? redMainRole(key, config) : null;
  if (!config?.github_repo || !role) return null;
  return {
    key, role, path: config.path, repo: config.github_repo, branch: config.workspace?.default_branch ?? 'main',
    filesIssues: role === 'act' && (config.tracker === undefined || config.tracker === 'github') && resolveTrackerType(`${projectIssuePrefixes(key, config)[0]}-1`) === 'github',
  };
}

const states = new Map<string, { at: number; answer: Promise<CiAnswer> }>();
/** The last read failure that was logged, by project. */
const readFailures = new Map<string, string>();

/** One read per project and 30 s, shared by everyone who asks. A failed read is `unknown`. */
function askMainCi(project: WatchedProject): Promise<CiAnswer> {
  const cached = states.get(project.key);
  if (cached && Date.now() - cached.at < STATE_TTL_MS) return cached.answer;
  const answer = readMainCiState(project.repo, project.branch, projectCiGhApi).then((state): CiAnswer => {
    readFailures.delete(project.key);
    return { state };
  }, (error: unknown): CiAnswer => {
    const why = error instanceof Error ? error.message : String(error);
    // Once per reason: a project without the CI workflow answers the same every minute.
    if (readFailures.get(project.key) !== why) console.warn(`[red-main] ${project.key}: could not read CI of ${project.branch}: ${why}`);
    readFailures.set(project.key, why);
    return { state: { verdict: { kind: 'unknown' }, recovered: [], settled: [] }, error };
  });
  states.set(project.key, { at: Date.now(), answer });
  return answer;
}

const mainCiState = async (project: WatchedProject): Promise<MainCiState> => (await askMainCi(project)).state;

/** The patrol's look: it reads GitHub only after something about the branch moved (PAN-7396). */
const watchedCiState = (project: WatchedProject): Promise<MainCiState> => watchCi(project, readProjectCi(project.key), () => askMainCi(project));

/**
 * The verdict for a merge that would start now: a red that nothing moved since
 * keeps it waiting without a read; anything else is asked from GitHub, in the
 * foreground. `null`: GitHub did not answer, so nobody knows.
 */
async function verdictForMerge(project: WatchedProject): Promise<MainCiState['verdict'] | null> {
  const held = heldRedCi(project, readProjectCi(project.key));
  if (held) return held.verdict;
  return withNetworkLane('foreground', async () => {
    const shared = states.get(project.key);
    // A read that a patrol was refused is no answer for a merge.
    if (shared && (await shared.answer).error !== undefined && states.get(project.key) === shared) states.delete(project.key);
    const { state, error } = await askMainCi(project);
    return error !== undefined && isNoAnswer(error) ? null : state.verdict;
  });
}

const noAnswerSentence = (branch: string): string => `waits because GitHub does not say now whether ${branch} is red`;

export interface RedMainHoldDeps {
  project?: (issueId: string) => WatchedProject | null;
  state?: (project: WatchedProject) => Promise<MainCiState>;
  /** Title and text of the pull request. */
  prText?: (repo: string, number: number) => Promise<string>;
}

async function defaultPrText(repo: string, number: number): Promise<string> {
  return watchPrText(repo, number, () => withNetworkLane('foreground', async () => {
    const pr = await projectCiGhApi(`repos/${repo}/pulls/${number}`) as { title?: string; body?: string | null };
    return `${pr.title ?? ''}\n${pr.body ?? ''}`;
  }));
}

function projectOf(issueId: string): WatchedProject | null {
  const key = resolveProjectFromIssueSync(issueId)?.projectKey;
  return key ? watched(key, getProjectSync(key)) : null;
}

/** Only where Overdeck acts does a red branch hold anything. */
const acting = (project: WatchedProject | null): WatchedProject | null => (project?.role === 'act' ? project : null);

/** The one sentence that a held merge shows. */
export function holdSentence(red: RedMain, branch: string): string {
  return `waits because ${branch} is red since ${red.sha.slice(0, 9)}${red.rechecking ? ' and is being checked again' : red.newerRun ? ' and a newer run is checking it' : ''}; only a pull request that repairs it merges now (${red.url})`;
}

/**
 * Why a merge of this pull request waits, or null. Never throws. A CI state that cannot be read holds nothing, no
 * answer at all holds it, and once main is known to be red, so does a text that cannot be read (PAN-7396).
 */
export async function redMainHold(issueId: string, prNumber: number | null | undefined, deps: RedMainHoldDeps = {}): Promise<string | null> {
  try {
    const project = acting((deps.project ?? projectOf)(issueId));
    if (!project) return null;
    const verdict = deps.state ? (await deps.state(project)).verdict : await verdictForMerge(project);
    if (!verdict) return noAnswerSentence(project.branch);
    if (verdict.kind !== 'red' || verdict.quiet) return null;
    if (prNumber) {
      const text = await (deps.prText ?? defaultPrText)(project.repo, prNumber).catch(() => null);
      if (text === null) return `${holdSentence(verdict, project.branch)}, and GitHub does not say now whether this one does`;
      if (repairsMain(text, verdict)) return null;
    }
    return holdSentence(verdict, project.branch);
  } catch (err) {
    console.warn(`[red-main] ${issueId}: could not tell whether to hold: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

/**
 * PAN-7396: the hold of a red that the patrol has read and nothing moved since,
 * without a read. Null says nothing: ask {@link redMainHold} before a merge.
 */
export async function knownRedMainHold(issueId: string, prNumber: number | null | undefined): Promise<string | null> {
  const project = acting(projectOf(issueId));
  return project && heldRedCi(project, readProjectCi(project.key)) ? redMainHold(issueId, prNumber) : null;
}

/** {@link redMainHold} for a whole project: a batch repairs nothing by itself. */
export async function redMainProjectHold(projectKey: string): Promise<string | null> {
  const project = acting(watched(projectKey, getProjectSync(projectKey)));
  if (!project) return null;
  const verdict = await verdictForMerge(project);
  if (!verdict) return noAnswerSentence(project.branch);
  return verdict.kind === 'red' && !verdict.quiet ? holdSentence(verdict, project.branch) : null;
}

/** How long a merge waits for the first look at a project. A project whose CI cannot be read must not wait for ever. */
const FIRST_LOOK_MS = 10 * 60_000;
const firstLookAsked = new Map<string, number>();

/**
 * True while nobody knows yet whether this issue repairs a red `main`: the
 * patrol has not read the project's CI since the dashboard started. The executor
 * asks before it blocks a row as "belongs to a batch", because a blocked row is
 * scheduled again, with a second cooldown.
 */
export function redMainRepairUnknown(issueId: string, now = Date.now()): boolean {
  const project = acting(projectOf(issueId));
  if (!project || redMainRepairsKnown(project.key)) return false;
  const since = firstLookAsked.get(project.key) ?? now;
  firstLookAsked.set(project.key, since);
  return now - since < FIRST_LOOK_MS;
}

export interface RedMainTickDeps {
  projects?: () => WatchedProject[];
  state?: (project: WatchedProject) => Promise<MainCiState>;
  failedTests?: (repo: string, runId: number, attempt: number) => Promise<FailedTest[]>;
  merges?: (repo: string, red: RedMain, tests: readonly FailedTest[]) => Promise<MainMerge[]>;
  /** The branches of the open pull requests that repair the red run. */
  repairBranches?: (repo: string, red: RedMain) => Promise<string[]>;
  /** `new` when this id was not said before, `known` when it was, `failed` when nothing was written. */
  announce?: (id: string, message: string, options: { needsYou: boolean; link?: string }) => Promise<'new' | 'known' | 'failed'>;
  /** Puts an entry that was taken out of Needs you back into it. False when nothing was written. */
  repeat?: (id: string, message: string, link: string) => Promise<boolean>;
  /** Takes an entry out of Needs you, also when it was never there. */
  clear?: (id: string, message: string) => Promise<boolean>;
  /** Messages the live author of a merge, or who started it. */
  tell?: (project: WatchedProject, merge: MainMerge, message: string) => Promise<void>;
  rerunFailedJobs?: (repo: string, runId: number) => Promise<void>;
  /** `limit`: no new issue, because this repository got its number for today. */
  recordFlaky?: (repo: string, run: MainRun, test: FailedTest) => Promise<'written' | 'limit'>;
  /** The dashboard's own CI record of the project, for `show`. */
  knownCi?: (projectKey: string) => ProjectCiSnapshot | null;
  /** The subjects of the commits in a range of the local repository, newest first, for `show`. */
  localLog?: (path: string, range: readonly string[]) => Promise<string[]>;
  now?: () => number;
}

async function readLog(path: string): Promise<string> {
  return (await runGh(['api', path], { caller: 'ci-repair', timeout: 30_000, maxBuffer: 16 * 1024 * 1024 })).stdout;
}

async function defaultAnnounce(id: string, message: string, options: { needsYou: boolean; link?: string }): Promise<'new' | 'known' | 'failed'> {
  const outcome = await emitActivityEntryOncePortable({
    id, message, source: 'cloister', level: options.needsYou || id.startsWith('red-main-seen:') ? 'warn' : 'success', audience: 'feed',
    ...(options.needsYou ? { needsYou: true } : {}), ...(options.link ? { details: JSON.stringify({ url: options.link }) } : {}),
  });
  return outcome === 'duplicate' ? 'known' : outcome === 'failed' ? 'failed' : 'new';
}

/**
 * Writes the row again under its id, and answers only once it is stored: the dashboard's `appendAsync` resolves
 * for a failed batch too (PAN-7347). The key is fresh, so the row is no repeat of the earlier one.
 */
const writeAgain = async (entry: EmitActivityOptions & { id: string }): Promise<boolean> =>
  await emitActivityEntryOnce(entry, randomUUID()) === 'appended';

const defaultRepeat = (id: string, message: string, link: string): Promise<boolean> =>
  writeAgain({ id, message, source: 'cloister', level: 'warn', audience: 'feed', needsYou: true, details: JSON.stringify({ url: link }) });

const defaultClear = (id: string, message: string): Promise<boolean> =>
  writeAgain({ id, message, source: 'cloister', level: 'success', audience: 'diagnostic' });

/** Loaded on the first message: it pulls in the agent runtime. */
let messaging: Promise<typeof import('../../../lib/agents/messaging.js')> | undefined;

async function defaultTell(project: WatchedProject, merge: MainMerge, message: string): Promise<void> {
  const issueId = /^[A-Z][A-Z0-9]*-\d+/.exec(merge.title)?.[0] ?? `${project.key}-0`;
  const session = await findCommitAuthorConversation(issueId, { readTrailers: async () => merge.conversations, projectKey: project.key });
  if (!session) return;
  messaging ??= import('../../../lib/agents/messaging.js');
  await (await messaging).messageAgent(session, message, 'red-main');
}

async function defaultRerunFailedJobs(repo: string, runId: number): Promise<void> {
  await runGh(['api', '--method', 'POST', `repos/${repo}/actions/runs/${runId}/rerun-failed-jobs`], { caller: 'ci-repair', timeout: 20_000 });
}

const testLabel = (test: FailedTest): string => (test.file ? `${test.file}${test.name ? ` › ${test.name}` : ''}` : `job ${test.job}`);

/** The issue text for a flaky test. The runs are the count, so a run is never counted twice. */
export function flakyIssueBody(test: FailedTest, repo: string, runIds: readonly string[], related: readonly number[] = []): string {
  return [
    `<!-- overdeck-flaky-main runs=${runIds.join(',')} -->`,
    `\`${testLabel(test)}\` failed on \`main\` and passed when only the failed jobs ran again.`,
    '',
    `**Count: ${runIds.length}**`,
    ...runIds.map((id) => `- https://github.com/${repo}/actions/runs/${id}`),
    ...(related.length > 0 ? ['', `Issues that name this test file already: ${related.map((number) => `#${number}`).join(', ')}. Look there first: the cause may be known, or repaired.`] : []),
    '',
    'Overdeck writes this list (PAN-7272). It opens the issue again when the test fails that way after it was closed.',
  ].join('\n');
}

type Gh = (args: string[]) => Promise<string>;
const defaultGh: Gh = async (args) => (await runGh(args, { caller: 'ci-repair', timeout: 20_000, maxBuffer: 8 * 1024 * 1024 })).stdout;

/** The issues this process opened, by repository. */
const created = new Map<string, Array<{ title: string; at: number }>>();

/** One issue per test. Its title is its key. */
export async function recordFlakyTest(repo: string, run: Pick<MainRun, 'id'>, test: FailedTest, gh: Gh = defaultGh, now = Date.now()): Promise<'written' | 'limit'> {
  const title = `Flaky on main: ${testLabel(test)}`.slice(0, 240);
  const listed = (JSON.parse(await gh(['issue', 'list', '--repo', repo, '--state', 'all', '--search', '"Flaky on main" in:title', '--limit', '200', '--json', 'number,title,body,state,createdAt'])) as Array<{ number: number; title: string; body: string; state: string; createdAt: string }>);
  const known = listed.find((issue) => issue.title === title);
  if (!known) {
    // The search answers late, so issues of this process count too.
    const mine = (created.get(repo) ?? []).filter((issue) => now - issue.at < DAY_MS);
    const today = new Set([...mine, ...listed.filter((issue) => now - Date.parse(issue.createdAt) < DAY_MS)].map((issue) => issue.title));
    if (today.size >= MAX_NEW_ISSUES_PER_DAY) return 'limit';
    // People name such an issue in their own words, so it is found by the test file, and only pointed at.
    const file = test.file?.split('/').pop()?.replace(/\.(?:test|spec)\.[cm]?[jt]sx?$/, '');
    const related = file ? (JSON.parse(await gh(['issue', 'list', '--repo', repo, '--state', 'all', '--search', `"${file}" in:title,body`, '--limit', '5', '--json', 'number'])) as Array<{ number: number }>).map((issue) => issue.number) : [];
    await gh(['issue', 'create', '--repo', repo, '--title', title, '--body', flakyIssueBody(test, repo, [String(run.id)], related)]);
    created.set(repo, [...mine, { title, at: now }]);
    return 'written';
  }
  const runs = /<!-- overdeck-flaky-main runs=([\d,]*) -->/.exec(known.body)?.[1]?.split(',').filter(Boolean) ?? [];
  if (runs.includes(String(run.id))) return 'written';
  // Opened first: the run in the text says that nothing is left to do.
  if (known.state.toUpperCase() === 'CLOSED') await gh(['issue', 'reopen', String(known.number), '--repo', repo]);
  await gh(['issue', 'edit', String(known.number), '--repo', repo, '--body', flakyIssueBody(test, repo, [...runs, String(run.id)], [...known.body.matchAll(/#(\d+)(?=[^\n]*Look there first)/g)].map((match) => Number(match[1])))]);
  return 'written';
}

function redMessage(project: WatchedProject, red: RedMain, tests: readonly FailedTest[], merges: readonly MainMerge[], first: boolean): string {
  const failed = tests.length > 0 ? tests.slice(0, 5).map(testLabel).join('; ') : 'unknown';
  const list = merges.map((merge) => `#${merge.number} ${merge.title}${merge.nearness === 2 ? ' (changed the failed test)' : merge.nearness === 1 ? ' (changed files near it)' : ''}`).join('; ');
  return `${project.key}: ${project.branch} is red since ${red.sha.slice(0, 9)}${!first ? ' and failed again, so it is no flaky test' : red.newerRun ? ', and a newer run is checking it' : ', being checked again'}. Failed: ${failed}. `
    + `Merges since the last green run: ${list || 'none found'}. Automatic merges wait for a pull request that names the run or says "Repairs main". ${red.url}`;
}

/** Recovered runs already written down by this process. */
const recorded = new Set<string>();
/** Projects seen red by this process, with the red commit. */
const seenRed = new Map<string, string>();
/** Projects whose old entries this process has cleared since the last red. */
const clearedEntries = new Set<string>();
/** Requests for a re-run, by run. A re-run that GitHub accepted counts as all of them. */
const rerunRequests = new Map<string, number>();
/** Why GitHub did not start a re-run, once no more is asked for, by run. */
const rerunRefused = new Map<string, string>();
/** When a flaky-test issue that could not be written is tried again, by run. */
const flakyRetryAt = new Map<string, number>();
/** The entry that this process left in Needs you, by project; '' when it left none. Unset after a restart. */
const standing = new Map<string, string>();
/** What this process wrote into Needs you, or could not take out of it, by project. */
const uncleared = new Map<string, Set<string>>();
/** Projects whose `main` is red while nobody works there. */
const quietRed = new Map<string, QuietRedMain>();
let ticking = false;

export interface QuietRedMain { sha: string; url: string; since: string | null }

/** For the project page: the one place that names a red `main` nobody works on (PAN-7331). */
export const quietRedMain = (projectKey: string): QuietRedMain | null => quietRed.get(projectKey) ?? null;

/** Test seam. */
export function _resetRedMainForTests(): void {
  resetRedMainWatchForTests();
  states.clear();
  recorded.clear();
  seenRed.clear();
  created.clear();
  lastGreen.clear();
  readFailures.clear();
  clearedEntries.clear();
  rerunRequests.clear();
  rerunRefused.clear();
  firstLookAsked.clear();
  flakyRetryAt.clear();
  standing.clear();
  uncleared.clear();
  quietRed.clear();
}

/** The last commit this process saw green, by project, for `show`. */
const lastGreen = new Map<string, string>();

async function defaultLocalLog(path: string, range: readonly string[]): Promise<string[]> {
  const { stdout } = await execFileAsync('git', ['log', '--first-parent', '--format=%s', '--max-count=50', ...range, '--'], { cwd: path, env: await hostGitEnv(path), encoding: 'utf-8', timeout: 15_000 });
  return stdout.split('\n').filter(Boolean);
}

/** `show`: one entry per red commit, from the dashboard's own CI record and the local git log. */
async function showProject(project: WatchedProject, deps: RedMainTickDeps): Promise<void> {
  const record = (deps.knownCi ?? readProjectCi)(project.key);
  const suites = Object.values(record?.suites ?? {});
  if (!record || suites.length === 0) return;
  const red = suites.some((suite) => ['failure', 'timed_out'].includes(suite.conclusion?.toLowerCase() ?? ''));
  if (!red) {
    if (suites.every((suite) => ['success', 'skipped', 'neutral'].includes(suite.conclusion?.toLowerCase() ?? ''))) lastGreen.set(project.key, record.headSha);
    return;
  }
  const id = `red-main-seen:${project.repo}:${record.headSha}`;
  if (recorded.has(id)) return;
  const green = lastGreen.get(project.key);
  const subjects = await (deps.localLog ?? defaultLocalLog)(project.path, green ? [`${green}..${record.headSha}`] : ['-1', record.headSha]).catch(() => []);
  const merges = subjects.filter((subject) => /#\d+/.test(subject)).slice(0, 20);
  const list = merges.length === 0 ? 'The merges are not known here.'
    : `${green ? 'Merges since the last green run' : 'The last green run is not known; the newest merge'}: ${merges.join('; ')}.`;
  const { href } = deriveProjectCi(record);
  const said = await (deps.announce ?? defaultAnnounce)(id, `${project.key}: ${project.branch} is red at ${record.headSha.slice(0, 9)}. ${list} ${href}`, { needsYou: false, link: href });
  if (said !== 'failed') recorded.add(id);
}

const RED_ENTRIES = ['first', 'again', 'unfinished'] as const;
const redEntryId = (project: WatchedProject, runId: number, entry: (typeof RED_ENTRIES)[number]): string => `red-main:${project.repo}:${runId}:${entry}`;

/** A run runs again after its first failure only, and only when that cancels no newer run. */
const mayRunAgain = (verdict: MainCiState['verdict']): verdict is RedMain =>
  verdict.kind === 'red' && !verdict.again && verdict.runAttempt === verdict.attempt && !verdict.rechecking && !verdict.newerRun;

/** Why a red run gets no second verdict by itself, or null. */
function noSecondVerdict(project: WatchedProject, red: RedMain): string | null {
  if (red.runAttempt > red.attempt && !red.rechecking && !red.newerRun) return 'the second check was cancelled before it finished';
  return mayRunAgain(red) ? rerunRefused.get(`${project.repo}:${red.runId}`) ?? null : null;
}

const unclearedOf = (project: WatchedProject): Set<string> => {
  const known = uncleared.get(project.key) ?? new Set<string>();
  uncleared.set(project.key, known);
  return known;
};

/** Takes these entries, and those left from earlier looks, out of Needs you, but for one. What cannot be written waits for the next look. */
async function clearRedEntries(project: WatchedProject, ids: readonly string[], keep: string, message: string, deps: RedMainTickDeps): Promise<boolean> {
  const left = unclearedOf(project);
  let all = true;
  for (const id of new Set([...ids, ...left])) {
    if (id === keep) continue;
    if (await (deps.clear ?? defaultClear)(id, message)) left.delete(id);
    else {
      left.add(id);
      all = false;
    }
  }
  return all;
}

/** The one re-run of a red run. Answers why there is no second verdict and will be none, or null. */
async function checkAgain(project: WatchedProject, red: RedMain, deps: RedMainTickDeps): Promise<string | null> {
  const why = noSecondVerdict(project, red);
  if (why || !mayRunAgain(red)) return why;
  const key = `${project.repo}:${red.runId}`;
  const asked = rerunRequests.get(key) ?? 0;
  if (asked >= MAX_RERUN_REQUESTS) return null;
  // The verdict is up to 30 s old, and a merge starts a run at once.
  states.delete(project.key);
  const { verdict: now } = await (deps.state ?? mainCiState)(project);
  if (!mayRunAgain(now) || now.runId !== red.runId) return null;
  try {
    await (deps.rerunFailedJobs ?? defaultRerunFailedJobs)(project.repo, red.runId);
    rerunRequests.set(key, MAX_RERUN_REQUESTS);
    return null;
  } catch (err) {
    rerunRequests.set(key, asked + 1);
    if (asked + 1 < MAX_RERUN_REQUESTS) throw err;
    const why = `GitHub did not start the second check (${err instanceof Error ? err.message : String(err)})`;
    rerunRefused.set(key, why);
    return why;
  } finally {
    states.delete(project.key);
    forgetWatchedCi(project.key);
  }
}

async function watchProject(project: WatchedProject, deps: RedMainTickDeps): Promise<void> {
  if (project.role === 'show') {
    quietRed.delete(project.key);
    return showProject(project, deps);
  }
  const failedTests = deps.failedTests ?? ((repo, runId, attempt) => readFailedTests(repo, runId, attempt, projectCiGhApi, readLog));
  const announce = deps.announce ?? defaultAnnounce;
  const { verdict, recovered, settled } = await (deps.state ?? watchedCiState)(project);
  /** Every entry that can stand: after a restart nobody knows which one does. */
  const allEntries = [...(verdict.kind === 'red' ? [verdict.runId] : []), ...settled].flatMap((runId) => RED_ENTRIES.map((entry) => redEntryId(project, runId, entry)));

  if (verdict.kind === 'red' && verdict.quiet) {
    quietRed.set(project.key, verdict.first);
    setRedMainRepairs(project.key, []);
    seenRed.delete(project.key);
    clearedEntries.delete(project.key);
    await clearRedEntries(project, standing.has(project.key) ? [] : allEntries, '', `${project.key}: nobody works on ${project.branch} now.`, deps);
    standing.set(project.key, '');
    // Somebody may run an old run again: that is no news here either.
    return;
  } else if (verdict.kind === 'red') {
    quietRed.delete(project.key);
    seenRed.set(project.key, verdict.sha);
    clearedEntries.delete(project.key);
    const first = !verdict.again;
    // Before the rest: the route of a repair must not wait for the logs. A failed read keeps the last answer.
    await (deps.repairBranches ?? ((repo, red) => watchRepairBranches(repo, red.runId, () => readRepairBranches(repo, red, projectCiGhApi))))(project.repo, verdict)
      .then((branches) => setRedMainRepairs(project.key, branches.flatMap((branch) => issueIdFromBranch(branch) ?? [])))
      .catch((err: unknown) => console.warn(`[red-main] ${project.key}: could not read which pull requests repair ${project.branch}: ${err instanceof Error ? err.message : String(err)}`));

    const before = standing.get(project.key);
    let current = before;
    /**
     * Writes the entry that stands from now on. `known` says only that it was written once: it may have been
     * cleared since, also before a restart, so it is written again.
     */
    const stand = async (id: string, message: string, repeat = true): Promise<'new' | 'known' | 'failed'> => {
      const said = await announce(id, message, { needsYou: true, link: verdict.url });
      if (said === 'failed' || (said === 'known' && !repeat)) return said;
      if (said === 'known' && !await (deps.repeat ?? defaultRepeat)(id, message, verdict.url)) return 'failed';
      unclearedOf(project).add(id);
      current = id;
      return said;
    };
    const id = redEntryId(project, verdict.runId, first ? 'first' : 'again');
    const unfinishedId = redEntryId(project, verdict.runId, 'unfinished');
    if (before !== id && !(before === unfinishedId && noSecondVerdict(project, verdict))) {
      const tests = await failedTests(project.repo, verdict.runId, verdict.attempt);
      const merges = await (deps.merges ?? ((repo, red, failed) => readMergesSince(repo, red, failed, projectCiGhApi)))(project.repo, verdict, tests);
      const message = redMessage(project, verdict, tests, merges, first);
      // Not written: the next look says it again. The re-run below does not wait for that.
      // When "nobody checks it again" follows below, a known first entry need not come back for a moment.
      if (await stand(id, message, !noSecondVerdict(project, verdict)) === 'new') {
        // Not awaited: a conversation that does not answer must not hold up the re-run, or the next look.
        void Promise.all(merges.map((merge) => (deps.tell ?? defaultTell)(project, merge, `${message}\n\nYour pull request #${merge.number} is one of these merges. If it is the cause, repair ${project.branch} with a pull request that says "Repairs main".`)
          .catch((err: unknown) => console.warn(`[red-main] #${merge.number}: could not tell its conversation: ${err instanceof Error ? err.message : String(err)}`))));
      }
    }
    try {
      const unfinished = await checkAgain(project, verdict, deps);
      if (unfinished && current !== unfinishedId) {
        await stand(unfinishedId, `${project.key}: ${project.branch} is still red since ${verdict.sha.slice(0, 9)}, because ${unfinished}. Overdeck does not start another one. Automatic merges wait until you run the failed jobs again on GitHub, or a pull request that says "Repairs main" merges. ${verdict.url}`);
      }
    } finally {
      // One entry per red branch: what stood before leaves once the new one is written.
      if (current !== undefined) {
        standing.set(project.key, current);
        await clearRedEntries(project, before === undefined ? allEntries : [], current, `${project.key}: a newer entry says how ${project.branch} is.`, deps);
      }
    }
  } else if (verdict.kind === 'green') {
    setRedMainRepairs(project.key, []);
    quietRed.delete(project.key);
    const was = seenRed.get(project.key);
    // What could not be written is said at the next look.
    if (was && await announce(`red-main-ended:${project.repo}:${was}`, `${project.key}: ${project.branch} is green again at ${verdict.sha.slice(0, 9)}. Automatic merges go on.`, { needsYou: false }) !== 'failed') seenRed.delete(project.key);
    // Also after a restart: the entry may be older than this process.
    if (!clearedEntries.has(project.key)) {
      if (await clearRedEntries(project, allEntries, '', `${project.key}: ${project.branch} is green again.`, deps)) {
        clearedEntries.add(project.key);
        standing.set(project.key, '');
      }
    }
  }

  for (const run of recovered) {
    const key = `recovered:${project.repo}:${run.id}`;
    const now = (deps.now ?? Date.now)();
    if (recorded.has(key) || recoveredWritten(key) || now - Date.parse(run.updated_at) > RECOVERED_WINDOW_MS || now < (flakyRetryAt.get(key) ?? 0)) continue;
    // Set before the logs are read, so a write that keeps failing does not load them every minute.
    flakyRetryAt.set(key, now + FLAKY_RETRY_MS);
    // The attempt that failed is the newest before the green one, unless that was cancelled.
    let tests: FailedTest[] = [];
    for (let attempt = (run.run_attempt ?? 1) - 1; attempt >= 1 && tests.length === 0; attempt -= 1) tests = await failedTests(project.repo, run.id, attempt);
    let said: 'new' | 'known' | 'failed' = 'known';
    if (tests.length <= MAX_FLAKY_TESTS_PER_RUN) {
      const unwritten: FailedTest[] = [];
      for (const test of tests) {
        if (!project.filesIssues || await (deps.recordFlaky ?? recordFlakyTest)(project.repo, run, test) === 'limit') unwritten.push(test);
      }
      if (unwritten.length > 0) {
        const why = project.filesIssues ? `, because ${project.repo} got ${MAX_NEW_ISSUES_PER_DAY} such issues today` : '';
        said = await announce(`red-main-flaky:${project.repo}:${run.id}`, `${project.key}: failed on ${project.branch} and passed when it ran again: ${unwritten.map(testLabel).join('; ')}. No issue was opened${why}. ${run.html_url}`, { needsYou: false, link: run.html_url });
      }
    } else said = await announce(`red-main-recovered:${project.repo}:${run.id}`, `${project.key}: ${tests.length} tests failed on ${project.branch} and passed when they ran again. That many point to the run, not to the tests: ${run.html_url}`, { needsYou: true, link: run.html_url });
    if (said !== 'failed') {
      recorded.add(key);
      noteRecoveredWritten(key);
    }
  }
}

/** One look at every watched project. One project's failure never stops the others. */
export async function runRedMainTick(deps: RedMainTickDeps = {}): Promise<void> {
  if (ticking || isPeerDashboardProcess() || isShutdownDrainingSync()) return;
  ticking = true;
  try {
    const projects = (deps.projects ?? (() => listProjectsSync().flatMap(({ key, config }) => watched(key, config) ?? [])))();
    for (const project of projects) {
      await watchProject(project, deps).catch((err: unknown) =>
        console.warn(`[red-main] ${project.key}: ${err instanceof Error ? err.message : String(err)}`));
    }
  } finally {
    ticking = false;
  }
}
