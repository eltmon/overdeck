/**
 * A repository's open issues, and those with a phase label, without reading
 * every page each time (PAN-7251, PAN-7442).
 *
 * The pipeline gather needs all open issues with their labels: nine pages for
 * a repository with 800. This keeps the last list that was proven complete,
 * also over a restart, and asks only for the issues that changed since. While
 * the repository's mark stays (GitHub's time of its newest issue change),
 * nothing is asked at all. GitHub moves that time when an issue is opened,
 * closed, reopened or labelled. Two things do not show there:
 *
 * - An issue that was deleted or moved away. Then GitHub counts fewer open
 *   issues than the list has. Right after a change the count may lag, so such a
 *   list is used but not kept, and the next gather asks again. All pages are
 *   read only when the count still differs a minute later.
 * - A label that was renamed changes no issue. So all issues that carry a label
 *   the gather reads are asked for once a day.
 *
 * A change that an event brought is not asked for at once either: the list is given
 * out with it, and the question follows 15 minutes later (`issue-events.ts`, PAN-7574).
 *
 * "Nothing open is missing" (`isProvenComplete`) and "the count fits" are two
 * facts: the last proven list with every change since cannot lack an open
 * issue unless GitHub counts more than it has.
 */
import { STALE_PIPELINE_LABELS } from './cloister/label-reconciler.js';
import { issuesSaidSince, type SaidTicket } from './github-state/issue-events.js';
import type { AskMembershipAlong, MembershipAnswer, MembershipNeed } from './pipeline-membership-batch.js';
import { PAGE, PIPELINE_LABELS, type ChangedIssue, type OpenIssue } from './pipeline-membership-question.js';

export interface RepositoryIssues { open: OpenIssue[]; phaseLabeled: ChangedIssue[] }

export interface RepositoryIssuesDeps {
  /** The repository's mark; undefined in a process that knows none. Throws while it is not known yet. */
  mark: (repository: string) => string | undefined;
  ask: AskMembershipAlong;
}

export interface OpenIssueListStore {
  getStale(tracker: string, cacheKey: string): { data: unknown } | null;
  set(tracker: string, cacheKey: string, data: unknown): void;
}

interface KeptIssues {
  /** When the read of these began; the next one asks for changes since then. */
  asOf: number;
  /** The open ones. */
  issues: OpenIssue[];
  /** The three below are missing in a record from before PAN-7442. */
  mark?: string | undefined;
  /** When all issues with a pipeline label were last read. */
  labelsAt?: number;
  /** The closed ones with a phase label. */
  phaseClosed?: ChangedIssue[];
}

const CACHE_TRACKER = 'open-issues';
export const LABELS_READ_MS = 24 * 60 * 60_000;
/** A start has enough to ask; the daily read of the labels waits this long. */
export const LABELS_AFTER_START_MS = 10 * 60_000;
/** How long GitHub's count may lag behind a change. */
export const COUNT_SETTLES_MS = 60_000;
/** The clock of this machine may be ahead of GitHub's; an issue that is listed twice does no harm. */
const OVERLAP_MS = 5 * 60_000;

let store: OpenIssueListStore | null = null;
const lists = new Map<string, KeptIssues>();
/** When a count first did not fit the list. */
const differsSince = new Map<string, number>();
const running = new Map<string, { mark: string | undefined; run: Promise<RepositoryIssues> }>();
/** The lists of open issues this module gave out as complete. */
const provenLists = new WeakSet<readonly OpenIssue[]>();
/** Those made from a complete one with the changes since then, which may lack the newest. */
const restingLists = new WeakSet<readonly OpenIssue[]>();

export function setOpenIssueListStore(next: OpenIssueListStore | null): void {
  store = next;
  lists.clear();
  differsSince.clear();
  running.clear();
}

export function isProvenComplete(issues: readonly OpenIssue[]): boolean {
  return provenLists.has(issues);
}

/**
 * PAN-7621: whether the list is proven complete, or was made from one that is, with what changed since. An issue that
 * GitHub named closed, and that is missing here, is still closed: its reopening would be among the changes. When the
 * event of it was lost, the question for the changes shows it, 15 minutes later at most.
 */
export function restsOnProven(issues: readonly OpenIssue[]): boolean {
  return provenLists.has(issues) || restingLists.has(issues);
}

