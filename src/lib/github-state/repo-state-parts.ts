/** What the reader (`reader.ts`) makes of the state it keeps of one repository: the next question about it, and the view of it. */
import type { SaidPlan } from './check-plans.js';
import { NO_ISSUES, type LocalAnswer, type LocalPullRequest, type OwnPullRequests } from './local-state.js';
import type { RepositoryView } from './local-view.js';
import { isPipelineBranch } from './interest.js';
import type { OwnPart } from './own-part.js';
import { confirms } from './pulse-marks.js';
import { MAX_OPEN_PAGE, OPEN_PAGE_SPARE, type PulseAnswer, type PulseTarget } from './pulse.js';
import { FOLLOW_UP_DELAY_MS, type GitHubStateReaderDeps, type RepoState } from './reader-state.js';
import type { GitHubStateStore } from './store.js';
import type { PrRecord } from './types.js';

const MAX_ASKED_BY_NUMBER = 50;
/** Of a repository of which only the own part is tracked. */
const MAX_ASKED_BRANCHES = 30;
/** GitHub computes `mergeable` after it is asked for. Null after this many follow-ups stays null until something changes. */
const MERGEABLE_FOLLOW_UPS = 2;

type TargetDeps = Pick<GitHubStateReaderDeps, 'store' | 'ciBranch' | 'interest' | 'planOf' | 'heldPullRequests' | 'workBranches'>;

const newestFirst = (records: readonly PrRecord[]): PrRecord[] => [...records].sort((a, b) => (Date.parse(b.updatedAt ?? '') || 0) - (Date.parse(a.updatedAt ?? '') || 0));

/** Little goes on in it, or nobody would say what does: it is asked again and again for nothing. */
const isSeldomNews = (plan: SaidPlan): boolean => typeof plan !== 'string' && (plan.kind === 'quiet' || plan.reason === 'no-events');

/** What the next pulse asks about the repository. `isAwaited`: somebody goes on with this very answer, so it has to be a whole one. */
export async function pulseTargetOf(state: RepoState, deps: TargetDeps, isAwaited: boolean): Promise<PulseTarget> {
  const { store, ciBranch, interest, planOf } = deps;
  const open = store.listOpenPrs(state.repository);
  const openPage = state.confirmedAt === null ? MAX_OPEN_PAGE : Math.min(MAX_OPEN_PAGE, open.length + OPEN_PAGE_SPARE);
  const branch = ciBranch(state.repository);
  const hasOwnCi = branch !== null && branch !== state.defaultBranchName;
  if (state.own) {
    return { repository: state.repository, openPage: 0, finishedPage: state.finishedPage, ...await ownQuestion(state, state.own, deps), ...(hasOwnCi ? { ciBranch: branch } : {}) };
  }
  let numbers: number[] = [];
  if (state.confirmedAt !== null && open.length > openPage) {
    const newest = new Set(newestFirst(open).slice(0, openPage).map((record) => record.key.number));
    const wanted = await interest(state.repository);
    numbers = open.map((record) => record.key.number).filter((number) => wanted.has(number) && !newest.has(number)).slice(0, MAX_ASKED_BY_NUMBER);
  }
  // With an open one the short question would miss its checks: they end long after its own date (PAN-7683).
  const short = !isAwaited && state.mark !== null && state.wantedAt === null && open.length === 0 && !hasOwnCi && isSeldomNews(planOf(state.repository));
  return { repository: state.repository, openPage, finishedPage: state.finishedPage, numbers, ...(hasOwnCi ? { ciBranch: branch } : {}), ...(short ? { short } : {}) };
}

