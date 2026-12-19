/**
 * PAN-6698 WI-14: the one component that reads GitHub to keep the state store
 * current. Webhooks carry most changes; this seeds the store after a start,
 * repairs what a dropped webhook missed, and polls repositories that send no
 * webhooks, on the cadence table of D-6.
 *
 * One loop per repository plans its next reads from what it last read, so an
 * interval change (the relay stopped) takes effect at the next plan. Requests
 * of all loops go out one at a time and stop at an hourly limit of the reader's
 * own. A read that fails waits alone; the rest of the repository goes on.
 */
import type { GitHubQuotaPool } from '@overdeck/contracts';

import { forgetEtags, commitEtags, type GitHubRestRequest, type GitHubRestResult } from '../github-quota/github-rest.js';
import type { GitHubStateStore } from './store.js';
import { checkRunFromRest, factsFromRest, type PrRecord, type RestCheckRun, type RestPullRequest } from './types.js';

const MINUTE = 60_000;
/** Open PRs and the CI head of a repository whose webhooks arrive: repair only. */
export const REPAIR_MS = 15 * MINUTE;
/** The same of any other repository, and the checks of a PR while they run there. */
export const POLL_MS = MINUTE;
/**
 * Open PRs of a repository without webhooks where nobody needs a PR kept
 * current. The PRD polled these every minute for 8 repositories; with 26, that
 * alone passes the hourly limit below. The PR listing trusts an idle
 * repository as long.
 */
export const IDLE_LIST_MS = 5 * MINUTE;
/** Finished checks where no webhook reports a re-run. */
export const SETTLED_CHECKS_MS = 10 * MINUTE;
/** Running checks whose webhooks went quiet. */
export const QUIET_CHECKS_MS = 10 * MINUTE;
/** GitHub computes `mergeable` after a push, so a null answer is read again at these times, then left null. */
export const MERGEABLE_RETRY_MS = [5_000, 15_000, 45_000] as const;
export const REVIEW_BATCH_DELAY_MS = 10_000;
export const REVIEW_BATCH_SPACING_MS = 5 * MINUTE;
export const REPO_LIST_MS = 10 * MINUTE;
/**
 * Requests per hour and limit, 304s included: 0.20 of the usual 5,000, the
 * share D-12 gives `github-state`. It holds in shadow mode too, where the
 * shares of the other callers only warn.
 */
export const GITHUB_STATE_HOURLY_LIMIT = 1_000;

const MAX_LIST_PAGES = 10;
/** A repository with more open PRs than that is an upstream project, not one Overdeck works in. */
const TOO_MANY_PRS_RETRY_MS = 6 * 60 * MINUTE;
const MAX_FAILURE_WAIT_MS = REPAIR_MS;
const HOUR = 60 * MINUTE;

export type ReaderLimit = GitHubQuotaPool | 'graphql';
export type ReaderRequest = <T>(request: Omit<GitHubRestRequest, 'caller'>) => Promise<GitHubRestResult<T>>;

export interface GitHubStateReaderDeps {
  store: GitHubStateStore;
  rest: ReaderRequest;
  /** Every open PR's `reviewDecision`. Calls `page` before each GraphQL page. */
  readReviews: (repository: string, page: () => void) => Promise<ReadonlyMap<number, string | null>>;
  readCi: (repository: string, branch: string, rest: ReaderRequest) => Promise<void>;
  /** Null when the repository's CI is not tracked. `urgent`: somebody waits, a suite runs where no webhook ends it, or a suite is not identified. */
  ci: (repository: string) => { branch: string; urgent: boolean } | null;
  listRepositories: () => Promise<readonly string[]>;
  /** The PRs to keep current beyond their listing. */
  interest: (repository: string) => Promise<ReadonlySet<number>>;
  /** Whether webhooks of this repository reach this process now. */
  webhooksArrive: (repository: string) => boolean;
  /** Whose limit a REST read of the repository spends. */
  poolOf: (repository: string) => Promise<GitHubQuotaPool>;
}

export interface ReaderUsage {
  app: number;
  user: number;
  graphql: number;
  notModified: number;
}

/** Like a quota pause, it names when to go on. */
class ReadPostponed extends Error {
  readonly until: string;

  constructor(message: string, untilMs: number) {
    super(message);
    this.until = new Date(untilMs).toISOString();
  }
}

interface ListPage {
  numbers: number[];
  nextPath: string | null;
}

