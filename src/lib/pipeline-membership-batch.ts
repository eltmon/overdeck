/**
 * PAN-7442: who is asked along with a repository, and how long an answer holds.
 *
 * Projects are gathered one after another, so a gather never sees a second
 * repository. The first one that needs an answer therefore asks for every
 * registered repository that needs one, and the others find theirs ready. No
 * timer, and no request while nobody needs an answer. The repositories of
 * projects where little happens only fill the free places of that request
 * (PAN-7681), so many cold ones never cause a burst.
 *
 * An answer belongs to the mark its repository had before the request left
 * (GitHub's `updatedAt` of the newest issue, from the pulse), and is given out
 * only while the repository still has that mark. An answer whose newest issue
 * is older than the mark came from a copy of GitHub's data that lags behind,
 * so it is no answer.
 */
import { isNoAnswer } from './github-quota/no-answer.js';
import { asWaitedFor, isDeliberate } from './network/network-call.js';
import { askMembership, MAX_LISTS, type MembershipGraphql, type RepositoryAnswer } from './pipeline-membership-question.js';

/** GitHub was not asked, because the local state will say it soon, or it answered from before the last change. Never "none". */
export class GitHubStateUnknownError extends Error {
  constructor(repository: string) {
    super(`The GitHub state of ${repository} is not known yet`);
    this.name = 'GitHubStateUnknownError';
  }
}

export interface MembershipNeed {
  /** Issues changed at or after this (ms); null: all open issues, and then `labelled` too. */
  since: number | null;
  labelled: boolean;
}

export interface MembershipAnswer extends RepositoryAnswer {
  /** The repository's mark when the question left; undefined when this process knows none. */
  mark: string | undefined;
}

export interface MembershipBatchDeps {
  graphql: MembershipGraphql;
  /** Every repository to ask along, as `owner/name`. */
  repositories: () => readonly string[];
  /** Whether a repository is always asked along, also when that takes a further request. By default all are. */
  asksAlong?: (repository: string) => boolean;
  /** What a repository needs now; null: nothing, or its mark is not known. */
  needOf: (repository: string) => MembershipNeed | null;
  markOf: (repository: string) => string | undefined;
  /** Every answer, before whoever asked gets it; not one that a newer question has overtaken. */
  onAnswer?: (repository: string, answer: MembershipAnswer) => void;
  wait: (ms: number) => Promise<void>;
}

/** `fresh`: not from an answer that is there or under way, but from a question that leaves now. */
export type AskMembershipAlong = (repository: string, need: MembershipNeed, options?: { fresh?: boolean }) => Promise<MembershipAnswer>;

export const LAGGING_RETRY_MS = 2_000;
const TIME = /^\d{4}-\d\d-\d\dT/;

interface Asked {
  repository: string;
  need: MembershipNeed;
  mark: string | undefined;
  /** Somebody waits for it; otherwise it is asked along. */
  awaited: boolean;
  settled: boolean;
  promise: Promise<MembershipAnswer>;
  resolve: (answer: MembershipAnswer) => void;
  reject: (error: unknown) => void;
}

const keyOf = (repository: string): string => repository.toLowerCase();

/** Whether an answer to `have` contains the one to `need`. All open and all labelled issues contain every change. */
const covers = (have: MembershipNeed, need: MembershipNeed): boolean => (
  (have.labelled || !need.labelled) && (have.since === null || (need.since !== null && have.since <= need.since))
);

/** How many issue lists a request holds for it. */
const listsOf = ({ labelled }: MembershipNeed): number => (labelled ? 2 : 1);

export function bothNeeds(a: MembershipNeed, b: MembershipNeed): MembershipNeed {
  if (a.since === null || b.since === null) return { since: null, labelled: true };
  return { since: Math.min(a.since, b.since), labelled: a.labelled || b.labelled };
}

function lags(answer: MembershipAnswer): boolean {
  const { mark, since, newestChange } = answer;
  if (mark === undefined || !TIME.test(mark)) return false;
  const changedAt = Date.parse(mark);
  if (since !== null && changedAt < since) return false;
  return newestChange === null || Date.parse(newestChange) < changedAt;
}

function asked(repository: string, need: MembershipNeed, awaited: boolean): Asked {
  let resolve!: Asked['resolve'];
  let reject!: Asked['reject'];
  const promise = new Promise<MembershipAnswer>((yes, no) => { resolve = yes; reject = no; });
  // Nobody waits for a repository that was asked along; its own gather asks again.
  promise.catch(() => undefined);
  return { repository, need, mark: undefined, awaited, settled: false, promise, resolve, reject };
}

