/**
 * PAN-7396: when the red-main patrol asks GitHub again.
 *
 * The patrol looks every minute, and nothing about a default branch changes
 * without its head, its rolled-up checks, its CI record or (for the quiet rule
 * and for repairs) a pull request changing. The local GitHub state shows all
 * four, so a look reads GitHub only when one of them moved. The rolled-up state
 * includes advisory checks: it only says when to read, never what the answer is.
 *
 * A settled answer survives a restart (PAN-7419) when the rolled-up state says
 * the same about the same commit (PAN-7437). A red that holds merges does not,
 * nor does an unfinished or a failed answer, so those are read after every
 * start. A kept answer never holds a merge and never lets one through.
 */
import type { ProjectCiSnapshot } from '@overdeck/contracts';

import { ciWorkflowMissingAt, isFailedSuite, isFinishedSuite, isNotFoundAnswer, noteCiWorkflowMissing, workflowsMark } from '../../../lib/ci/project-ci-github.js';
import type { MainCiState, MainRepair } from '../../../lib/ci/red-main.js';
import { gitHubLocalState, type GitHubLocalState } from '../../../lib/github-state/local-state.js';
import { openOrOwn } from '../../../lib/github-state/own-part.js';
import type { KeptAnswers } from '../../../lib/kept-answers.js';
import { isProjectResting } from '../../../lib/projects/resting.js';

/** While a CI run of the branch is unfinished, and after a failed read, one read per this. */
export const UNFINISHED_REREAD_MS = 5 * 60_000;
/** How long the refill may take the CI head from the patrol's last read. */
const CI_HEAD_FRESH_MS = 5 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

export interface CiAnswer {
  state: MainCiState;
  /** Why the read failed; undefined when GitHub answered. */
  error?: unknown;
}

type Branch = NonNullable<ReturnType<GitHubLocalState['defaultBranch']>>['value'];

interface Seen extends CiAnswer {
  /** What the local state said when it was read. */
  mark: string;
  /** The commit of the branch then. */
  sha: string;
  /** The CI record then; null while there was none. */
  record: string | null;
  at: number;
  /** From before the start: GitHub has not been asked since. */
  restored?: true;
}

const seen = new Map<string, Seen>();
interface KeptLook { state: MainCiState; record: string | null }
let kept: Pick<KeptAnswers<unknown>, 'get' | 'set' | 'delete'> | null = null;
const keptKey = (projectKey: string): string => `look:${projectKey}`;

/** Only the primary dashboard calls this. */
export function keepWatchedCi(next: typeof kept): void {
  kept = next;
}

/** Whether the rolled-up state of the branch says the same as this answer, about the same commit. */
function confirmed({ verdict, unfinished, ciHead }: MainCiState, { sha, checks }: Branch): boolean {
  if (unfinished) return false;
  if (verdict.kind === 'green') return checks === 'success' && ciHead === sha;
  if (verdict.kind === 'red') return verdict.quiet && checks === 'failure' && ciHead === sha;
  return (checks === 'success' || checks === 'none') && (ciHead === null || ciHead === sha);
}

function keep(projectKey: string, { mark, state, record, error }: Seen, branch: Branch): void {
  if (error === undefined && confirmed(state, branch)) kept?.set(keptKey(projectKey), mark, { state, record } satisfies KeptLook);
  // An older answer must not come back for the same mark.
  else kept?.delete(keptKey(projectKey));
}

/** A run that failed first and passed later is written down once, also over a restart: its logs are large. */
export function noteRecoveredWritten(key: string): void {
  kept?.set(key, 'written', true);
}
export const recoveredWritten = (key: string): boolean => kept?.get(key, 'written') != null;

const repairs = new Map<string, { key: string; found: MainRepair[] }>();
const texts = new Map<string, { updatedAt: string; text: string }>();

export function resetRedMainWatchForTests(): void {
  seen.clear();
  repairs.clear();
  texts.clear();
}