interface Task {
  key: string;
  at: number;
  run: () => Promise<void>;
}

interface RepoLoop {
  repository: string;
  timer: NodeJS.Timeout | null;
  running: boolean;
  wakeAgain: boolean;
  listedAt: number | null;
  pages: ListPage[];
  /** Open in the store, absent from the last pass: merged, closed or gone. */
  missing: Set<number>;
  /** Due mergeability reads; `series` once the null retries are planned. */
  mergeable: Map<number, { times: number[]; series: boolean }>;
  /** The last full answer per PR: what a 304 stands for. */
  lastPr: Map<number, { headSha: string | null; mergeable: boolean | null }>;
  reviewsWantedAt: number | null;
  reviewsReadAt: number | null;
  ciReadAt: number | null;
  failures: Map<string, { count: number; retryAt: number; message: string }>;
}

export class GitHubStateReader {
  readonly #deps: GitHubStateReaderDeps;
  readonly #loops = new Map<string, RepoLoop>();
  readonly #spent = new Map<ReaderLimit, number[]>();
  readonly #usage: ReaderUsage = { app: 0, user: 0, graphql: 0, notModified: 0 };
  #queue: Promise<unknown> = Promise.resolve();
  #repoTimer: NodeJS.Timeout | null = null;
  #stopped = true;

  constructor(deps: GitHubStateReaderDeps) {
    this.#deps = deps;
    deps.store.onCommitDropped = (repository, sha) => forgetEtags([`runs:${repository}@${sha}`, `status:${repository}@${sha}`]);
  }

  start(): void {
    this.#stopped = false;
    void this.#refreshRepositories();
  }

