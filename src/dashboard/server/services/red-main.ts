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
 * One activity entry per red run says what happens about it ({@link redState}). It
 * asks for a person only when nothing checks the run again and nobody repairs it (PAN-7478).
 *
 * Overdeck also runs for other people, on repositories of their companies. So
 * {@link redMainRole} decides per project, for the hold and the patrol alike:
 *
 * - `act`: Overdeck merges there by itself, no tracker owns the status of
 *   the tickets (PAN-7108), and no other dashboard is responsible (PAN-7850). Everything above applies. Flaky-test issues need
 *   the project's tracker to be GitHub too; anywhere else they would lie where
 *   the team does not look.
 * - `show`: every other project with a GitHub repository. One activity entry
 *   names the red commit and the merges since the last green one, from what the
 *   dashboard knows anyway. No GitHub read, no write, no hold, no message.
 *
 * The patrol also only shows a project of others, where the user cannot push
 * (PAN-8099): nobody here can repair it. The hold stays, so a merge that the
 * GitHub App makes there still waits for a red `main`.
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

import { deriveProjectCi, RED_MAIN_ENTRY_NAMES, redMainEntryId, type ProjectCiSnapshot, type RedMainEntryName } from '@overdeck/contracts';

import { emitActivityEntryOnce, emitActivityEntryOncePortable, type EmitActivityOptions } from '../../../lib/activity-logger.js';
import { isPeerDashboardProcess } from '../../../lib/boot-gates.js';
import { projectCiGhApi } from '../../../lib/ci/project-ci-github.js';
import {
  isLiveRepair, readFailedTests, readMainCiState, readMergesSince, readRepairs, repairsMain,
  type FailedTest, type MainCiState, type MainMerge, type MainRepair, type MainRun, type RedMain,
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
import { ticketsNameOf } from '../../../lib/projects/issues-repo.js';
import { projectStaysLocal } from '../../../lib/projects/stays-local.js';
import { inferProjectForge } from '../../../lib/project-repos.js';
import { isProjectOurs } from '../../../lib/projects/responsible.js';
import { projectIssuePrefixes } from '../../../lib/project-tracker-type.js';
import { isShutdownDrainingSync } from '../../../lib/shutdown/drain-record.js';
import { projectStatusOwner } from '../../../lib/tracker/status-owner.js';
import { resolveTrackerType } from '../../../lib/tracker-utils.js';
import { MAIN_RUNS_STANDING_MS, mainRunsChanged, resetMainRunsForTests } from '../../../lib/ci/main-runs.js';
import { isNoAnswer } from '../../../lib/github-quota/no-answer.js';
import { withNetworkLane } from '../../../lib/network/network-call.js';
import { readProjectCi, readShownProjectCi } from './github-wait/project-ci-view.js';
import { isProjectOfOthers } from './project-repositories.js';
import { forgetWatchedCi, heldRedCi, noteRecoveredWritten, recoveredWritten, resetRedMainWatchForTests, watchCi, watchPrText, watchRepairs, type CiAnswer } from './red-main-watch.js';
import { RALLY_ID } from '../../../lib/issue-id-pattern.js';

/** How old a verdict may be for everybody but a merge. */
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
/** How long an author who got the message has, before a person is asked. */
const AUTHOR_TIME_MS = 30 * 60_000;
/** How long the patrol waits to hear whether an author got it. */
const TELL_WAIT_MS = 20_000;

const execFileAsync = promisify(execFile);

/** `repo` has the branch and its runs; `ticketsRepo` gets the issues of flaky tests (PAN-8020). */
interface WatchedProject { key: string; path: string; repo: string; ticketsRepo: string | null; branch: string; role: 'act' | 'show'; filesIssues: boolean; isOfOthers?: boolean }

/** What Overdeck may do about a red default branch of this project. */
export function redMainRole(key: string, config: ProjectConfig, env: NodeJS.ProcessEnv = process.env): 'act' | 'show' | null {
  if (!config.github_repo || projectStaysLocal(config)) return null;
  const mergesByItself = config.workspace?.type !== 'polyrepo'
    && manualMergeReason({ env, workspaceType: config.workspace?.type, forge: () => inferProjectForge(config) ?? 'github' }) === null
    && !projectHoldsForUat(config, isFlywheelRequireUatBeforeMerge());
  // `projectStatusOwner` answers 'overdeck' for a Linear or Rally project that names a GitHub repository, because
  // GitHub wins when the tracker is resolved. Here a project that says `status_owner: tracker` is taken at its word.
  const trackerOwns = config.status_owner === 'tracker' || projectStatusOwner(key, config) === 'tracker';
  return mergesByItself && !trackerOwns && isProjectOurs(key) ? 'act' : 'show';
}

function watched(key: string, config: ProjectConfig | null | undefined): WatchedProject | null {
  const role = config ? redMainRole(key, config) : null;
  if (!config?.github_repo || !role) return null;
  const ticketsRepo = ticketsNameOf(config);
  return {
    key, role, path: config.path, repo: config.github_repo, ticketsRepo, branch: config.workspace?.default_branch ?? 'main',
    filesIssues: role === 'act' && ticketsRepo !== null && (config.tracker === undefined || config.tracker === 'github') && resolveTrackerType(`${projectIssuePrefixes(key, config)[0]}-1`) === 'github',
  };
}

/** `merge`: the issue whose merge read it. */
const states = new Map<string, { at: number; merge: string | null; answer: Promise<CiAnswer> }>();
/** The last read failure that was logged, by project. */
const readFailures = new Map<string, string>();

/**
 * One read per project and 30 s, shared by everyone who asks. A merge (`live`) takes only its own: main can turn red
 * after the read of another one. It is known by its issue (`merge`), because the queue asks before the merge begins.
 * A failed read is `unknown`.
 */
function askMainCi(project: WatchedProject, { live = false, merge = null }: { live?: boolean; merge?: string | null } = {}): Promise<CiAnswer> {
  const cached = states.get(project.key);
  if (cached && Date.now() - cached.at < STATE_TTL_MS && (!live || (merge !== null && cached.merge === merge))) return cached.answer;
  const answer = readMainCiState(project.repo, project.branch, projectCiGhApi, Date.now(), { live }).then((state): CiAnswer => {
    readFailures.delete(project.key);
    return { state };
  }, (error: unknown): CiAnswer => {
    const why = error instanceof Error ? error.message : String(error);
    // Once per reason: a project without the CI workflow answers the same every minute.
    if (readFailures.get(project.key) !== why) console.warn(`[red-main] ${project.key}: could not read CI of ${project.branch}: ${why}`);
    readFailures.set(project.key, why);
    return { state: { verdict: { kind: 'unknown' }, recovered: [], settled: [] }, error };
  });
  states.set(project.key, { at: Date.now(), merge, answer });
  return answer;
}

const mainCiState = async (project: WatchedProject): Promise<MainCiState> => (await askMainCi(project)).state;

/** Nobody knows after a start whether the branch was red, so the first look takes only a list that is this new. */
const FIRST_LIST_MS = 2 * 60_000;
const notInTheList = (): Promise<never> => Promise.reject(new Error('the list does not say it'));

/**
 * PAN-7576: the list that somebody else read answers the patrol while nothing changed. It only ever says that there is
 * nothing to tell: for a red, the end of a red and anything that needs more than the list, GitHub is read.
 */
async function askForLook(project: WatchedProject, last: MainCiState | undefined): Promise<CiAnswer> {
  if (last?.verdict.kind !== 'red') {
    const state = await readMainCiState(project.repo, project.branch, notInTheList, Date.now(), { standingMs: last ? MAIN_RUNS_STANDING_MS : FIRST_LIST_MS }).catch(() => null);
    if (state && state.verdict.kind === 'green') return { state };
  }
  return askMainCi(project);
}

/** The patrol's look: it reads GitHub only after something about the branch moved (PAN-7396). */
const watchedCiState = (project: WatchedProject): Promise<MainCiState> => watchCi(project, readProjectCi(project.key), (last) => askForLook(project, last));

/**
 * The verdict for a merge that would start now: a red that nothing moved since
 * keeps it waiting without a read; anything else is asked from GitHub, in the
 * foreground. `null`: GitHub did not answer, so nobody knows.
 */
async function verdictForMerge(project: WatchedProject, merge: string | null = null): Promise<MainCiState['verdict'] | null> {
  const held = heldRedCi(project, readProjectCi(project.key));
  if (held) return held.verdict;
  return withNetworkLane('foreground', async () => {
    const shared = states.get(project.key);
    // A read that a patrol was refused is no answer for a merge.
    if (shared && (await shared.answer).error !== undefined && states.get(project.key) === shared) states.delete(project.key);
    const { state, error } = await askMainCi(project, { live: true, merge });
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
    const verdict = deps.state ? (await deps.state(project)).verdict : await verdictForMerge(project, issueId.toUpperCase());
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
  /** The open pull requests that repair the red run. */
  repairs?: (repo: string, red: RedMain) => Promise<MainRepair[]>;
  /** `new` when this id was not said before, `known` when it was, `failed` when nothing was written. */
  announce?: (id: string, message: string, options: { needsYou: boolean; link?: string }) => Promise<'new' | 'known' | 'failed'>;
  /** Writes an entry again whose id was said before. False when nothing was written. */
  repeat?: (id: string, message: string, options: { needsYou: boolean; link: string }) => Promise<boolean>;
  /** Takes an entry out of the feed and Needs you, also when it was never there. */
  clear?: (id: string, message: string) => Promise<boolean>;
  /** Messages the live author of a merge, or who started it. True when a live conversation got it. */
  tell?: (project: WatchedProject, merge: MainMerge, message: string) => Promise<boolean>;
  rerunFailedJobs?: (repo: string, runId: number) => Promise<void>;
  /** `limit`: no new issue, because this repository got its number for today. */
  recordFlaky?: (repo: string, run: MainRun, test: FailedTest) => Promise<'written' | 'limit'>;
  /** The dashboard's own CI record of the project, for `show`. */
  knownCi?: (projectKey: string) => ProjectCiSnapshot | null;
  /** The subjects of the commits in a range of the local repository, newest first, for `show`. */
  localLog?: (path: string, range: readonly string[]) => Promise<string[]>;
  now?: () => number;
  /** PAN-8099: the user cannot push to the project; `isProjectOfOthers` by default. */
  ofOthers?: (projectKey: string) => boolean;
}

async function readLog(path: string): Promise<string> {
  return (await runGh(['api', path], { caller: 'ci-repair', timeout: 30_000, maxBuffer: 16 * 1024 * 1024 })).stdout;
}

/** One row of the feed. An entry about a red branch that something or somebody works on is plain news. */
const feedEntry = (id: string, message: string, { needsYou, link }: { needsYou: boolean; link?: string }): EmitActivityOptions & { id: string } => ({
  id, message, source: 'cloister', audience: id.startsWith('red-main-asked:') ? 'diagnostic' : 'feed',
  level: needsYou || id.startsWith('red-main-seen:') ? 'warn' : id.startsWith('red-main:') ? 'info' : 'success',
  ...(needsYou ? { needsYou } : {}), ...(link ? { link } : {}),
});

async function defaultAnnounce(id: string, message: string, options: { needsYou: boolean; link?: string }): Promise<'new' | 'known' | 'failed'> {
  const outcome = await emitActivityEntryOncePortable(feedEntry(id, message, options));
  return outcome === 'duplicate' ? 'known' : outcome === 'failed' ? 'failed' : 'new';
}

/**
 * Writes the row again under its id, and answers only once it is stored: the dashboard's `appendAsync` resolves
 * for a failed batch too (PAN-7347). The key is fresh, so the row is no repeat of the earlier one.
 */
const writeAgain = async (entry: EmitActivityOptions & { id: string }): Promise<boolean> =>
  await emitActivityEntryOnce(entry, randomUUID()) === 'appended';

const defaultRepeat = (id: string, message: string, options: { needsYou: boolean; link: string }): Promise<boolean> =>
  writeAgain(feedEntry(id, message, options));

const defaultClear = (id: string, message: string): Promise<boolean> =>
  writeAgain({ id, message, source: 'cloister', level: 'success', audience: 'diagnostic' });

/** Loaded on the first message: it pulls in the agent runtime. */
let messaging: Promise<typeof import('../../../lib/agents/messaging.js')> | undefined;

async function defaultTell(project: WatchedProject, merge: MainMerge, message: string): Promise<boolean> {
  const issueId = new RegExp(`^(?:${RALLY_ID}(?=:)|[A-Z][A-Z0-9]*-\\d+)`).exec(merge.title)?.[0] ?? `${project.key}-0`;
  const session = await findCommitAuthorConversation(issueId, { readTrailers: async () => merge.conversations, projectKey: project.key });
  if (!session) return false;
  messaging ??= import('../../../lib/agents/messaging.js');
  return (await (await messaging).messageAgent(session, message, 'red-main')).delivered;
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

/** One issue per test, in `ticketsRepo`. Its title is its key. */
export async function recordFlakyTest(repo: string, run: Pick<MainRun, 'id'>, test: FailedTest, ticketsRepo: string, gh: Gh = defaultGh, now = Date.now()): Promise<'written' | 'limit'> {
  const title = `Flaky on main: ${testLabel(test)}`.slice(0, 240);
  const listed = (JSON.parse(await gh(['issue', 'list', '--repo', ticketsRepo, '--state', 'all', '--search', '"Flaky on main" in:title', '--limit', '200', '--json', 'number,title,body,state,createdAt'])) as Array<{ number: number; title: string; body: string; state: string; createdAt: string }>);
  const known = listed.find((issue) => issue.title === title);
  if (!known) {
    // The search answers late, so issues of this process count too.
    const mine = (created.get(ticketsRepo) ?? []).filter((issue) => now - issue.at < DAY_MS);
    const today = new Set([...mine, ...listed.filter((issue) => now - Date.parse(issue.createdAt) < DAY_MS)].map((issue) => issue.title));
    if (today.size >= MAX_NEW_ISSUES_PER_DAY) return 'limit';
    // People name such an issue in their own words, so it is found by the test file, and only pointed at.
    const file = test.file?.split('/').pop()?.replace(/\.(?:test|spec)\.[cm]?[jt]sx?$/, '');
    const related = file ? (JSON.parse(await gh(['issue', 'list', '--repo', ticketsRepo, '--state', 'all', '--search', `"${file}" in:title,body`, '--limit', '5', '--json', 'number'])) as Array<{ number: number }>).map((issue) => issue.number) : [];
    await gh(['issue', 'create', '--repo', ticketsRepo, '--title', title, '--body', flakyIssueBody(test, repo, [String(run.id)], related)]);
    created.set(ticketsRepo, [...mine, { title, at: now }]);
    return 'written';
  }
  const runs = /<!-- overdeck-flaky-main runs=([\d,]*) -->/.exec(known.body)?.[1]?.split(',').filter(Boolean) ?? [];
  if (runs.includes(String(run.id))) return 'written';
  // Opened first: the run in the text says that nothing is left to do.
  if (known.state.toUpperCase() === 'CLOSED') await gh(['issue', 'reopen', String(known.number), '--repo', ticketsRepo]);
  await gh(['issue', 'edit', String(known.number), '--repo', ticketsRepo, '--body', flakyIssueBody(test, repo, [...runs, String(run.id)], [...known.body.matchAll(/#(\d+)(?=[^\n]*Look there first)/g)].map((match) => Number(match[1])))]);
  return 'written';
}

const failedList = (tests: readonly FailedTest[]): string => (tests.length > 0 ? tests.slice(0, 5).map(testLabel).join('; ') : 'unknown');
const mergeList = (merges: readonly MainMerge[]): string =>
  merges.map((merge) => `#${merge.number} ${merge.title}${merge.nearness === 2 ? ' (changed the failed test)' : merge.nearness === 1 ? ' (changed files near it)' : ''}`).join('; ');

/** What the first entry says, and what the authors read: after the second failure, that it is no flaky test. */
function redMessage(project: WatchedProject, red: RedMain, { tests, merges }: RedFacts, now: 'checking' | 'failed-again'): string {
  return `${project.key}: ${project.branch} is red since ${red.sha.slice(0, 9)}${now === 'failed-again' ? ' and failed again, so it is no flaky test' : red.newerRun ? ', and a newer run is checking it' : ', being checked again'}. Failed: ${failedList(tests)}. `
    + `Merges since the last green run: ${mergeList(merges) || 'none found'}. Automatic merges wait for a pull request that names the run or says "Repairs main". ${red.url}`;
}

/** What GitHub says about a red run beyond its verdict: the logs are large, so it is read only for an entry that is written. */
interface RedFacts { tests: FailedTest[]; merges: MainMerge[] }

/** What happens about a red branch now, and so which entry stands. `repair` names the pull request; without one its authors were asked. */
interface RedState { entry: RedMainEntryName; repair?: MainRepair }

/** The text of each entry. Its first sentence is the title of the row. */
async function entryMessage(project: WatchedProject, red: RedMain, { entry, repair }: RedState, facts: () => Promise<RedFacts>): Promise<string> {
  const { key, branch } = project;
  const sha = red.sha.slice(0, 9);
  if (entry === 'unfinished') {
    return `${key}: ${branch} is broken and is not checked again, because ${noSecondVerdict(project, red)}. No pull request merges by itself until it is green. Run the failed jobs again on GitHub, or merge a pull request that says "Repairs main".`;
  }
  const known = await facts();
  if (entry === 'first') return redMessage(project, red, known, 'checking');
  const failed = failedList(known.tests);
  if (entry === 'repair') {
    return `${key}: ${branch} is red since ${sha}, and ${repair ? `#${repair.number} repairs it` : 'its authors were asked to repair it'}. Failed: ${failed}. Automatic merges wait until it is green.`;
  }
  const merges = mergeList(known.merges);
  return `${key}: ${branch} is broken and nobody repairs it. Failed twice at ${sha}: ${failed}. No pull request merges by itself until it is green. `
    + `Start an agent on the repair${merges ? `, or ask the author of one of these changes: ${merges}` : ''}. The repair must say "Repairs main" in its pull request.`;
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
/** The entry that this process left standing, by project, and the pull request it names; '' when it left none. Unset after a restart. */
const standing = new Map<string, { id: string; pr?: number }>();
/** The repairs of a red run as last read, by project. Missing until one read worked. */
const knownRepairs = new Map<string, { runId: number; repairs: MainRepair[] }>();
/** When an author got the message about the second failure, by run; null when nobody did. Unset after a restart. */
const authorsReached = new Map<string, number | null>();
/** What this process wrote into the feed, or could not take out of it, by project. */
const uncleared = new Map<string, Set<string>>();
/** Projects of others whose entries from before this process are cleared. */
const clearedOfOthers = new Set<string>();
/** Projects whose `main` is red while nobody works there. */
const quietRed = new Map<string, QuietRedMain>();
let ticking = false;

export interface QuietRedMain { sha: string; url: string; since: string | null }

/** For the project page: the one place that names a red `main` nobody works on (PAN-7331). */
export const quietRedMain = (projectKey: string): QuietRedMain | null => quietRed.get(projectKey) ?? null;

/** Test seam. */
export function _resetRedMainForTests(): void {
  resetRedMainWatchForTests();
  resetMainRunsForTests();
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
  knownRepairs.clear();
  authorsReached.clear();
  uncleared.clear();
  quietRed.clear();
  clearedOfOthers.clear();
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

/** A run runs again after its first failure only, and only when that cancels no newer run. */
const mayRunAgain = (verdict: MainCiState['verdict']): verdict is RedMain =>
  verdict.kind === 'red' && !verdict.again && verdict.runAttempt === verdict.attempt && !verdict.rechecking && !verdict.newerRun;

/** Why a red run gets no second verdict by itself, or null. */
function noSecondVerdict(project: WatchedProject, red: RedMain): string | null {
  if (red.runAttempt > red.attempt && !red.rechecking && !red.newerRun) return 'the second check was cancelled before it finished';
  return mayRunAgain(red) ? rerunRefused.get(runKey(project, red)) ?? null : null;
}

const runKey = (project: WatchedProject, red: RedMain): string => `${project.repo}:${red.runId}`;

/**
 * The state of a red branch, first match wins (PAN-7478). Only `again` and `unfinished` need a person: nothing more
 * happens by itself then. Null while nobody could read which pull requests repair it: then no person is asked yet.
 */
function redState(project: WatchedProject, red: RedMain, now: number): RedState | null {
  const unfinished = noSecondVerdict(project, red) !== null;
  if (red.rechecking || red.newerRun || (mayRunAgain(red) && !unfinished)) return { entry: 'first' };
  const reached = authorsReached.get(runKey(project, red));
  const asked = red.again && reached != null && now - reached < AUTHOR_TIME_MS;
  const known = knownRepairs.get(project.key);
  if (known?.runId !== red.runId) return asked ? { entry: 'repair' } : null;
  // The oldest one: an entry must not change each time one of two repairs moves.
  const [repair] = known.repairs.filter((candidate) => isLiveRepair(candidate, red, now)).sort((a, b) => a.number - b.number);
  if (repair) return { entry: 'repair', repair };
  if (asked) return { entry: 'repair' };
  return { entry: unfinished ? 'unfinished' : 'again' };
}

/** Sends the message to the authors of these merges. True as soon as a live conversation got it. */
function tellAuthors(project: WatchedProject, merges: readonly MainMerge[], message: string, deps: RedMainTickDeps): Promise<boolean> {
  return Promise.any(merges.map(async (merge) => {
    const got = await (deps.tell ?? defaultTell)(project, merge, `${message}\n\nYour pull request #${merge.number} is one of these merges. If it is the cause, repair ${project.branch} with a pull request that says "Repairs main".`)
      .catch((err: unknown) => {
        console.warn(`[red-main] #${merge.number}: could not tell its conversation: ${err instanceof Error ? err.message : String(err)}`);
        return false;
      });
    if (!got) throw new Error('not reached');
  })).then(() => true, () => false);
}

/** {@link tellAuthors} for a while: a conversation that does not answer in time counts as reached. */
async function authorsGotIt(told: Promise<boolean>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([told, new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(true), TELL_WAIT_MS); })]);
  } finally {
    clearTimeout(timer);
  }
}

const unclearedOf = (project: WatchedProject): Set<string> => {
  const known = uncleared.get(project.key) ?? new Set<string>();
  uncleared.set(project.key, known);
  return known;
};

/** Takes these entries, and those left from earlier looks, out of the feed, but for one. What cannot be written waits for the next look. */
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

/**
 * PAN-8099: an entry that was written before the patrol left repositories of others alone would stand for ever, because
 * only the acting patrol clears it. The runs are those that the last known CI names; without a record the next look
 * tries again.
 */
async function clearEntriesOfOthers(project: WatchedProject, deps: RedMainTickDeps): Promise<void> {
  if (clearedOfOthers.has(project.key)) return;
  const record = (deps.knownCi ?? readShownProjectCi)(project.key);
  if (!record) return;
  clearedOfOthers.add(project.key);
  const ids = Object.values(record.suites)
    .filter((suite) => ['failure', 'timed_out'].includes(suite.conclusion?.toLowerCase() ?? ''))
    .flatMap((suite) => /\/actions\/runs\/(\d+)/.exec(suite.htmlUrl ?? '')?.[1] ?? [])
    .flatMap((runId) => RED_MAIN_ENTRY_NAMES.map((entry) => redMainEntryId(project.repo, Number(runId), entry)));
  await clearRedEntries(project, ids, '', `${project.key}: you cannot push to ${project.repo}, so Overdeck only shows ${project.branch}.`, deps);
}

/** The one re-run of a red run. Answers why there is no second verdict and will be none, or null. */
async function checkAgain(project: WatchedProject, red: RedMain, deps: RedMainTickDeps): Promise<string | null> {
  const why = noSecondVerdict(project, red);
  if (why || !mayRunAgain(red)) return why;
  const key = runKey(project, red);
  const asked = rerunRequests.get(key) ?? 0;
  if (asked >= MAX_RERUN_REQUESTS) return null;
  // The verdict is up to 30 s old, and a merge starts a run at once.
  states.delete(project.key);
  mainRunsChanged(project.repo, project.branch);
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
  mainRunsChanged(project.repo, project.branch);
    forgetWatchedCi(project.key);
  }
}

async function watchProject(project: WatchedProject, deps: RedMainTickDeps): Promise<void> {
  if (project.role === 'show') {
    quietRed.delete(project.key);
    seenRed.delete(project.key);
    // Until a moment ago Overdeck merged here by itself: nobody follows what it said about the red branch any more.
    if (uncleared.get(project.key)?.size) await clearRedEntries(project, [], '', `${project.key}: Overdeck only shows ${project.branch} now.`, deps);
    standing.delete(project.key);
    if (project.isOfOthers) {
      // Nobody reads its repairs here, so a merge does not wait for that answer.
      setRedMainRepairs(project.key, []);
      await clearEntriesOfOthers(project, deps);
    }
    return showProject(project, deps);
  }
  const failedTests = deps.failedTests ?? ((repo, runId, attempt) => readFailedTests(repo, runId, attempt, projectCiGhApi, readLog));
  const announce = deps.announce ?? defaultAnnounce;
  const { verdict, recovered, settled } = await (deps.state ?? watchedCiState)(project);
  /** Every entry that can stand: after a restart nobody knows which one does. */
  const allEntries = [...(verdict.kind === 'red' ? [verdict.runId] : []), ...settled].flatMap((runId) => RED_MAIN_ENTRY_NAMES.map((entry) => redMainEntryId(project.repo, runId, entry)));

  if (verdict.kind === 'red' && verdict.quiet) {
    quietRed.set(project.key, verdict.first);
    setRedMainRepairs(project.key, []);
    seenRed.delete(project.key);
    clearedEntries.delete(project.key);
    await clearRedEntries(project, standing.has(project.key) ? [] : allEntries, '', `${project.key}: nobody works on ${project.branch} now.`, deps);
    standing.set(project.key, { id: '' });
    // Somebody may run an old run again: that is no news here either.
    return;
  } else if (verdict.kind === 'red') {
    quietRed.delete(project.key);
    seenRed.set(project.key, verdict.sha);
    clearedEntries.delete(project.key);
    // Before the rest: the route of a repair must not wait for the logs. A failed read keeps the last answer.
    await (deps.repairs ?? ((repo, red) => watchRepairs(repo, red.runId, () => readRepairs(repo, red, projectCiGhApi))))(project.repo, verdict)
      .then((repairs) => {
        knownRepairs.set(project.key, { runId: verdict.runId, repairs });
        setRedMainRepairs(project.key, repairs.flatMap(({ branch }) => issueIdFromBranch(branch) ?? []));
      })
      .catch((err: unknown) => console.warn(`[red-main] ${project.key}: could not read which pull requests repair ${project.branch}: ${err instanceof Error ? err.message : String(err)}`));

    const now = deps.now ?? Date.now;
    const before = standing.get(project.key);
    let current = before;
    let read: Promise<RedFacts> | undefined;
    const facts = (): Promise<RedFacts> => (read ??= (async () => {
      const tests = await failedTests(project.repo, verdict.runId, verdict.attempt);
      return { tests, merges: await (deps.merges ?? ((repo, red, failed) => readMergesSince(repo, red, failed, projectCiGhApi)))(project.repo, verdict, tests) };
    })());
    /**
     * Writes the entry that stands from now on. `known` says only that it was written once: it may have been
     * cleared since, also before a restart, so it is written again.
     */
    const stand = async (next: RedState): Promise<'new' | 'known' | 'failed'> => {
      const id = redMainEntryId(project.repo, verdict.runId, next.entry);
      const message = await entryMessage(project, verdict, next, facts);
      const options = { needsYou: next.entry === 'again' || next.entry === 'unfinished', link: verdict.url };
      const said = await announce(id, message, options);
      if (said === 'failed') return said;
      if (said === 'known' && !await (deps.repeat ?? defaultRepeat)(id, message, options)) return 'failed';
      unclearedOf(project).add(id);
      current = { id, pr: next.repair?.number };
      return said;
    };
    /** The second failure without a repair asks the authors once more, and a person only when none of them got it. False: the next look tries again. */
    const askAuthors = async (): Promise<boolean> => {
      const known = await facts();
      let reached = false;
      if (known.merges.some((merge) => merge.conversations.length > 0)) {
        // Its own id: the entry `repair` can also stand for a pull request. Known after a restart: they were
        // asked, and nobody knows when.
        const asked = await announce(`red-main-asked:${project.repo}:${verdict.runId}`, `${project.key}: the authors were asked to repair ${project.branch}.`, { needsYou: false, link: verdict.url });
        if (asked === 'failed') return false;
        if (asked === 'new') {
          await stand({ entry: 'repair' });
          const told = tellAuthors(project, known.merges, redMessage(project, verdict, known, 'failed-again'), deps);
          reached = await authorsGotIt(told);
          // An answer after the wait still counts: when nobody got it, the next look asks a person.
          if (reached) void told.then((got) => { if (!got) authorsReached.set(runKey(project, verdict), null); });
        }
      }
      authorsReached.set(runKey(project, verdict), reached ? now() : null);
      return true;
    };
    /** One entry says the state. What could not be written is said at the next look. */
    const say = async (): Promise<void> => {
      let next = redState(project, verdict, now());
      if (verdict.again && (next?.entry === 'again' || next?.entry === 'unfinished') && !authorsReached.has(runKey(project, verdict))) {
        if (!await askAuthors()) return;
        next = redState(project, verdict, now());
      }
      if (!next || (current?.id === redMainEntryId(project.repo, verdict.runId, next.entry) && current.pr === next.repair?.number)) return;
      if (await stand(next) !== 'new' || next.entry !== 'first') return;
      const known = await facts();
      // Not awaited: a conversation that does not answer must not hold up the re-run, or the next look.
      void tellAuthors(project, known.merges, redMessage(project, verdict, known, 'checking'), deps);
    };
    try {
      await say();
      // Refused just now: that changes the state.
      if (await checkAgain(project, verdict, deps)) await say();
    } finally {
      // One entry per red branch: what stood before leaves once the new one is written.
      if (current !== undefined) {
        standing.set(project.key, current);
        await clearRedEntries(project, before === undefined ? allEntries : [], current.id, `${project.key}: a newer entry says how ${project.branch} is.`, deps);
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
        standing.set(project.key, { id: '' });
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
        if (!project.filesIssues || !project.ticketsRepo || await (deps.recordFlaky ?? recordFlakyTest)(project.repo, run, test, project.ticketsRepo) === 'limit') unwritten.push(test);
      }
      if (unwritten.length > 0) {
        const why = project.filesIssues ? `, because ${project.ticketsRepo} got ${MAX_NEW_ISSUES_PER_DAY} such issues today` : '';
        said = await announce(`red-main-flaky:${project.repo}:${run.id}`, `${project.key}: failed on ${project.branch} and passed when it ran again: ${unwritten.map(testLabel).join('; ')}. No issue was opened${why}. ${run.html_url}`, { needsYou: false, link: run.html_url });
      }
    } else said = await announce(`red-main-recovered:${project.repo}:${run.id}`, `${project.key}: ${tests.length} tests failed on ${project.branch} and passed when they ran again. That many point to the run, not to the tests: ${run.html_url}`, { needsYou: false, link: run.html_url });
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
    const ofOthers = deps.ofOthers ?? isProjectOfOthers;
    for (const found of projects) {
      const project: WatchedProject = ofOthers(found.key) ? { ...found, role: 'show', filesIssues: false, isOfOthers: true } : found;
      await watchProject(project, deps).catch((err: unknown) =>
        console.warn(`[red-main] ${project.key}: ${err instanceof Error ? err.message : String(err)}`));
    }
  } finally {
    ticking = false;
  }
}