/** Something was done to the branch's CI: the next look reads it. */
export function forgetWatchedCi(projectKey: string): void {
  seen.delete(projectKey);
  kept?.delete(keptKey(projectKey));
}

const suitesOf = (record: ProjectCiSnapshot | null): string | null =>
  record && JSON.stringify([record.headSha, Object.entries(record.suites).map(([id, suite]) => [id, suite.status, suite.conclusion]).sort()]);

/** What of the local state decides an answer. A red also depends on the pull requests and the day: the quiet rule asks for both. */
function markOf(local: GitHubLocalState, repo: string, { sha, checks }: Branch, red: boolean): string {
  const newestPr = red ? Math.max(0, ...[openOrOwn(local, repo), local.finishedPullRequests(repo)].flatMap((answer) => answer?.value.map((pr) => pr.key.number) ?? [])) : 0;
  return JSON.stringify([sha, checks, red, newestPr, red ? Math.floor(Date.now() / DAY_MS) : 0]);
}

const isRed = (state: MainCiState): boolean => state.verdict.kind === 'red';

/** Whether a finished CI record says what the answer says. */
function saysTheSame(record: ProjectCiSnapshot, { verdict, ciHead }: MainCiState): boolean {
  const suites = Object.values(record.suites);
  if (record.headSha !== ciHead || !suites.every(isFinishedSuite)) return false;
  if (verdict.kind === 'green') return !suites.some(isFailedSuite);
  return verdict.kind === 'red' && suites.some((suite) => suite.htmlUrl === verdict.url && isFailedSuite(suite));
}

/**
 * While a run is unfinished, what else runs changes nothing. News is that one of the open runs ended, or that something
 * failed (PAN-7530). What the record said at the last look already is none (PAN-7546).
 */
function endedNothing(record: ProjectCiSnapshot, last: Seen): boolean {
  const { ciHead, openSuites = [] } = last.state;
  if (record.headSha !== ciHead) return false;
  const [, before] = JSON.parse(last.record ?? '[null,[]]') as [string | null, Array<[id: string, status: string, conclusion: string | null]>];
  const known = new Map(before.map(([id, ...suite]) => [id, JSON.stringify(suite)]));
  return Object.entries(record.suites).every(([id, suite]) => !isFinishedSuite(suite) || known.get(id) === JSON.stringify([suite.status, suite.conclusion])
    || (!isFailedSuite(suite) && !openSuites.includes(id) && !openSuites.includes(null)));
}

/** No record says nothing: it is empty after a start until somebody writes it. The first one is a change only when it says something else. */
function recordMoved(last: Seen, record: ProjectCiSnapshot | null): boolean {
  if (!record || suitesOf(record) === last.record) return false;
  if (last.state.unfinished && !isRed(last.state)) return !endedNothing(record, last);
  return last.record !== null || !saysTheSame(record, last.state);
}

/**
 * The CI state of a project's default branch for the patrol. Without a local
 * state it is read each time. While the local state does not know the branch,
 * the last answer stands.
 */