export function createMembershipBatch(deps: MembershipBatchDeps): { ask: AskMembershipAlong } {
  /** Answers that nobody took yet. Each is given out once: who takes it keeps it, or needs a newer one. */
  const ready = new Map<string, MembershipAnswer>();
  const underWay = new Map<string, Asked>();
  /** The question that leaves at the end of this turn. */
  let next: Map<string, Asked> | null = null;

  function settle(entry: Asked, answer: MembershipAnswer | Error): void {
    const key = keyOf(entry.repository);
    const newest = underWay.get(key) === entry;
    if (newest) underWay.delete(key);
    entry.settled = true;
    if (answer instanceof Error) return entry.reject(answer);
    if (newest) {
      ready.delete(key);
      if (!entry.awaited && answer.mark !== undefined) ready.set(key, answer);
      deps.onAnswer?.(entry.repository, answer);
    }
    entry.resolve(answer);
  }

  /** Settles those GitHub answered, and returns those whose answer is older than their mark. */
  async function request(entries: readonly Asked[]): Promise<Asked[]> {
    // Before the request leaves: a change that lands meanwhile makes the answer an old one.
    for (const entry of entries) entry.mark = deps.markOf(entry.repository);
    const answers = await askMembership(entries.map(({ repository, need }) => ({ repository, ...need })), deps.graphql);
    return entries.filter((entry) => {
      const answer = answers.get(keyOf(entry.repository));
      if (!answer || answer instanceof Error) {
        settle(entry, answer ?? new GitHubStateUnknownError(entry.repository));
        return false;
      }
      const marked = { ...answer, mark: entry.mark };
      if (lags(marked)) return true;
      settle(entry, marked);
      return false;
    });
  }

  async function send(entries: readonly Asked[]): Promise<void> {
    const lagging = await request(entries);
    if (lagging.length === 0) return;
    await deps.wait(LAGGING_RETRY_MS);
    const still = await request(lagging);
    for (const entry of still) settle(entry, new GitHubStateUnknownError(entry.repository));
  }

  /** Adds the other repositories that need an answer now: first those that always go along, then as many as have room. */
  function askAlong(question: Map<string, Asked>): void {
    const others = deps.repositories();
    const always = new Set(others.filter((repository) => deps.asksAlong?.(repository) ?? true));
    add(question, [...always], Infinity);
    add(question, others.filter((repository) => !always.has(repository)), MAX_LISTS);
  }

  function add(question: Map<string, Asked>, repositories: readonly string[], maxLists: number): void {
    let lists = [...question.values()].reduce((sum, { need }) => sum + listsOf(need), 0);
    for (const repository of repositories) {
      if (lists >= maxLists) return;
      const key = keyOf(repository);
      if (question.has(key)) continue;
      const need = deps.needOf(repository);
      const mark = need && deps.markOf(repository);
      if (!need || !mark || lists + listsOf(need) > maxLists) continue;
      const there = ready.get(key);
      if (there?.mark === mark && covers({ since: there.since, labelled: there.labelled !== undefined }, need)) continue;
      const coming = underWay.get(key);
      if (coming?.mark === mark && covers(coming.need, need)) continue;
      question.set(key, asked(repository, need, false));
      lists += listsOf(need);
    }
  }

  async function leave(question: Map<string, Asked>): Promise<void> {
    try {
      askAlong(question);
    } catch (error) {
      // Such as a projects.yaml that cannot be read. Who asked still gets an answer.
      console.warn('[pipeline-membership] could not ask for the other repositories:', error instanceof Error ? error.message : String(error));
    }
    const entries = [...question.values()];
    for (const entry of entries) underWay.set(keyOf(entry.repository), entry);
    try {
      await send(entries);
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      // One repository may make GitHub fail for all of them. A refusal would only be refused again.
      const alone = entries.length > 1 && !isNoAnswer(error);
      for (const entry of entries.filter(({ settled }) => !settled)) {
        if (alone && entry.awaited) await send([entry]).catch((again: unknown) => settle(entry, again instanceof Error ? again : failure));
        else settle(entry, failure);
      }
    }
  }

  return {
    ask(repository, need, { fresh = false } = {}) {
      const key = keyOf(repository);
      const mark = deps.markOf(repository);
      if (!fresh && mark !== undefined) {
        const there = ready.get(key);
        if (there?.mark === mark && covers({ since: there.since, labelled: there.labelled !== undefined }, need)) {
          ready.delete(key);
          return Promise.resolve(there);
        }
        const coming = underWay.get(key);
        if (coming?.mark === mark && covers(coming.need, need)) {
          coming.awaited = true;
          return coming.promise;
        }
      }
      if (!next) {
        const question = new Map<string, Asked>();
        next = question;
        queueMicrotask(() => {
          next = null;
          // It asks for all repositories, for whoever comes. Somebody's command that needs it first does not make it theirs (PAN-7570).
          void (isDeliberate() ? asWaitedFor(() => leave(question)) : leave(question));
        });
      }
      const entry = next.get(key) ?? asked(repository, need, true);
      entry.need = bothNeeds(entry.need, need);
      next.set(key, entry);
      return entry.promise;
    },
  };
}