const keyOf = (repository: string): string => repository.toLowerCase();
const hasPhaseLabel = (issue: OpenIssue): boolean => STALE_PIPELINE_LABELS.some((label) => issue.labels.includes(label));
const isPipelineLabel = (label: string): boolean => PIPELINE_LABELS.includes(label.toLowerCase());

function isOpenIssue(value: unknown): value is OpenIssue {
  const issue = value as Partial<OpenIssue> | null;
  return Number.isInteger(issue?.number) && Array.isArray(issue?.labels) && issue.labels.every((label) => typeof label === 'string');
}

/** Only a list that was proven complete is kept. */
function keptFor(key: string): KeptIssues | null {
  const known = lists.get(key);
  if (known) return known;
  try {
    const data = store?.getStale(CACHE_TRACKER, key)?.data as Partial<KeptIssues> | undefined;
    if (typeof data?.asOf !== 'number' || !Array.isArray(data.issues) || !data.issues.every(isOpenIssue)) return null;
    const { asOf, issues, mark, labelsAt, phaseClosed } = data;
    const labels = typeof labelsAt === 'number' && Array.isArray(phaseClosed) && phaseClosed.every(isOpenIssue) ? { labelsAt, phaseClosed } : {};
    const kept = { asOf, issues, ...(typeof mark === 'string' ? { mark } : {}), ...labels };
    provenLists.add(issues);
    lists.set(key, kept);
    return kept;
  } catch (error) {
    console.warn('[pipeline-membership] could not read the kept issues:', error instanceof Error ? error.message : String(error));
    return null;
  }
}

function keep(key: string, list: KeptIssues): void {
  lists.set(key, list);
  try {
    store?.set(CACHE_TRACKER, key, list);
  } catch (error) {
    console.warn('[pipeline-membership] could not keep the issues:', error instanceof Error ? error.message : String(error));
  }
}

/** What GitHub must be asked for this repository; null when the kept list still holds. */
export function issuesDue(repository: string, mark: string | undefined): MembershipNeed | null {
  const kept = keptFor(keyOf(repository));
  const now = Date.now();
  // With a clock that went back nobody knows since when to ask.
  if (!kept || now < kept.asOf) return { since: null, labelled: true };
  const labelled = kept.labelsAt === undefined
    || (now - kept.labelsAt >= LABELS_READ_MS && process.uptime() * 1_000 >= LABELS_AFTER_START_MS);
  if (mark !== undefined && !labelled && (kept.mark === mark || issuesSaidSince(repository, mark, kept.asOf) !== null)) return null;
  return { since: kept.asOf - OVERLAP_MS, labelled };
}

function ticketOf({ number, state, labels }: SaidTicket): ChangedIssue {
  return { number, state: state === 'closed' ? 'closed' : 'open', labels: (labels ?? []).flatMap((label) => (typeof label === 'string' ? label : label.name ?? [])) };
}

/** The list while an answer is taken over. */
class IssueState {
  readonly open = new Map<number, OpenIssue>();
  readonly phaseClosed = new Map<number, ChangedIssue>();

  constructor(kept?: KeptIssues) {
    for (const issue of kept?.issues ?? []) this.open.set(issue.number, issue);
    for (const issue of kept?.phaseClosed ?? []) this.phaseClosed.set(issue.number, issue);
  }

  take({ labelled, issues }: MembershipAnswer): this {
    if (labelled) {
      const named = new Set(labelled.map(({ number }) => number));
      for (const { number, labels } of [...this.open.values()]) {
        if (!named.has(number) && labels.some(isPipelineLabel)) this.open.set(number, { number, labels: labels.filter((label) => !isPipelineLabel(label)) });
      }
      this.phaseClosed.clear();
    }
    // The changes come last: they were read since the last list, whatever the label read says.
    return this.takeChanges([...(labelled ?? []), ...issues]);
  }

  takeChanges(issues: readonly ChangedIssue[]): this {
    for (const { number, state, labels } of issues) {
      this.open.delete(number);
      this.phaseClosed.delete(number);
      if (state === 'open') this.open.set(number, { number, labels });
      else if (hasPhaseLabel({ number, labels })) this.phaseClosed.set(number, { number, state, labels });
    }
    return this;
  }
}