export async function watchCi(project: { key: string; repo: string }, record: ProjectCiSnapshot | null, read: (last?: MainCiState) => Promise<CiAnswer>): Promise<MainCiState> {
  const local = gitHubLocalState();
  if (!local) return (await read()).state;
  let last = seen.get(project.key);
  const branch = local.defaultBranch(project.repo)?.value;
  if (!branch) {
    void local.refresh({ repository: project.repo });
    return last?.state ?? UNKNOWN;
  }
  // Taken before the read: what moves while it is on its way is read at the next look.
  const marks = { red: markOf(local, project.repo, branch, true), other: markOf(local, project.repo, branch, false) };
  const markFor = (state: MainCiState): string => (isRed(state) ? marks.red : marks.other);
  if (!last) {
    // Nobody knows yet whether the kept answer was a red.
    const saved = kept?.get(keptKey(project.key), marks.other) ?? kept?.get(keptKey(project.key), marks.red);
    if (saved) {
      const { state, record: before } = saved.value as KeptLook;
      seen.set(project.key, last = { state, record: before, mark: markFor(state), sha: branch.sha, at: saved.at, restored: true });
    }
  }
  if (last && last.mark === markFor(last.state) && !recordMoved(last, record)) {
    if (last.record === null && record) {
      last.record = suitesOf(record);
      keep(project.key, last, branch);
    }
    const open = last.error !== undefined ? !isNotFoundAnswer(last.error) : last.state.unfinished === true;
    // Of a project that rests, only what the local state says counts (PAN-7684).
    if (!open || isProjectResting(project.key) || Date.now() - last.at < UNFINISHED_REREAD_MS) return last.state;
  }
  const at = Date.now();
  const missing = ciWorkflowMissingAt(project.repo, workflowsMark(branch));
  const answer: CiAnswer = missing ? { state: UNKNOWN, error: new Error('HTTP 404') } : await read(last?.state);
  if (!missing && answer.error !== undefined && isNotFoundAnswer(answer.error)) noteCiWorkflowMissing(project.repo, workflowsMark(branch));
  const now = { sha: branch.sha, record: suitesOf(record), at };
  // A refused or lost read says nothing: what was known stands until the next try.
  const next: Seen = answer.error !== undefined && !isNotFoundAnswer(answer.error) && last
    ? { ...last, ...now, error: answer.error, mark: markFor(last.state) }
    : { ...answer, ...now, mark: markFor(answer.state) };
  seen.set(project.key, next);
  keep(project.key, next, branch);
  return next.state;
}

const UNKNOWN: MainCiState = { verdict: { kind: 'unknown' }, recovered: [], settled: [] };

/** The red verdict the patrol has read, while nothing about the branch moved since. Only good to keep a merge waiting. */
export function heldRedCi(project: { key: string; repo: string }, record: ProjectCiSnapshot | null): MainCiState | null {
  const local = gitHubLocalState();
  const last = seen.get(project.key);
  if (!local || !last || !isRed(last.state) || last.error !== undefined || last.restored) return null;
  const branch = local.defaultBranch(project.repo)?.value;
  return branch && last.mark === markOf(local, project.repo, branch, true) && !recordMoved(last, record) ? last.state : null;
}

/** The CI head for the refill, when the patrol has just read it at this commit of the branch. */
export function watchedCiHead(projectKey: string, sha: string): string | null {
  const last = seen.get(projectKey);
  if (!last || last.sha !== sha || last.restored || last.error !== undefined || Date.now() - last.at > CI_HEAD_FRESH_MS) return null;
  return last.state.ciHead ?? null;
}

/** The repairs of a red run, read again only when an open pull request changed. Whether one is still alive is asked at each look. */
export async function watchRepairs(repo: string, runId: number, read: () => Promise<MainRepair[]>): Promise<MainRepair[]> {
  const local = gitHubLocalState();
  if (!local) return read();
  const open = openOrOwn(local, repo);
  const last = repairs.get(repo);
  if (!open) {
    void local.refresh({ repository: repo });
    if (last) return last.found;
    throw new Error('the open pull requests are not known yet');
  }
  const key = JSON.stringify([runId, open.value.map((pr) => [pr.key.number, pr.updatedAt, pr.title]).sort()]);
  if (last?.key === key) return last.found;
  const found = await read();
  repairs.set(repo, { key, found });
  return found;
}

/** The title and text of a pull request, read again only when it changed. */
export async function watchPrText(repo: string, number: number, read: () => Promise<string>): Promise<string> {
  const updatedAt = gitHubLocalState()?.pullRequest(repo, number)?.value.updatedAt;
  const id = `${repo.toLowerCase()}#${number}`;
  const last = texts.get(id);
  if (updatedAt && last?.updatedAt === updatedAt) return last.text;
  const text = await read();
  if (updatedAt) texts.set(id, { updatedAt, text });
  return text;
}