/** The own part: the numbers that matter most first, because only so many are asked for, and the branches of this computer. */
async function ownQuestion(state: RepoState, own: OwnPart, { store, interest, heldPullRequests, workBranches }: TargetDeps): Promise<Pick<PulseTarget, 'numbers' | 'own'>> {
  const { repository } = state;
  const wanted = [...await interest(repository)];
  /** In the interest perhaps only because its branch looks like one of the pipeline, which anybody's can. */
  const isByBranch = (number: number): boolean => isPipelineBranch(store.getPrByNumber(repository, number)?.headBranch ?? null);
  const known = newestFirst(store.listOpenPrs(repository)).map((record) => record.key.number).filter((number) => own.numbers.has(number));
  const numbers = new Set([...heldPullRequests(repository), ...wanted.filter((number) => !isByBranch(number)), ...known, ...own.numbers, ...wanted]);
  const branches = (await workBranches?.(repository) ?? own.asked).filter((branch) => branch !== state.defaultBranchName);
  return {
    // How a finished one ended is known.
    numbers: [...numbers].filter((number) => (store.getPrByNumber(repository, number)?.state ?? 'open') === 'open').slice(0, MAX_ASKED_BY_NUMBER),
    own: { branches: branches.slice(0, MAX_ASKED_BRANCHES) },
  };
}

/** The own part as the store has it. One that a webhook brought since the last answer belongs to it when its branch does. */
function ownRecords({ repository, gone }: RepoState, { numbers, branches, confirmedAt }: OwnPart, store: GitHubStateStore): PrRecord[] {
  const asked = new Set(branches.map((branch) => branch.toLowerCase()));
  return store.listOpenPrs(repository).filter(({ key: { number }, headBranch, fromFork, changedAt }) => !gone.has(number) && (numbers.has(number)
    || (!fromFork && changedAt > (confirmedAt ?? Infinity) && (asked.has(headBranch?.toLowerCase() ?? '') || isPipelineBranch(headBranch)))));
}

/** A short answer confirms both lists as they are, or the whole question follows. */
export function settleShort(state: RepoState, answer: PulseAnswer, startedAt: number): void {
  if (confirms(state.mark, answer)) {
    state.confirmedAt = state.finishedAt = startedAt;
    state.failure = null;
    return;
  }
  state.mark = null;
  state.wantedAt ??= Date.now();
}

/** When the newest issue changed, and the default branch. Whether one of them is another than before. */
export function settleFacts(state: RepoState, answer: PulseAnswer, ciBranch: string | null, confirmedAt: number): boolean {
  let changed = false;
  if (answer.issuesChangedAt !== undefined) {
    const value = answer.issuesChangedAt ?? NO_ISSUES;
    changed = value !== state.issuesChangedAt?.value;
    state.issuesChangedAt = { value, confirmedAt, restored: false };
  }
  if (answer.defaultBranch) state.defaultBranchName = answer.defaultBranch.name;
  if (answer.defaultBranch?.rollup !== undefined) {
    const { sha, rollup, name, committedAt } = answer.defaultBranch;
    changed ||= sha !== state.defaultBranch?.value.sha || rollup !== state.defaultBranch.value.checks;
    const workflows = answer.workflows === undefined || (ciBranch !== null && ciBranch !== name) ? {} : { workflows: answer.workflows };
    const canPush = answer.canPush === undefined ? {} : { canPush: answer.canPush };
    state.defaultBranch = { value: { sha, checks: rollup, ...workflows, ...(answer.nameOnGitHub ? { nameOnGitHub: answer.nameOnGitHub } : {}), ...canPush, ...(committedAt ? { name, committedAt } : {}) }, confirmedAt, restored: false };
  }
  return changed;
}