const resultOf = (issues: OpenIssue[], phaseClosed: readonly ChangedIssue[]): RepositoryIssues => ({
  open: issues,
  phaseLabeled: [...issues.filter(hasPhaseLabel).map((issue) => ({ ...issue, state: 'open' as const })), ...phaseClosed],
});

async function read(repository: string, mark: string | undefined, { ask }: RepositoryIssuesDeps): Promise<RepositoryIssues> {
  const key = keyOf(repository);
  const kept = keptFor(key) ?? undefined;
  const due = issuesDue(repository, mark);
  if (!due && kept) {
    if (kept.mark === mark || mark === undefined) return resultOf(kept.issues, kept.phaseClosed ?? []);
    // PAN-7574: with what events said since. Neither kept nor proven complete, because an event may have got lost.
    const state = new IssueState(kept).takeChanges((issuesSaidSince(repository, mark, kept.asOf) ?? []).map(ticketOf));
    const issues = [...state.open.values()];
    restingLists.add(issues);
    return resultOf(issues, [...state.phaseClosed.values()]);
  }

  let answer = await ask(repository, due ?? { since: null, labelled: true });
  const firstDiffered = differsSince.get(key);
  if (answer.since !== null) {
    const state = new IssueState(kept).take(answer);
    if (state.open.size === answer.openCount || firstDiffered === undefined || answer.readAt - firstDiffered < COUNT_SETTLES_MS) {
      return finish(state, answer, answer.labelled ? answer.readAt : kept?.labelsAt, true, true);
    }
    // The count had time to settle, and still differs: an issue was deleted or moved away.
    answer = await ask(repository, { since: null, labelled: true }, { fresh: true });
  }

  differsSince.delete(key);
  const labelsAt = answer.readAt;
  let state = new IssueState().take(answer);
  let whole = true;
  if (!answer.hasLateChanges && (answer.issues.length > PAGE || (answer.labelled?.length ?? 0) > PAGE)) {
    // The pages are not of one moment: what changed while they were read is asked for, not taken from an answer that is there.
    answer = await ask(repository, { since: answer.readAt - OVERLAP_MS, labelled: false }, { fresh: true });
    if (answer.since === null) {
      state = new IssueState();
      whole = false;
    }
    state.take(answer);
  }
  return finish(state, answer, labelsAt, whole);

  /** `whole`: every change up to the count is in the list. `fromKept`: it was made from the kept one. */
  function finish(state: IssueState, last: MembershipAnswer, labels: number | undefined, whole: boolean, fromKept = false): RepositoryIssues {
    const issues = [...state.open.values()];
    const phaseClosed = [...state.phaseClosed.values()];
    if (whole && last.openCount <= issues.length) provenLists.add(issues);
    // GitHub counts more than it named, usually for a moment. What it named closed before stays closed until it says otherwise.
    else if (fromKept) restingLists.add(issues);
    if (whole && last.openCount === issues.length) {
      differsSince.delete(key);
      keep(key, { asOf: last.readAt, issues, phaseClosed, ...(last.mark === undefined ? {} : { mark: last.mark }), ...(labels === undefined ? {} : { labelsAt: labels }) });
    } else if (!differsSince.has(key)) {
      differsSince.set(key, last.readAt);
    }
    return resultOf(issues, phaseClosed);
  }
}

/** All open issues, and the open and closed ones with a phase label. Rejects when they are not known. */
export function repositoryIssues(owner: string, repo: string, deps: RepositoryIssuesDeps): Promise<RepositoryIssues> {
  const repository = `${owner}/${repo}`;
  const key = keyOf(repository);
  let mark: string | undefined;
  try {
    mark = deps.mark(repository);
  } catch (error) {
    return Promise.reject(error instanceof Error ? error : new Error(String(error)));
  }
  const same = running.get(key);
  if (same && same.mark === mark) return same.run;
  const entry = { mark, run: read(repository, mark, deps) };
  running.set(key, entry);
  const done = (): void => { if (running.get(key) === entry) running.delete(key); };
  // Without a mark nobody knows whether something changed since the question left: only the calls of this turn share it.
  if (mark === undefined) queueMicrotask(done); else entry.run.then(done, done);
  return entry.run;
}
