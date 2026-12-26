/**
 * PAN-7396: when the red-main patrol asks GitHub again.
 *
 * The patrol looks every minute, and nothing about a default branch changes
 * without its head, its rolled-up checks, its CI record or (for the quiet rule
 * and for repairs) a pull request changing. The local GitHub state shows all
 * four, so a look reads GitHub only when one of them moved. The rolled-up state
 * includes advisory checks: it only says when to read, never what the answer is.
 *
 * A settled answer survives a restart under the same key (PAN-7419). A red, an
 * unfinished and a failed one do not, so a red main is read after every start,
 * and neither does one with recovered runs, which the patrol still has to write down.
 */
import type { ProjectCiSnapshot } from '@overdeck/contracts';

import type { MainCiState } from '../../../lib/ci/red-main.js';
import { isNoAnswer } from '../../../lib/github-quota/no-answer.js';
import { gitHubLocalState, type GitHubLocalState } from '../../../lib/github-state/local-state.js';
import type { KeptAnswers } from '../../../lib/kept-answers.js';

/** While a CI run of the branch is unfinished, and after a failed read, one read per this. */
export const UNFINISHED_REREAD_MS = 5 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

export interface CiAnswer {
  state: MainCiState;
  /** Why the read failed; undefined when GitHub answered. */
  error?: unknown;
}

interface Seen extends CiAnswer { key: string; at: number }

const seen = new Map<string, Seen>();
/** `missing`: GitHub said that there is no such workflow. */
interface KeptCi { state: MainCiState; missing?: true }
let kept: Pick<KeptAnswers<unknown>, 'get' | 'set' | 'delete'> | null = null;

/** Only the primary dashboard calls this. */
export function keepWatchedCi(next: typeof kept): void {
  kept = next;
}

function keep(projectKey: string, { key, state, error }: Seen): void {
  if (state.verdict.kind === 'red' || state.unfinished || state.recovered.length > 0 || (error !== undefined && !isAnswer(error))) {
    // An older green answer must not come back for the same key.
    kept?.delete(`watch:${projectKey}`);
    return;
  }
  kept?.set(`watch:${projectKey}`, key, { state, ...(error !== undefined ? { missing: true as const } : {}) } satisfies KeptCi);
}
const repairs = new Map<string, { key: string; branches: string[] }>();
const texts = new Map<string, { updatedAt: string; text: string }>();

export function resetRedMainWatchForTests(): void {
  seen.clear();
  repairs.clear();
  texts.clear();
}

/** Something was done to the branch's CI: the next look reads it. */
export function forgetWatchedCi(projectKey: string): void {
  seen.delete(projectKey);
}

const suitesOf = (record: ProjectCiSnapshot | null): unknown =>
  record && [record.headSha, Object.entries(record.suites).map(([id, suite]) => [id, suite.status, suite.conclusion]).sort()];

/** What of the local state decides the answer, or null while it is not known. */
function changeKey(local: GitHubLocalState, repo: string, record: ProjectCiSnapshot | null, last: Seen | undefined): string | null {
  const branch = local.defaultBranch(repo);
  if (!branch) return null;
  const red = last?.state.verdict.kind === 'red';
  const newestPr = red ? Math.max(0, ...[local.openPullRequests(repo), local.finishedPullRequests(repo)].flatMap((answer) => answer?.value.map((pr) => pr.key.number) ?? [])) : 0;
  return JSON.stringify([branch.value, suitesOf(record), red, newestPr, red ? Math.floor(Date.now() / DAY_MS) : 0]);
}

/**
 * The CI state of a project's default branch for the patrol. Without a local
 * state it is read each time. While the local state does not know the branch,
 * the last answer stands.
 */
export async function watchCi(project: { key: string; repo: string }, record: ProjectCiSnapshot | null, read: () => Promise<CiAnswer>): Promise<MainCiState> {
  const local = gitHubLocalState();
  if (!local) return (await read()).state;
  let last = seen.get(project.key);
  const key = changeKey(local, project.repo, record, last);
  if (!last && key !== null) {
    const saved = kept?.get(`watch:${project.key}`, key);
    if (saved) {
      const { state, missing } = saved.value as KeptCi;
      seen.set(project.key, last = { state, key, at: saved.at, ...(missing ? { error: new Error('HTTP 404') } : {}) });
    }
  }
  if (key === null) {
    void local.refresh({ repository: project.repo });
    return last?.state ?? { verdict: { kind: 'unknown' }, recovered: [], settled: [] };
  }
  if (last && last.key === key) {
    const open = last.error !== undefined ? !isAnswer(last.error) : last.state.unfinished === true;
    if (!open || Date.now() - last.at < UNFINISHED_REREAD_MS) return last.state;
  }
  const at = Date.now();
  const answer = await read();
  // A refused or lost read says nothing: what was known stands until the next try.
  if (answer.error !== undefined && !isAnswer(answer.error) && last) {
    seen.set(project.key, { ...last, error: answer.error, key, at });
    return last.state;
  }
  const next: Seen = { ...answer, key: '', at };
  next.key = changeKey(local, project.repo, record, next) ?? key;
  seen.set(project.key, next);
  keep(project.key, next);
  return answer.state;
}

/** GitHub answered with an error that stays, such as "no such workflow". */
const isAnswer = (error: unknown): boolean => !isNoAnswer(error) && /HTTP 404/.test(`${String((error as { stderr?: unknown })?.stderr ?? '')} ${String((error as { message?: unknown })?.message ?? error)}`);

/** The red verdict the patrol holds, while nothing about the branch moved since. Only good to keep a merge waiting. */
export function heldRedCi(project: { key: string; repo: string }, record: ProjectCiSnapshot | null): MainCiState | null {
  const local = gitHubLocalState();
  const last = seen.get(project.key);
  if (!local || last?.state.verdict.kind !== 'red' || last.error !== undefined) return null;
  return changeKey(local, project.repo, record, last) === last.key ? last.state : null;
}

/** The repairing branches of a red run, read again only when an open pull request changed. */
export async function watchRepairBranches(repo: string, runId: number, read: () => Promise<string[]>): Promise<string[]> {
  const local = gitHubLocalState();
  if (!local) return read();
  const open = local.openPullRequests(repo);
  const last = repairs.get(repo);
  if (!open) {
    void local.refresh({ repository: repo });
    if (last) return last.branches;
    throw new Error('the open pull requests are not known yet');
  }
  const key = JSON.stringify([runId, open.value.map((pr) => [pr.key.number, pr.updatedAt, pr.title]).sort()]);
  if (last?.key === key) return last.branches;
  const branches = await read();
  repairs.set(repo, { key, branches });
  return branches;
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