  stop(): void {
    this.#stopped = true;
    if (this.#repoTimer) clearTimeout(this.#repoTimer);
    for (const loop of this.#loops.values()) if (loop.timer) clearTimeout(loop.timer);
    this.#loops.clear();
  }

  /** Requests sent since the start. */
  usage(): ReaderUsage {
    return { ...this.#usage };
  }

  repositories(): string[] {
    return [...this.#loops.keys()];
  }

  wantMergeable(repository: string, number: number): void {
    const loop = this.#loops.get(repository.toLowerCase());
    if (!loop) return;
    loop.mergeable.set(number, { times: MERGEABLE_RETRY_MS.map((delay) => Date.now() + delay), series: true });
    this.wake(repository);
  }

  wantReviews(repository: string): void {
    const loop = this.#loops.get(repository.toLowerCase());
    if (!loop) return;
    loop.reviewsWantedAt ??= Date.now();
    this.wake(repository);
  }

  /** Plan the repository again: something it depends on changed. */
  wake(repository: string): void {
    const loop = this.#loops.get(repository.toLowerCase());
    if (loop) this.#schedule(loop, 0);
  }

  async #refreshRepositories(): Promise<void> {
    try {
      const wanted = new Set((await this.#deps.listRepositories()).map((repository) => repository.toLowerCase()));
      if (this.#stopped) return;
      for (const [repository, loop] of this.#loops) {
        if (wanted.has(repository)) continue;
        if (loop.timer) clearTimeout(loop.timer);
        this.#loops.delete(repository);
      }
      for (const repository of wanted) {
        if (this.#loops.has(repository)) continue;
        const loop: RepoLoop = {
          repository, timer: null, running: false, wakeAgain: false, listedAt: null, pages: [], missing: new Set(), mergeable: new Map(),
          lastPr: new Map(), reviewsWantedAt: Date.now(), reviewsReadAt: null, ciReadAt: null, failures: new Map(),
        };
        this.#loops.set(repository, loop);
        this.#schedule(loop, 0);
      }
    } catch (error) {
      console.warn(`[github-state] could not list the tracked repositories: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (this.#stopped) return;
    this.#repoTimer = setTimeout(() => void this.#refreshRepositories(), REPO_LIST_MS);
    this.#repoTimer.unref?.();
  }

  #schedule(loop: RepoLoop, delayMs: number): void {
    if (this.#stopped || this.#loops.get(loop.repository) !== loop) return;
    if (loop.running) {
      loop.wakeAgain = true;
      return;
    }
    if (loop.timer) clearTimeout(loop.timer);
    loop.timer = setTimeout(() => void this.#turn(loop), delayMs);
    loop.timer.unref?.();
  }

  async #turn(loop: RepoLoop): Promise<void> {
    loop.running = true;
    loop.wakeAgain = false;
    let next = Date.now() + POLL_MS;
    try {
      const interest = await this.#deps.interest(loop.repository);
      for (const task of this.#plan(loop, interest).filter((candidate) => candidate.at <= Date.now())) {
        if (this.#stopped) return;
        await this.#attempt(loop, task);
      }
      // At most a minute ahead: the relay may stop, or a watch may appear, without waking this loop.
      next = Math.min(next, ...this.#plan(loop, interest).map((task) => task.at));
    } catch (error) {
      console.warn(`[github-state] ${loop.repository}: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      loop.running = false;
      this.#schedule(loop, loop.wakeAgain ? 0 : Math.max(0, next - Date.now()));
    }
  }

  async #attempt(loop: RepoLoop, task: Task): Promise<void> {
    try {
      await task.run();
      loop.failures.delete(task.key);
    } catch (error) {
      // A quota pause, a refusal and the reader's own limit all say when to go on.
      const until = Date.parse((error as { until?: string } | null)?.until ?? '');
      const previous = loop.failures.get(task.key);
      const count = (previous?.count ?? 0) + 1;
      const message = error instanceof Error ? error.message : String(error);
      const retryAt = Number.isFinite(until) ? until : Date.now() + Math.min(POLL_MS * 2 ** (count - 1), MAX_FAILURE_WAIT_MS);
      loop.failures.set(task.key, { count, message, retryAt: Math.max(retryAt, Date.now() + 1_000) });
      if (previous?.message !== message) console.warn(`[github-state] ${loop.repository}: ${task.key} read failed: ${message}`);
    }
  }

  /** Everything the repository needs, with the time each read is due. */
  #plan(loop: RepoLoop, interest: ReadonlySet<number>): Task[] {
    const { repository } = loop;
    const { store } = this.#deps;
    const live = this.#deps.webhooksArrive(repository);
    const tasks: Task[] = [];
    const add = (key: string, at: number, run: () => Promise<void>) => {
      const retryAt = loop.failures.get(key)?.retryAt ?? 0;
      tasks.push({ key, at: Math.max(at, retryAt), run });
    };

    const listEvery = live ? REPAIR_MS : interest.size > 0 ? POLL_MS : IDLE_LIST_MS;
    add('list', loop.listedAt === null ? 0 : loop.listedAt + listEvery, () => this.#list(loop));
    const ci = this.#deps.ci(repository);
    if (ci) {
      add('ci', loop.ciReadAt === null ? 0 : loop.ciReadAt + (ci.urgent ? POLL_MS : REPAIR_MS), async () => {
        const at = Date.now();
        await this.#deps.readCi(repository, ci.branch, (request) => this.#request(request));
        loop.ciReadAt = at;
      });
    }
    if (!store.isSeeded(repository)) return tasks;

    for (const number of loop.missing) add(`pr #${number}`, 0, () => this.#readPr(loop, number));
    for (const number of interest) {
      const record = store.getPrByNumber(repository, number);
      if (record?.state !== 'open' || !record.headSha || loop.missing.has(number)) continue;
      const due = loop.mergeable.get(number)?.times[0] ?? (record.mergeable === null && !loop.lastPr.has(number) ? 0 : null);
      if (due !== null) add(`pr #${number}`, due, () => this.#readPr(loop, number));
      const checksAt = this.#checksDueAt(record, live);
      if (checksAt !== null) add(`checks #${number}`, checksAt, () => this.#readChecks(repository, record.headSha!));
    }
    if (loop.reviewsWantedAt !== null && store.listOpenPrs(repository).length > 0) {
      const at = Math.max(loop.reviewsWantedAt + REVIEW_BATCH_DELAY_MS, (loop.reviewsReadAt ?? -REVIEW_BATCH_SPACING_MS) + REVIEW_BATCH_SPACING_MS);
      add('reviews', at, () => this.#readReviews(loop));
    }
    return tasks;
  }

  /** Null when webhooks report every further change. */
  #checksDueAt(record: PrRecord, live: boolean): number | null {
    const known = this.#deps.store.checksFreshness(record.key.repository, record.headSha!);
    if (!known?.complete) return 0;
    if (live) return record.checks === 'pending' ? Math.max(known.readAt ?? 0, known.eventAt ?? 0, record.changedAt) + QUIET_CHECKS_MS : null;
    return (known.readAt ?? 0) + (record.checks === 'pending' ? POLL_MS : SETTLED_CHECKS_MS);
  }

  /** Send one request when every earlier one has been answered, and count it. */
  #request<T>(request: Omit<GitHubRestRequest, 'caller'>): Promise<GitHubRestResult<T>> {
    const task = this.#queue.then(async () => {
      this.#spend(await this.#deps.poolOf(request.repo));
      const result = await this.#deps.rest<T>(request);
      if (result.status === 304) this.#usage.notModified += 1;
      return result;
    });
    this.#queue = task.catch(() => undefined);
    return task;
  }

  #spend(limit: ReaderLimit): void {
    const now = Date.now();
    const spent = (this.#spent.get(limit) ?? []).filter((at) => now - at < HOUR);
    this.#spent.set(limit, spent);
    if (spent.length >= GITHUB_STATE_HOURLY_LIMIT) {
      throw new ReadPostponed(`the reader reached its hourly limit of ${GITHUB_STATE_HOURLY_LIMIT} ${limit} requests`, spent[0]! + HOUR);
    }
    spent.push(now);
    this.#usage[limit === 'pat' ? 'user' : limit] += 1;
  }

  /**
   * One pass over the open PRs, newest first. Every page is asked for every
   * time, because a later page can change while page 1 does not. Nothing is
   * applied, and no ETag is kept, unless every page answered.
   */
  async #list(loop: RepoLoop): Promise<void> {
    const { repository } = loop;
    const { store } = this.#deps;
    const startedAt = Date.now();
    const pages: ListPage[] = [];
    const rows: RestPullRequest[] = [];
    const etags: Array<{ etagKey: string; etag: string }> = [];
    let path: string | null = `repos/${repository}/pulls?state=open&per_page=100&sort=updated&direction=desc`;
    while (path !== null) {
      if (pages.length >= MAX_LIST_PAGES) {
        throw new ReadPostponed(`more than ${MAX_LIST_PAGES * 100} open pull requests; not tracked`, startedAt + TOO_MANY_PRS_RETRY_MS);
      }
      const etagKey = `list:${repository}:${pages.length + 1}`;
      const answer: GitHubRestResult<RestPullRequest[]> = await this.#request({ repo: repository, path, etagKey, deferEtag: true });
      if (answer.status === 404) throw new Error('the repository was not found');
      if (answer.status === 304) {
        const previous = loop.pages[pages.length];
        if (!previous) {
          forgetEtags([etagKey]);
          throw new Error('an unchanged page was not remembered');
        }
        pages.push(previous);
      } else {
        pages.push({ numbers: answer.body.map((row) => row.number), nextPath: answer.nextPath });
        rows.push(...answer.body);
        if (answer.etag) etags.push({ etagKey, etag: answer.etag });
      }
      path = pages[pages.length - 1]!.nextPath;
    }

    const live = this.#deps.webhooksArrive(repository);
    for (const row of rows) {
      const before = store.getPrByNumber(repository, row.number)?.updatedAt ?? null;
      const record = store.applyPr(repository, factsFromRest(row));
      const changed = before !== null && before !== row.updated_at;
      if (record && changed && (!live || record.mergeable === null)) loop.mergeable.set(row.number, { times: [Date.now()], series: false });
    }
    const listed = new Set(pages.flatMap((page) => page.numbers));
    // A PR the store learned of after the pass began is not missing from it.
    loop.missing = new Set(store.listOpenPrs(repository)
      .filter((record) => !listed.has(record.key.number) && record.changedAt < startedAt).map((record) => record.key.number));
    loop.pages = pages;
    loop.listedAt = startedAt;
    if (rows.length > 0) loop.reviewsWantedAt ??= Date.now();
    commitEtags(etags);
    store.markSeeded(repository);
    store.sweep();
  }

  async #readPr(loop: RepoLoop, number: number): Promise<void> {
    const { repository } = loop;
    const { store } = this.#deps;
    const etagKey = `pr:${repository}#${number}`;
    const wasOpen = store.getPrByNumber(repository, number)?.state === 'open';
    const plan = loop.mergeable.get(number);
    const answer = await this.#request<RestPullRequest>({ repo: repository, path: `repos/${repository}/pulls/${number}`, etagKey });
    if (answer.status === 404) {
      store.dropPr(repository, number);
    } else if (answer.status === 200) {
      const facts = { ...factsFromRest(answer.body), mergeable: answer.body.mergeable ?? null };
      loop.lastPr.set(number, { headSha: facts.headSha ?? null, mergeable: facts.mergeable });
      store.applyPr(repository, facts);
    } else if (!plan?.series || plan.times.every((at) => at <= Date.now())) {
      // Right after a merge into the base, "unchanged" may only mean GitHub has not computed it again.
      // So a planned series goes to its end before the last answer counts again.
      const last = loop.lastPr.get(number);
      if (last && store.getPrByNumber(repository, number)?.headSha === last.headSha) store.applyPr(repository, { number, mergeable: last.mergeable });
    }
    loop.missing.delete(number);

    const record = store.getPrByNumber(repository, number);
    if (wasOpen && record?.state === 'merged') {
      for (const other of store.clearMergeableOn(repository, record.baseBranch)) {
        loop.mergeable.set(other, { times: MERGEABLE_RETRY_MS.map((delay) => Date.now() + delay), series: true });
      }
    }
    if (record?.state !== 'open') {
      loop.mergeable.delete(number);
      loop.lastPr.delete(number);
      forgetEtags([etagKey]);
    } else if (record.mergeable !== null) {
      loop.mergeable.delete(number);
    } else if (plan?.series) {
      const times = plan.times.filter((at) => at > Date.now());
      if (times.length > 0) loop.mergeable.set(number, { times, series: true });
      else loop.mergeable.delete(number);
    } else {
      loop.mergeable.set(number, { times: MERGEABLE_RETRY_MS.map((delay) => Date.now() + delay), series: true });
    }
  }

  async #readChecks(repository: string, sha: string): Promise<void> {
    const { store } = this.#deps;
    const startedAt = Date.now();
    const runs: RestCheckRun[] = [];
    let runsChanged = false;
    const runsKey = `runs:${repository}@${sha}`;
    const first = await this.#request<{ check_runs?: RestCheckRun[] }>({
      repo: repository, path: `repos/${repository}/commits/${sha}/check-runs?per_page=100`, etagKey: runsKey, deferEtag: true,
    });
    if (first.status === 404) throw new Error(`commit ${sha.slice(0, 8)} was not found`);
    if (first.status === 200) {
      runsChanged = true;
      runs.push(...first.body.check_runs ?? []);
      for (let path = first.nextPath; path !== null;) {
        const page: GitHubRestResult<{ check_runs?: RestCheckRun[] }> = await this.#request({ repo: repository, path });
        if (page.status !== 200) throw new Error(`a page of check runs answered ${page.status}`);
        runs.push(...page.body.check_runs ?? []);
        path = page.nextPath;
      }
    }
    const statusKey = `status:${repository}@${sha}`;
    const status = await this.#request<{ statuses?: Array<{ context?: string; state?: string; updated_at?: string }> }>({
      repo: repository, path: `repos/${repository}/commits/${sha}/status?per_page=100`, etagKey: statusKey, deferEtag: true,
    });
    store.applyChecksRead(repository, sha, {
      ...(runsChanged ? { runs: runs.flatMap((run) => checkRunFromRest(run) ?? []) } : {}),
      ...(status.status === 200 ? {
        statuses: (status.body.statuses ?? []).flatMap(({ context, state, updated_at }) => (
          context && state ? [{ context, state, at: Date.parse(updated_at ?? '') || startedAt }] : []
        )),
      } : {}),
    }, startedAt);
    commitEtags([
      // The ETag of page 1 says nothing about the pages after it.
      ...(first.status === 200 && first.etag && first.nextPath === null ? [{ etagKey: runsKey, etag: first.etag }] : []),
      ...(status.status === 200 && status.etag ? [{ etagKey: statusKey, etag: status.etag }] : []),
    ]);
  }

  async #readReviews(loop: RepoLoop): Promise<void> {
    const wantedAt = loop.reviewsWantedAt;
    loop.reviewsWantedAt = null;
    try {
      const at = Date.now();
      const decisions = await this.#deps.readReviews(loop.repository, () => this.#spend('graphql'));
      loop.reviewsReadAt = at;
      for (const [number, reviewDecision] of decisions) this.#deps.store.applyPr(loop.repository, { number, reviewDecision });
    } catch (error) {
      loop.reviewsWantedAt = wantedAt;
      throw error;
    }
  }
}