/** What GitHub confirmed, and for a part it did not confirm yet, what was saved. */
export function viewOf(state: RepoState, store: GitHubStateStore, saved: RepositoryView | null): RepositoryView {
  const statusUnknown = (record: PrRecord): boolean => {
    const [last, seen] = [state.checks.get(record.key.number), state.rollups.get(record.key.number)];
    return last?.statusUnknown === true && last.sha === record.headSha && seen?.sha === record.headSha && seen.rollup === 'pending';
  };
  const answer = <T>(value: T, confirmedAt: number): LocalAnswer<T> => ({ value, confirmedAt, restored: false });
  const local = (record: PrRecord): LocalPullRequest => ({
    ...record, checkRows: store.checkRows(record), advisoryRows: store.advisoryRows(record), statusUnknown: statusUnknown(record),
    checksRead: record.headSha !== null && store.checksFreshness(record.key.repository, record.headSha)?.complete === true,
  });
  const { own } = state;
  const ownPullRequests: OwnPullRequests | null = own?.confirmedAt == null ? saved?.own ?? null
    : { ...answer(ownRecords(state, own, store).map(local), own.confirmedAt), branches: own.branches };
  return {
    ...(own ? { own: ownPullRequests } : {}),
    // Never the saved one while only a part is tracked: a list is taken for complete.
    open: own ? null : state.confirmedAt === null ? saved?.open ?? null
      : answer(store.listOpenPrs(state.repository).filter((record) => !state.gone.has(record.key.number)).map(local), state.confirmedAt),
    finished: state.finishedAt === null ? saved?.finished ?? null : answer(store.listFinishedPrs(state.repository).map(local), state.finishedAt),
    issuesChangedAt: state.issuesChangedAt ?? saved?.issuesChangedAt ?? null,
    defaultBranch: state.defaultBranch ?? saved?.defaultBranch ?? null,
  };
}

export function forgetPr({ rollups, checks, mergeableFollowUps }: RepoState, number: number): void {
  for (const map of [rollups, checks, mergeableFollowUps]) map.delete(number);
}

/** Whether what was saved before the start has an open pull request of the pipeline. */
export function hasPipelineWork(saved: RepositoryView | undefined): boolean {
  return [...saved?.open?.value ?? [], ...saved?.own?.value ?? []].some((pr) => !pr.fromFork && isPipelineBranch(pr.headBranch));
}

/**
 * Those of `missing` whose end is worth a read. When a repository leaves its own part, the others were not kept current
 * and can be hundreds: they are forgotten instead.
 */
export function dropOthers({ repository, own }: RepoState, missing: readonly PrRecord[], store: GitHubStateStore): PrRecord[] {
  if (!own) return [...missing];
  for (const { key: { number } } of missing) if (!own.numbers.has(number)) store.dropPr(repository, number);
  return missing.filter(({ key: { number } }) => own.numbers.has(number));
}

/** Asks again soon for the `mergeable` that GitHub had not computed yet. */
export function followUpMergeable(state: RepoState, store: GitHubStateStore, interest: ReadonlySet<number>): void {
  for (const number of interest) {
    const record = store.getPrByNumber(state.repository, number);
    if (record?.state !== 'open' || record.mergeable !== null) {
      state.mergeableFollowUps.delete(number);
      continue;
    }
    const count = state.mergeableFollowUps.get(number) ?? 0;
    if (count >= MERGEABLE_FOLLOW_UPS) continue;
    state.mergeableFollowUps.set(number, count + 1);
    state.wantedAt ??= Date.now() + FOLLOW_UP_DELAY_MS;
  }
}

/** When GitHub last answered for what is tracked of the open pull requests: all of them, or the own part. */
export const openConfirmedAt = ({ own, confirmedAt }: Pick<RepoState, 'own' | 'confirmedAt'>): number | null => (own ? own.confirmedAt : confirmedAt);

/** Takes the own part from an answer. Null, and nothing changed, when a part of the answer is missing: half of it must not look whole. */
export function settleOwnPart(state: RepoState, answer: PulseAnswer, asked: readonly string[], startedAt: number): 'changed' | 'same' | null {
  if (!answer.own) return null;
  const { branches, prs } = answer.own;
  const numbers = new Set([...answer.asked, ...prs].filter(({ facts }) => facts.state === 'open').map(({ facts }) => facts.number));
  const before = state.own;
  state.own = { numbers, branches, asked, confirmedAt: startedAt };
  state.failure = null;
  const isSame = before?.numbers.size === numbers.size && [...numbers].every((number) => before.numbers.has(number)) && before.branches.join('\n') === branches.join('\n');
  return isSame ? 'same' : 'changed';
}
