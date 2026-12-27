/**
 * PAN-7396: the one component that reads GitHub to keep the state store
 * current. One timer asks one question about every tracked repository (the
 * pulse, `pulse.ts`); the answer goes into the store, and says which few things
 * need a read of their own:
 *
 * - `list`: a repository with more open pull requests than the pulse asks for;
 * - `pr #n`: a pull request that left the open ones, to learn whether it merged;
 * - `checks #n`: the check rows of a pull request in the interest set;
 * - `ci`: the runs of the CI branch, once somebody asked for them.
 *
 * These go out one at a time, conditionally, and stop at an hourly limit of
 * the reader's own. A read that fails waits alone. Webhooks write the store as
 * well, and make the pulse rarer. While GitHub is not reachable, or refuses,
 * nothing is sent until the time the door or the refusal names.
 *
 * The first pulse goes out at the start, and automatic reads elsewhere wait for
 * its answer (`network/first-answer.ts`, PAN-7441).
 */
import { AsyncLocalStorage } from 'node:async_hooks';

import { commitEtags, forgetEtags, type GitHubRestRequest, type GitHubRestResult } from '../github-quota/github-rest.js';
import { isNoAnswer } from '../github-quota/no-answer.js';
import { hostOutage, onHostReachabilityChange } from '../network/breaker.js';
import { firstAnswerAsked, firstAnswerCame, firstAnswerFailed } from '../network/first-answer.js';
import { asWaitedFor, isDeliberate, withNetworkLane } from '../network/network-call.js';
import { isLowData, onDataModeChange } from '../network/data-mode.js';
import { isOverBudget, messageOf, NO_LOGIN, ReadPostponed, SpreadOut, TOO_BIG, untilOf } from './read-errors.js';
import { askFirstChecks, COMMITS_PER_QUESTION } from './checks-batch.js';
import { checksEtagKeys, listOpenPullRequests, MAX_LIST_PAGES, readCommitChecks, TOO_MANY_OPEN, type ListPage } from './detail-reads.js';
import { Holds } from './holds.js';
import { NO_ISSUES, type LocalAnswer, type LocalDefaultBranch, type LocalPullRequest } from './local-state.js';
import type { GitHubReaderStatus, RepositoryView } from './local-view.js';
import {
  askPulse, FINISHED_PAGE, FIRST_FINISHED_PAGE, isRepositoryName, MAX_OPEN_PAGE, OPEN_PAGE_SPARE,
  type PulseAnswer, type PulseBranch, type PulsePullRequest, type PulseTarget, type Rollup,
} from './pulse.js';
import { isRunning, quietWait, type GitHubStateReaderDeps, type ReaderLimit, type ReaderUsage, type RepoState, type Task, type Waiter } from './reader-state.js';
import { confirmedAtOf, type SavedChecks, type SavedRepository, type SavedState } from './saved.js';
import { factsFromRest, type PrRecord, type RestPullRequest } from './types.js';

const GITHUB_HOST = 'api.github.com';
const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

export const PULSE_MS = 5 * MINUTE;
/** While webhooks arrive for every active repository: repair only. */
export const REPAIR_PULSE_MS = 15 * MINUTE;
export const LOW_DATA_PULSE_MS = 15 * MINUTE;
/** With no dashboard page open and nothing running. */
export const UNATTENDED_PULSE_MS = 30 * MINUTE;
/** A repository somebody waits on, unless its webhooks arrive. Also the closest two pulses that a webhook asked for. */
export const HELD_PULSE_MS = MINUTE;
export const LOW_DATA_HELD_PULSE_MS = 2 * MINUTE;
/** Refreshes and the end of an outage: at most one pulse per this. */
export const TRIGGER_SPACING_MS = 30 * SECOND;
/** A review decision or `mergeable` a webhook left open is asked for this much later, together with whatever else changed. */
export const FOLLOW_UP_DELAY_MS = 10 * SECOND;
/** Such follow-ups for repositories nobody waits on share one pulse, at most this often. In low-data mode they wait for the next full one. */
export const FOLLOW_UP_SPACING_MS = 2 * MINUTE;
/** GitHub computes `mergeable` after it is asked for. Null after this many follow-ups stays null until something changes. */
const MERGEABLE_FOLLOW_UPS = 2;
/** Checks that webhooks should end, but went quiet. */
export const QUIET_CHECKS_MS = 10 * MINUTE;
/** The CI branch's runs are kept current this long after somebody last asked for them. */
export const CI_WANTED_MS = HOUR;
/** A wait asks for them again at least this often. */
const CI_WAITING_MS = 90 * SECOND;
export const REPO_LIST_MS = 10 * MINUTE;
/** How often the cadence itself is judged again (webhooks stopped, an agent started). Reads local state only. */
const RECHECK_MS = MINUTE;
/** Requests per hour and limit, 304s included. A guard against a mistake, not a budget to use up. */
export const GITHUB_STATE_HOURLY_LIMIT = 300;
/** Detail reads in the first two minutes, when everything else starts too. */
export const STARTUP_READS = 6;
export const STARTUP_MS = 2 * MINUTE;

const PULSE_BATCH = 40;
const MIN_PULSE_BATCH = 8;
const MAX_ASKED_BY_NUMBER = 50;
const FIRST_RETRY_MS = 30 * SECOND;
const MAX_RETRY_MS = 15 * MINUTE;

export type { GitHubStateReaderDeps, ReaderLimit, ReaderUsage };

/** Then the full size is tried again: GitHub may only have had a bad hour. */
const BATCH_CUT_MS = 6 * HOUR;
const backoff = (count: number): number => Math.min(FIRST_RETRY_MS * 2 ** (count - 1), MAX_RETRY_MS);

export class GitHubStateReader {
  readonly #deps: GitHubStateReaderDeps;
  readonly #repos = new Map<string, RepoState>();
  readonly #saved: SavedState;
  readonly #savedAt: number | null;
  readonly #holds = new Holds();
  /** `<repository> <task>` that a wait needs which somebody asked for (PAN-7557). */
  readonly #askedHolds = new Holds();
  readonly #spent = new Map<ReaderLimit, number[]>();
  readonly #usage: ReaderUsage = { app: 0, user: 0, graphql: 0, notModified: 0 };
  readonly #listeners = new Set<(repositories: readonly string[]) => void>();
  readonly #changed = new Set<string>();
  readonly #end = new AbortController();
  #waiters: Waiter[] = [];
  #afterRun: Array<() => void> = [];
  /** The reads of `wantChecks` that are under way. */
  readonly #asked = new Map<string, Promise<void>>();
  /** `<repository>@<commit>` that a question about several did not answer: they are read alone. */
  readonly #alone = new Set<string>();
  #unsubscribe: Array<() => void> = [];
  #timer: NodeJS.Timeout | null = null;
  /** The async context of `start`. A run is nobody's request, so it takes neither the lane nor the caller of whoever woke it. */
  #inOwnContext: <R>(run: () => R) => R = (run) => run();
  #running = false;
  #runAgain = false;
  #stopped = true;
  #startedAt = 0;
  #startupReads = 0;
  #listedAt: number | null = null;
  /** Any pulse; the triggers keep their distance from it. */
  #pulsedAt: number | null = null;
  /** The last pulse of every repository that GitHub answered. */
  #fullAt: number | null = null;
  #fullWanted = false;
  /** Why the last pulse got no answer. */
  #failure: { reason: string; since: number } | null = null;
  #failures = 0;
  /** Of these in a row, how many for want of a valid `gh` login. */
  #loginFailures = 0;
  #retryAt = 0;
  /** That wait is only for the budget of the looks, which holds nothing that somebody asked for (PAN-7552). */
  #overBudget = false;
  /** Somebody asked for the read that is under way. */
  #forSomebody = false;
  #batch = PULSE_BATCH;
  #batchCutAt = 0;
  /** Judged at every run. */
  #interval = PULSE_MS;
  #held: ReadonlySet<string> = new Set();

  constructor(deps: GitHubStateReaderDeps) {
    this.#deps = deps;
    this.#saved = deps.saved ?? {};
    this.#savedAt = confirmedAtOf(this.#saved);
    deps.store.onCommitDropped = (repository, sha) => forgetEtags(checksEtagKeys(repository, sha));
  }

  start(): void {
    this.#inOwnContext = AsyncLocalStorage.snapshot();
    this.#stopped = false;
    this.#startedAt = Date.now();
    let wasOffline = hostOutage(GITHUB_HOST) !== null;
    this.#unsubscribe = [
      this.#deps.store.onChange('*', (record) => this.#touch(record.key.repository)),
      onDataModeChange(() => this.wake()),
      onHostReachabilityChange((host, reachability) => {
        if (host !== GITHUB_HOST) return;
        if (reachability === 'online' && wasOffline) this.#backOnline();
        wasOffline = reachability === 'offline' || (wasOffline && reachability !== 'online');
      }),
    ];
    firstAnswerAsked(GITHUB_HOST);
    this.#arm(this.#startedAt);
  }

  stop(): void {
    this.#stopped = true;
    this.#end.abort();
    if (this.#timer) clearTimeout(this.#timer);
    for (const stop of this.#unsubscribe) stop();
    this.#settleWaiters(() => true);
    for (const resolve of this.#afterRun.splice(0)) resolve();
  }

  /** Requests sent since the start. */
  usage(): ReaderUsage {
    return { ...this.#usage };
  }

  repositories(): string[] {
    return this.#listedAt === null ? Object.keys(this.#saved) : [...this.#repos.keys()];
  }

  tracks(repository: string): boolean {
    return this.#repos.has(repository.toLowerCase());
  }

  status(): GitHubReaderStatus {
    return {
      lastPulseAt: this.#fullAt,
      ...(this.#fullAt === null && this.#savedAt !== null ? { savedAt: this.#savedAt } : {}),
      nextPulseAt: this.#stopped ? null : Math.max(this.#fullDueAt(), this.#refusedUntil()),
      failure: this.#failure,
      repositories: Object.fromEntries([...this.#repos].map(([repository, { confirmedAt, failure }]) => [repository, { confirmedAt, failure }])),
    };
  }

  /** After changes, once per batch of them. */
  onChange(listener: (repositories: readonly string[]) => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  /** What GitHub confirmed, and for a part it did not confirm yet, what was saved. */
  view(repository: string): RepositoryView | null {
    const saved = this.#saved[repository.toLowerCase()]?.view ?? null;
    const state = this.#repos.get(repository.toLowerCase());
    if (!state) return this.#listedAt === null ? saved : null;
    if (state.view) return state.view;
    const { store } = this.#deps;
    const statusUnknown = (record: PrRecord): boolean => {
      const [last, seen] = [state.checks.get(record.key.number), state.rollups.get(record.key.number)];
      return last?.statusUnknown === true && last.sha === record.headSha && seen?.sha === record.headSha && seen.rollup === 'pending';
    };
    const answer = <T>(value: T, confirmedAt: number): LocalAnswer<T> => ({ value, confirmedAt, restored: false });
    const local = (record: PrRecord): LocalPullRequest => ({
      ...record, checkRows: store.checkRows(record), advisoryRows: store.advisoryRows(record), statusUnknown: statusUnknown(record),
      checksRead: record.headSha !== null && store.checksFreshness(record.key.repository, record.headSha)?.complete === true,
    });
    state.view = {
      open: state.confirmedAt === null ? saved?.open ?? null
        : answer(store.listOpenPrs(state.repository).filter((record) => !state.gone.has(record.key.number)).map(local), state.confirmedAt),
      finished: state.finishedAt === null ? saved?.finished ?? null : answer(store.listFinishedPrs(state.repository).map(local), state.finishedAt),
      issuesChangedAt: state.issuesChangedAt ?? saved?.issuesChangedAt ?? null,
      defaultBranch: state.defaultBranch ?? saved?.defaultBranch ?? null,
    };
    return state.view;
  }

  /** What to save. A repository not confirmed since the start keeps what was saved for it. */
  toSave(): SavedState {
    return Object.fromEntries([...this.#repos.values()].flatMap((state): Array<[string, SavedRepository]> => {
      const { repository } = state;
      const view = this.view(repository);
      if (!view) return [];
      if (state.confirmedAt === null) return [[repository, { view, passed: this.#saved[repository]?.passed ?? {} }]];
      const passed = [...state.checks.values()].filter((last) => last.rollup === 'success')
        .map((last) => [last.sha, this.#deps.store.checkRecords(repository, last.sha)] as const);
      return [[repository, { view, passed: Object.fromEntries(passed) }]];
    }));
  }

  /** One pulse soon; right after a start, the first one. Resolves when it was applied, or could not be made. */
  async refresh(repository?: string): Promise<void> {
    const asked = isDeliberate();
    if (this.#stopped || this.#refusedUntil(asked) > Date.now()) return;
    const wanted = repository?.toLowerCase() ?? null;
    if (wanted !== null) {
      if (!this.#repos.has(wanted) && Date.now() - (this.#listedAt ?? 0) > MINUTE) await this.#syncRepositories();
      const state = this.#repos.get(wanted);
      // Asking about a repository GitHub does not show us, for each reader that finds nothing, would never end.
      if (!state || (state.failure && Date.now() - (state.askedAt ?? 0) < PULSE_MS)) return;
    }
    await new Promise<void>((resolve) => {
      this.#waiters.push({ repository: wanted, asked, resolve });
      this.wake();
    });
  }

  /** The operator opened a page: from now on the cadence of an attended dashboard counts. */
  pageOpened(): void {
    this.wake();
  }

  /** Somebody waits on this repository until the returned function is called. */
  hold(repository: string): () => void {
    const release = this.#holds.hold(repository.toLowerCase());
    this.wake();
    return release;
  }

  /** Whether somebody who asked waits for something of this repository. */
  isAskedFor(repository: string): boolean {
    return this.#askedHolds.hasAny(`${repository.toLowerCase()} `);
  }

  /** Until the returned function is called, somebody who asked waits for this: its reads, and the pulses of the repository, are no looks. */
  holdAsked(repository: string, key: 'ci' | `checks #${number}`): () => void {
    return this.#askedHolds.hold(`${repository.toLowerCase()} ${key}`);
  }

  /** The interest set grew: what the new PR lacks is read without waiting for a pulse. */
  async interestChanged(repository: string): Promise<void> {
    const state = this.#repos.get(repository.toLowerCase());
    if (state && state.confirmedAt !== null) await this.#planChecks(state);
    this.wake();
  }

  /**
   * Somebody asks for one PR whose checks were not read. Resolves when they are known, or could not be read. The limit of
   * the first reads after a start is for what nobody asks for: it does not hold this one (PAN-7529).
   */
  wantChecks(repository: string, number: number): Promise<void> {
    const state = this.#repos.get(repository.toLowerCase());
    if (!state) return Promise.resolve();
    const key = `checks #${number}`;
    const asked = isDeliberate();
    const id = `${state.repository} ${key} ${asked}`;
    const reading = this.#asked.get(id) ?? this.#readAsked(state, key, number, asked).finally(() => { this.#asked.delete(id); });
    this.#asked.set(id, reading);
    return reading;
  }

  async #readAsked(state: RepoState, key: string, number: number, asked: boolean): Promise<void> {
    if (this.#isInVain(state, key, asked, true)) return;
    this.#want(state, key, Date.now(), () => this.#readChecks(state, number, true), asked);
    await this.#nextRun();
  }

  /** Whether a read cannot go out now. Overdeck's own limits do not hold what somebody asked for. */
  #isInVain(state: RepoState, key: string, asked: boolean, passesStart = asked): boolean {
    this.#dropOwnLimit(state, key, asked, passesStart);
    return this.#stopped || this.#refusedUntil(asked) > Date.now() || state.failures.has(key);
  }

  #dropOwnLimit(state: RepoState, key: string, asked: boolean, passesStart = asked): void {
    const failure = state.failures.get(key);
    if ((passesStart && failure?.spreadOut) || (asked && failure?.overBudget)) state.failures.delete(key);
  }

  /** Resolves when everything that is due now was tried. */
  #nextRun(): Promise<void> {
    return new Promise((resolve) => {
      this.#afterRun.push(resolve);
      this.wake();
    });
  }

  /** Somebody reads the CI branch's runs. Resolves when they are known, or could not be read. */
  async wantCi(repository: string): Promise<void> {
    const state = this.#repos.get(repository.toLowerCase());
    if (!state || this.#deps.ciBranch(state.repository) === null) return;
    state.ciWantedAt = Date.now();
    const asked = isDeliberate();
    if (state.ci || this.#isInVain(state, 'ci', asked)) return;
    this.#want(state, 'ci', Date.now(), () => this.#readCi(state), asked);
    await this.#nextRun();
  }

  /** A webhook changed the CI branch's suites. Nothing is read when a `workflow_run` event names the suite meanwhile (PAN-7561). */
  ciChanged(repository: string): void {
    const state = this.#repos.get(repository.toLowerCase());
    if (!state || !this.#ciWanted(state) || !this.#deps.ciUnsettled(state.repository).unidentified) return;
    this.#want(state, 'ci', Math.max(Date.now() + FOLLOW_UP_DELAY_MS, (state.ci?.at ?? 0) + HELD_PULSE_MS), async () => {
      if (this.#deps.ciUnsettled(state.repository).unidentified) await this.#readCi(state);
    });
    this.wake();
  }

  /** GitHub is computing `mergeable` again, and sends no event when it is done. */
  wantMergeable(repository: string, number: number): void {
    this.#repos.get(repository.toLowerCase())?.mergeableFollowUps.set(number, 0);
    this.askSoon(repository);
  }

  /**
   * Something changed that only the pulse can say. `mergeWaits`: an approval, so the limit for looks does not refuse the
   * next pulse, and it comes as soon as for a repository that somebody waits on (PAN-7668).
   */
  askSoon(repository: string, mergeWaits = false): void {
    const state = this.#repos.get(repository.toLowerCase());
    if (!state) return;
    state.wantedAt ??= Date.now() + FOLLOW_UP_DELAY_MS;
    if (mergeWaits) state.approvedAt = Date.now();
    this.wake();
  }

  /** An `issues` webhook carries what the pulse would say. */
  issuesChanged(repository: string, updatedAt: string): void {
    const state = this.#repos.get(repository.toLowerCase());
    if (!state || (state.issuesChangedAt !== null && Date.parse(updatedAt) <= Date.parse(state.issuesChangedAt.value))) return;
    state.issuesChangedAt = { value: updatedAt, confirmedAt: Date.now(), restored: false };
    this.#touch(state.repository);
  }

  /** A webhook was applied to the store. */
  webhookApplied(repository: string): void {
    if (this.tracks(repository)) this.#touch(repository.toLowerCase());
  }

  /** Judge again what is due: something it depends on changed. */
  wake(): void {
    if (this.#running) this.#runAgain = true;
    else this.#arm(Date.now());
  }

  #backOnline(): void {
    this.#retryAt = 0;
    this.#fullWanted = true;
    for (const state of this.#repos.values()) {
      for (const [key, failure] of state.failures) {
        if (!failure.noAnswer) continue;
        state.failures.delete(key);
        const task = state.tasks.get(key);
        if (task) task.at = Date.now();
      }
    }
    this.wake();
  }

  #touch(repository: string): void {
    const state = this.#repos.get(repository);
    if (state) state.view = null;
    if (this.#changed.size === 0) {
      queueMicrotask(() => {
        const repositories = [...this.#changed];
        this.#changed.clear();
        for (const listener of this.#listeners) {
          try {
            listener(repositories);
          } catch (error) {
            console.warn(`[github-state] a change listener failed: ${messageOf(error)}`);
          }
        }
      });
    }
    this.#changed.add(repository);
  }

  // ── The schedule ─────────────────────────────────────────────────────────

  /** While this lies ahead, GitHub cannot be asked: a failure's wait, or the breaker's next probe. */
  #refusedUntil(asked = false): number {
    return Math.max(asked && this.#overBudget ? 0 : this.#retryAt, hostOutage(GITHUB_HOST)?.retryAt ?? 0);
  }

  /** When the next thing that somebody asked for can go out, also while the rest waits for the budget. */
  #nextAskedAt(): number {
    const times = [...this.#repos.values()].flatMap((state) => [...state.tasks.values()].flatMap((task) => (task.asked ? [task.at] : [])));
    return Math.max(this.#refusedUntil(true), Math.min(this.#askedPulseAt(), ...times));
  }

  /** When the next pulse is due that somebody who asked waits for. */
  #askedPulseAt(): number {
    const every = this.#waiters.some((waiter) => waiter.asked && waiter.repository === null) ? this.#triggerAt() : Infinity;
    return Math.min(every, ...[...this.#repos.values()].filter((state) => this.#isAskedFor(state)).map((state) => this.#dueAt(state)));
  }

  /** `#held` is as old as the last run. A wait that began since then counts at once. */
  #isWaitedOn = ({ repository }: RepoState): boolean => this.#held.has(repository) || this.#askedHolds.hasAny(`${repository} `);

  #isAskedFor({ repository, approvedAt }: RepoState): boolean {
    return approvedAt !== null || this.isAskedFor(repository)
      || this.#waiters.some((waiter) => waiter.asked && (waiter.repository === null || waiter.repository === repository));
  }

  #triggerAt(): number {
    return (this.#pulsedAt ?? -TRIGGER_SPACING_MS) + TRIGGER_SPACING_MS;
  }

  #fullDueAt(): number {
    if (this.#fullAt === null) return this.#startedAt;
    const cadence = this.#fullAt + this.#interval;
    return this.#fullWanted || this.#waiters.some((waiter) => waiter.repository === null) ? Math.min(cadence, this.#triggerAt()) : cadence;
  }

  /** When this repository alone is due; Infinity when only the full pulse asks about it. */
  #dueAt(state: RepoState): number {
    if (state.askedAt === null) return this.#triggerAt();
    const spacing = isLowData() ? LOW_DATA_HELD_PULSE_MS : HELD_PULSE_MS;
    const held = this.#isWaitedOn(state) && !this.#deps.webhooksArrive(state.repository);
    return Math.min(
      held ? state.askedAt + (state.failure ? PULSE_MS : spacing) : Infinity,
      this.#followUpAt(state, spacing),
      this.#waiters.some((waiter) => waiter.repository === state.repository) ? this.#triggerAt() : Infinity,
    );
  }

  /** Spaced over all repositories, so that many busy ones cost no more than one. */
  #followUpAt(state: RepoState, heldSpacing: number): number {
    const waitedOn = this.#isWaitedOn(state);
    if (state.wantedAt === null || (!waitedOn && isLowData())) return Infinity;
    return Math.max(state.wantedAt, (this.#pulsedAt ?? 0) + (waitedOn || state.approvedAt !== null ? heldSpacing : FOLLOW_UP_SPACING_MS));
  }

  async #judgeCadence(): Promise<void> {
    if (this.#listedAt === null || Date.now() - this.#listedAt >= REPO_LIST_MS) await this.#syncRepositories();
    const { store, webhooksArrive } = this.#deps;
    this.#held = new Set([...this.#holds.keys(), ...[...await this.#deps.heldRepositories()].map((repository) => repository.toLowerCase())]);
    const active = [...this.#repos.keys()].filter((repository) => this.#held.has(repository) || store.listOpenPrs(repository).length > 0);
    this.#interval = Math.max(
      active.length > 0 && active.every(webhooksArrive) ? REPAIR_PULSE_MS : PULSE_MS,
      isLowData() ? LOW_DATA_PULSE_MS : 0,
      await this.#deps.attended() ? 0 : UNATTENDED_PULSE_MS,
    );
  }

  #arm(at: number): void {
    if (this.#stopped) return;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = setTimeout(() => void this.#inOwnContext(() => this.#run()), Math.max(0, Math.max(at, Math.min(this.#refusedUntil(), this.#nextAskedAt())) - Date.now()));
    this.#timer.unref?.();
  }

  async #run(): Promise<void> {
    if (this.#running || this.#stopped) return;
    this.#running = true;
    try {
      do {
        this.#runAgain = false;
        await this.#judgeCadence();
        while (!this.#stopped) if (!await this.#step()) break;
      } while (this.#runAgain && !this.#stopped);
    } catch (error) {
      console.warn(`[github-state] ${messageOf(error)}`);
      this.#retryAt = Date.now() + FIRST_RETRY_MS;
      this.#overBudget = false;
    } finally {
      this.#running = false;
      for (const resolve of this.#afterRun.splice(0)) resolve();
      // A wait for a pulse that cannot be made now ends here, with the state as it is.
      this.#settleWaiters((waiter) => this.#refusedUntil(waiter.asked) > Date.now());
      const states = [...this.#repos.values()];
      if (states.length === 0) this.#settleWaiters(() => true);
      this.#arm(Math.min(
        Date.now() + RECHECK_MS, states.length === 0 ? Infinity : this.#fullDueAt(), ...states.map((state) => this.#dueAt(state)),
        ...states.flatMap((state) => [...state.tasks.values()].map((task) => task.at)),
      ));
    }
  }

  /** The most urgent thing that is due. False when nothing is, or nothing can be sent. */
  async #step(): Promise<boolean> {
    const now = Date.now();
    if (this.#refusedUntil(true) > now) return false;
    /** The budget is used up: only what somebody asked for goes out. */
    const onlyAsked = this.#refusedUntil() > now;
    const asked = this.#askedPulseAt() <= now;
    const states = [...this.#repos.values()];
    const full = states.length > 0 && this.#fullDueAt() <= now;
    const due = full ? states : states.filter((state) => this.#dueAt(state) <= now);
    if (due.length > 0 && (asked || !onlyAsked)) {
      // One more repository in the same request costs next to nothing.
      await this.#pulse(full ? states : states.filter((state) => state.wantedAt !== null || due.includes(state)), full, asked);
      return true;
    }
    if (await this.#readFirstChecks(states, now, onlyAsked)) return true;
    const tasks = states.flatMap((state) => [...state.tasks].map(([key, task]) => ({ state, key, task })))
      .filter(({ task }) => task.at <= now && (task.asked || !onlyAsked));
    const next = tasks.find(({ task }) => task.asked) ?? tasks[0];
    if (next) await this.#attempt(next.state, next.key, next.task);
    return next !== undefined;
  }

  #settleWaiters(answered: (waiter: Waiter) => boolean): void {
    const settled = this.#waiters.filter(answered);
    this.#waiters = this.#waiters.filter((waiter) => !settled.includes(waiter));
    for (const waiter of settled) waiter.resolve();
  }

  async #syncRepositories(): Promise<void> {
    try {
      const wanted = new Set((await this.#deps.listRepositories()).map((repository) => repository.toLowerCase()).filter(isRepositoryName));
      this.#listedAt = Date.now();
      for (const repository of this.#repos.keys()) if (!wanted.has(repository)) this.#repos.delete(repository);
      this.#settleWaiters(({ repository }) => repository !== null && !wanted.has(repository));
      for (const repository of wanted) {
        if (this.#repos.has(repository)) continue;
        this.#repos.set(repository, {
          repository, askedAt: null, confirmedAt: null, finishedAt: null, issuesChangedAt: null, defaultBranch: null, defaultBranchName: null, failure: null,
          gone: new Set(), rollups: new Map(), finishedPage: FIRST_FINISHED_PAGE, pages: [], wantedAt: null, approvedAt: null, tasks: new Map(), failures: new Map(),
          checks: new Map(), mergeableFollowUps: new Map(), ciHead: null, ci: null, ciWantedAt: null, view: null,
        });
      }
      if (this.#repos.size === 0) firstAnswerCame(GITHUB_HOST); // Nothing to ask about.
    } catch (error) {
      this.#listedAt = Date.now() - REPO_LIST_MS + RECHECK_MS;
      console.warn(`[github-state] could not list the tracked repositories: ${messageOf(error)}`);
    }
  }

  // ── The pulse ────────────────────────────────────────────────────────────

  async #targetOf(state: RepoState): Promise<PulseTarget> {
    const { store, ciBranch } = this.#deps;
    const open = store.listOpenPrs(state.repository);
    const openPage = state.confirmedAt === null ? MAX_OPEN_PAGE : Math.min(MAX_OPEN_PAGE, open.length + OPEN_PAGE_SPARE);
    let numbers: number[] = [];
    if (state.confirmedAt !== null && open.length > openPage) {
      const newest = new Set([...open].sort((a, b) => Date.parse(b.updatedAt ?? '') - Date.parse(a.updatedAt ?? '')).slice(0, openPage).map((record) => record.key.number));
      const interest = await this.#deps.interest(state.repository);
      numbers = open.map((record) => record.key.number).filter((number) => interest.has(number) && !newest.has(number)).slice(0, MAX_ASKED_BY_NUMBER);
    }
    const branch = ciBranch(state.repository);
    return {
      repository: state.repository, openPage, finishedPage: state.finishedPage, numbers,
      ...(branch !== null && branch !== state.defaultBranchName ? { ciBranch: branch } : {}),
    };
  }

  async #pulse(states: readonly RepoState[], full: boolean, forSomebody: boolean): Promise<void> {
    const startedAt = Date.now();
    this.#pulsedAt = startedAt;
    const targets = await Promise.all(states.map((state) => this.#targetOf(state)));
    let answered = false;
    for (let from = 0; from < states.length && !this.#stopped;) {
      if (startedAt - this.#batchCutAt >= BATCH_CUT_MS) this.#batch = PULSE_BATCH;
      const size = this.#batch;
      const batch = states.slice(from, from + size);
      try {
        this.#spend('graphql');
        const ask = () => askPulse(targets.slice(from, from + size), this.#deps.graphql, this.#end.signal);
        const results = await (forSomebody ? asWaitedFor(ask) : ask());
        if (this.#stopped) return;
        answered = true;
        for (const [index, result] of results.entries()) {
          const state = batch[index]!;
          state.askedAt = startedAt;
          // An approval that came while this was on its way may not be in the answer.
          if (state.approvedAt === null || state.approvedAt <= startedAt) state.wantedAt = state.approvedAt = null;
          if (result.ok) await this.#apply(state, result.answer, startedAt);
          else this.#failed(state, result.reason);
        }
      } catch (error) {
        if (this.#stopped) return;
        const reason = messageOf(error);
        if (this.#failure?.reason !== reason) console.warn(`[github-state] the pulse failed: ${reason}`);
        this.#failure = { reason, since: this.#failure?.since ?? Date.now() };
        this.#failures += 1;
        this.#loginFailures = NO_LOGIN.test(reason) ? this.#loginFailures + 1 : 0;
        this.#retryAt = Math.max(untilOf(error) ?? hostOutage(GITHUB_HOST)?.retryAt ?? Date.now() + backoff(this.#failures), Date.now() + SECOND);
        this.#overBudget = isOverBudget(error);
        if (this.#loginFailures >= 2) firstAnswerCame(GITHUB_HOST);
        else firstAnswerFailed(GITHUB_HOST, this.#retryAt);
        if (!isNoAnswer(error) && TOO_BIG.test(reason)) {
          this.#batch = Math.max(MIN_PULSE_BATCH, Math.ceil(Math.min(size, batch.length) / 2));
          this.#batchCutAt = startedAt;
        }
        return;
      }
      from += size;
    }
    if (!answered) return;
    this.#failure = null;
    this.#failures = 0;
    this.#loginFailures = 0;
    this.#retryAt = 0;
    if (full) {
      this.#fullAt = startedAt;
      this.#fullWanted = false;
      firstAnswerCame(GITHUB_HOST);
    }
    const asked = new Set(states.map((state) => state.repository));
    this.#settleWaiters(({ repository }) => (repository === null ? full : asked.has(repository) && !this.#needsFirstList(this.#repos.get(repository))));
    this.#deps.store.sweep();
  }

  /** GitHub listed only a part of its open pull requests, and nothing is known until the rest is read, which is next. */
  #needsFirstList = (state: RepoState | undefined): boolean => state?.confirmedAt === null && (state.tasks.get('list')?.at ?? Infinity) <= Date.now();

  /** What was known stays, with its age; the repository only counts as not answered. */
  #failed(state: RepoState, reason: string): void {
    if (state.failure?.reason !== reason) console.warn(`[github-state] ${state.repository}: ${reason}`);
    state.failure = { reason, since: state.failure?.since ?? Date.now() };
  }

  async #apply(state: RepoState, answer: PulseAnswer, startedAt: number): Promise<void> {
    const { repository } = state;
    const { store } = this.#deps;
    const first = state.confirmedAt === null;
    const apply = ({ facts, rollup }: PulsePullRequest) => {
      const before = store.getPrByNumber(repository, facts.number);
      const fresh = before === null || before.updatedAt !== facts.updatedAt;
      store.applyPr(repository, facts);
      state.gone.delete(facts.number);
      if (facts.state !== 'open') this.#forget(state, facts.number);
      else if (facts.headSha) state.rollups.set(facts.number, { sha: facts.headSha, rollup });
      return fresh;
    };

    if (answer.finished) {
      const fresh = answer.finished.filter(apply);
      // When every row is news, there may be more behind them.
      state.finishedPage = state.finishedAt !== null && fresh.length === answer.finished.length && fresh.length >= FINISHED_PAGE ? FIRST_FINISHED_PAGE : FINISHED_PAGE;
      state.finishedAt = startedAt;
    }
    answer.asked.forEach(apply);
    if (answer.open) {
      answer.open.prs.forEach(apply);
    }
    const failure = answer.open ? this.#settleOpen(state, answer.open, startedAt) : 'GitHub did not list the pull requests';
    if (failure !== null) this.#failed(state, failure);
    else if (!state.tasks.has('list')) state.failure = null;
    if (answer.issuesChangedAt !== undefined) {
      const value = answer.issuesChangedAt ?? NO_ISSUES;
      if (value !== state.issuesChangedAt?.value) this.#touch(repository);
      state.issuesChangedAt = { value, confirmedAt: startedAt, restored: false };
    }
    if (answer.defaultBranch) state.defaultBranchName = answer.defaultBranch.name;
    if (answer.defaultBranch?.rollup !== undefined) {
      const { sha, rollup } = answer.defaultBranch;
      if (sha !== state.defaultBranch?.value.sha || rollup !== state.defaultBranch.value.checks) this.#touch(repository);
      const watched = this.#deps.ciBranch(repository);
      const workflows = answer.workflows === undefined || (watched !== null && watched !== answer.defaultBranch.name) ? {} : { workflows: answer.workflows };
      state.defaultBranch = { value: { sha, checks: rollup, ...workflows }, confirmedAt: startedAt, restored: false };
    }
    if (first && state.confirmedAt !== null) this.#touch(repository);
    state.view = null;

    await this.#planChecks(state);
    this.#planCi(state, answer);
    this.#followUpMergeable(state, await this.#deps.interest(repository));
  }

  /** Compare the store's open PRs with GitHub's: which ones left, and whether a full listing is needed. Returns why the repository cannot be tracked. */
  #settleOpen(state: RepoState, open: NonNullable<PulseAnswer['open']>, startedAt: number): string | null {
    const { repository } = state;
    const known = this.#deps.store.listOpenPrs(repository).filter((record) => !state.gone.has(record.key.number));
    if (open.prs.length >= open.total) {
      const listed = new Set(open.prs.map((pr) => pr.facts.number));
      // A PR the store learned of after the question was asked is not missing from the answer.
      this.#leave(state, known.filter((record) => !listed.has(record.key.number) && record.changedAt < startedAt));
      state.tasks.delete('list');
      state.confirmedAt = startedAt;
      this.#deps.store.markSeeded(repository);
      return null;
    }
    // An absent PR may only be further down. The numbers of open ones tell whether anything is missing.
    if (state.confirmedAt !== null && known.length === open.total) {
      state.confirmedAt = startedAt;
      return null;
    }
    if (open.total > MAX_LIST_PAGES * 100) return TOO_MANY_OPEN;
    this.#want(state, 'list', Date.now(), () => this.#list(state), state.confirmedAt === null && this.#isAskedFor(state));
    return null;
  }

  /** These are open in the store but not on GitHub. Until a read says what became of them, they are unknown. */
  #leave(state: RepoState, records: readonly PrRecord[]): void {
    for (const { key: { number } } of records) {
      state.gone.add(number);
      this.#want(state, `pr #${number}`, Date.now(), () => this.#readPr(state, number));
      this.#touch(state.repository);
    }
  }

  #forget(state: RepoState, number: number): void {
    for (const map of [state.rollups, state.checks, state.mergeableFollowUps]) map.delete(number);
  }

  #followUpMergeable(state: RepoState, interest: ReadonlySet<number>): void {
    for (const number of interest) {
      const record = this.#deps.store.getPrByNumber(state.repository, number);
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

  // ── What is read in detail ───────────────────────────────────────────────

  async #planChecks(state: RepoState): Promise<void> {
    const { repository } = state;
    const { store } = this.#deps;
    for (const number of await this.#deps.interest(repository)) {
      const record = store.getPrByNumber(repository, number);
      if (record?.state !== 'open' || !record.headSha || state.gone.has(number)) continue;
      if (this.#checksDue(state, record)) this.#want(state, `checks #${number}`, Date.now(), () => this.#readChecks(state, number));
    }
  }

  /**
   * Whether the head's checks may have changed. A finished check does not move
   * the PR's `updatedAt`, and the rollup hides it while any other check runs,
   * an advisory one included. So as long as something may still run, the checks
   * are read again at each pulse, more and more rarely while nothing changes.
   * A rolled-up failure hides it too: while an advisory check stays failed, a
   * required one can pass on a rerun. So a failure is read again as well, for a
   * pull request somebody waits on every 5 minutes.
   */
  #checksDue(state: RepoState, record: PrRecord): boolean {
    const { repository } = state;
    const { store } = this.#deps;
    const { number } = record.key;
    const sha = record.headSha!;
    const seen = state.rollups.get(number);
    const rollup = seen?.sha === sha ? seen.rollup : undefined;
    const known = store.checksFreshness(repository, sha);
    const settle = (checks: SavedChecks) => {
      store.applyChecksRead(repository, sha, checks, Date.now());
      state.checks.set(number, { sha, rollup, at: Date.now(), quiet: 0 });
      this.#touch(repository);
      return false;
    };
    if (!known?.complete) {
      if (rollup === 'none') return settle({ runs: [], statuses: [] });
      const passed = this.#saved[repository]?.passed[sha];
      return rollup === 'success' && passed ? settle(passed) : true;
    }

    const now = Date.now();
    const live = this.#deps.webhooksArrive(repository);
    const last = state.checks.get(number);
    const agrees = rollup === 'success' ? record.checks === 'green' : rollup === 'failure' ? record.checks === 'red' : rollup === 'pending' && record.checks === 'pending';
    if (rollup !== undefined && (last?.sha !== sha || last.rollup !== rollup)) {
      if (!live || !agrees) return true;
      state.checks.set(number, { sha, rollup, at: known.readAt ?? now, quiet: 0 });
    }
    const running = store.checkRows(record).some(isRunning);
    if (!running && (live || rollup === undefined || rollup === 'success' || rollup === 'none')) return false;
    if (live) return now - Math.max(known.readAt ?? 0, known.eventAt ?? 0, record.changedAt) >= QUIET_CHECKS_MS;
    const held = this.#deps.heldPullRequests(repository).includes(number);
    if (held && (running || rollup !== 'failure' || !agrees)) return true;
    return now - (last?.at ?? 0) >= quietWait(held ? 0 : last?.quiet ?? 0);
  }

  #ciWanted(state: RepoState): boolean {
    return state.ciWantedAt !== null && Date.now() - state.ciWantedAt < CI_WANTED_MS;
  }

  #planCi(state: RepoState, answer: PulseAnswer): void {
    const branch = this.#deps.ciBranch(state.repository);
    if (branch === null) return;
    const head = [answer.ciBranch, answer.defaultBranch].find((candidate) => candidate?.name === branch);
    if (head) state.ciHead = head;
    if (!state.ciHead || !this.#ciWanted(state)) return;
    const { sha, rollup } = state.ciHead;
    const { running, unidentified } = this.#deps.ciUnsettled(state.repository);
    const live = this.#deps.webhooksArrive(state.repository);
    const { ci } = state;
    let changed = !ci || ci.sha !== sha || ci.rollup !== rollup;
    if (ci && changed && live && this.#deps.ciEventsAgree(state.repository, sha, rollup)) {
      // Events said it already (PAN-7561). Remembered, or a return to the state of the last read would be no change.
      state.ci = { ...ci, sha, rollup };
      changed = false;
    }
    const waits = !live && (running || rollup === 'pending')
      && (Date.now() - state.ciWantedAt! < CI_WAITING_MS || Date.now() - (ci?.at ?? 0) >= quietWait(ci?.quiet ?? 0));
    if (changed || unidentified || waits) this.#want(state, 'ci', Date.now(), () => this.#readCi(state));
  }

  async #readCi(state: RepoState): Promise<void> {
    const [branch, at, before] = [this.#deps.ciBranch(state.repository), Date.now(), this.#usage.notModified];
    if (branch === null) return;
    await this.#deps.readCi(state.repository, branch, (request) => this.#request(request));
    const same = state.ci?.sha === state.ciHead?.sha && this.#usage.notModified > before;
    state.ci = { sha: state.ciHead?.sha ?? '', rollup: state.ciHead?.rollup, at, quiet: same ? (state.ci?.quiet ?? 0) + 1 : 0 };
  }

  #want(state: RepoState, key: string, at: number, run: () => Promise<void>, asked = false): void {
    const forSomebody = asked || state.tasks.get(key)?.asked === true || this.#askedHolds.has(`${state.repository} ${key}`);
    this.#dropOwnLimit(state, key, forSomebody);
    state.tasks.set(key, { at: Math.max(at, state.failures.get(key)?.retryAt ?? 0), run, asked: forSomebody });
  }

  async #attempt(state: RepoState, key: string, task: Task): Promise<void> {
    // Taken off first: the read itself may plan the same thing again.
    state.tasks.delete(key);
    this.#forSomebody = task.asked === true;
    try {
      await task.run();
      state.failures.delete(key);
    } catch (error) {
      if (this.#stopped) return;
      // A quota pause, a refusal and the reader's own limit all say when to go on.
      const previous = state.failures.get(key);
      const count = (previous?.count ?? 0) + 1;
      const message = messageOf(error);
      const retryAt = Math.max(untilOf(error) ?? Date.now() + backoff(count), Date.now() + SECOND);
      state.failures.set(key, { count, message, retryAt, noAnswer: isNoAnswer(error), spreadOut: error instanceof SpreadOut, overBudget: isOverBudget(error) });
      if (key === 'list' && !(error instanceof ReadPostponed)) this.#failed(state, message);
      if (previous?.message !== message && !(error instanceof ReadPostponed) && !isNoAnswer(error)) console.warn(`[github-state] ${state.repository}: ${key} read failed: ${message}`);
      const planned = state.tasks.get(key) ?? { at: retryAt, run: task.run };
      state.tasks.set(key, { ...planned, asked: planned.asked === true || task.asked === true });
    } finally {
      this.#forSomebody = false;
      if (key === 'list') this.#settleWaiters((waiter) => waiter.repository === state.repository);
    }
  }

  /** Send one request, and count it. The schedule runs one at a time. */
  async #request<T>(request: Omit<GitHubRestRequest, 'caller'>, asked = false): Promise<GitHubRestResult<T>> {
    const startupEnds = this.#startedAt + STARTUP_MS;
    if (!asked && !this.#forSomebody && Date.now() < startupEnds) {
      if (this.#startupReads >= STARTUP_READS) throw new SpreadOut('the first reads after a start are spread out', startupEnds);
      this.#startupReads += 1;
    }
    // Finding the pool and a new installation token are requests too, and name no caller of their own.
    const send = () => withNetworkLane('pulse', async () => {
      this.#spend(await this.#deps.poolOf(request.repo));
      return this.#deps.rest<T>(request);
    });
    // Only the request is marked. What a changed store starts next was asked for by nobody.
    const result = await (this.#forSomebody ? asWaitedFor(send) : send());
    if (result.status === 304) this.#usage.notModified += 1;
    return result;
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

  /** Nothing is applied, and no ETag is kept, unless every page answered. */
  async #list(state: RepoState): Promise<void> {
    const { repository } = state;
    const { store } = this.#deps;
    const startedAt = Date.now();
    const { pages, rows, etags } = await listOpenPullRequests(repository, state.pages, (request) => this.#request(request));
    const listed = new Set(pages.flatMap((page) => page.numbers));
    for (const row of rows) store.applyPr(repository, factsFromRest(row));
    for (const number of listed) state.gone.delete(number);
    this.#leave(state, store.listOpenPrs(repository)
      .filter((record) => !listed.has(record.key.number) && !state.gone.has(record.key.number) && record.changedAt < startedAt));
    state.pages = pages;
    state.confirmedAt = startedAt;
    state.failure = null;
    commitEtags(etags);
    store.markSeeded(repository);
    this.#touch(repository);
    await this.#planChecks(state);
  }

  /** A PR that is no longer open: merged, closed, or gone. */
  async #readPr(state: RepoState, number: number): Promise<void> {
    const { repository } = state;
    const { store } = this.#deps;
    // A webhook or the list of finished ones may have said it meanwhile.
    if (!state.gone.has(number) || store.getPrByNumber(repository, number)?.state !== 'open') {
      state.gone.delete(number);
      return;
    }
    // No ETag: this is asked once, and "not modified" would not say what became of it.
    const answer = await this.#request<RestPullRequest>({ repo: repository, path: `repos/${repository}/pulls/${number}` });
    if (answer.status === 404) store.dropPr(repository, number);
    else if (answer.status === 200) store.applyPr(repository, factsFromRest(answer.body));
    state.gone.delete(number);
    this.#forget(state, number);
    this.#touch(repository);
  }

  /**
   * The due checks of commits that nobody read yet, in one question (PAN-7532). It is one request, so the limit of the first
   * reads does not hold it. What it does not bring is read alone. False when none is due.
   */
  async #readFirstChecks(states: readonly RepoState[], now: number, onlyAsked: boolean): Promise<boolean> {
    const { store, graphql } = this.#deps;
    const due = states.flatMap((state) => [...state.tasks].flatMap(([key, task]) => {
      const number = key.startsWith('checks #') ? Number(key.slice(8)) : NaN;
      const sha = task.at <= now ? store.getPrByNumber(state.repository, number)?.headSha : null;
      if (!sha || this.#alone.has(`${state.repository}@${sha}`) || store.checksFreshness(state.repository, sha)?.complete) return [];
      return [{ state, key, number, sha, repository: state.repository, asked: task.asked === true }];
    })).sort((a, b) => Number(b.asked) - Number(a.asked)).slice(0, COMMITS_PER_QUESTION);
    const asked = due[0]?.asked === true;
    if (due.length === 0 || (onlyAsked && !asked)) return false;
    // Whatever comes of the question: a commit is in one only once.
    for (const { repository, sha } of due) this.#alone.add(`${repository}@${sha}`);
    const startedAt = Date.now();
    const ask = () => withNetworkLane('pulse', async () => {
      this.#spend('graphql');
      return askFirstChecks(due, graphql, this.#end.signal);
    });
    const reads = await (asked ? asWaitedFor(ask) : ask()).catch((error: unknown) => {
      if (!this.#stopped && !isNoAnswer(error) && !(error instanceof ReadPostponed)) console.warn(`[github-state] the checks of ${due.length} commits could not be read together: ${messageOf(error)}`);
      if (isOverBudget(error)) {
        // Nobody asked GitHub. One question for all of them comes when a place is free, not one for each (PAN-7668).
        const at = Math.max(untilOf(error) ?? 0, Date.now() + SECOND);
        for (const { state, key, repository, sha } of due) {
          this.#alone.delete(`${repository}@${sha}`);
          const task = state.tasks.get(key);
          if (task) task.at = at;
        }
      }
      return due.map(() => null);
    });
    for (const [index, { state, key, number, sha, repository }] of due.entries()) {
      const read = reads[index];
      if (!read) continue;
      this.#alone.delete(`${repository}@${sha}`); // Its checks are known now, so nothing asks for it together again.
      store.applyChecksRead(repository, sha, read, startedAt);
      state.tasks.delete(key);
      const seen = state.rollups.get(number);
      state.checks.set(number, { sha, rollup: seen?.sha === sha ? seen.rollup : undefined, at: startedAt, quiet: 0 });
      this.#touch(repository);
    }
    return true;
  }

  async #readChecks(state: RepoState, number: number, asked = false): Promise<void> {
    const { repository } = state;
    const { store } = this.#deps;
    const record = store.getPrByNumber(repository, number);
    const sha = record?.headSha;
    if (record?.state !== 'open' || !sha) return;
    const seen = state.rollups.get(number);
    const rollup = seen?.sha === sha ? seen.rollup : undefined;
    const last = state.checks.get(number);
    const unchanged = last?.sha === sha && last.rollup === rollup;
    const before = store.checkRows(record);
    // Pending, and no known row runs: only a commit status can be the reason (PAN-7420).
    const unexplained = () => rollup === 'pending' && ![...store.checkRows(record), ...store.advisoryRows(record)].some(isRunning);
    // Most repositories report no commit status, or finished ones: only a new sign is worth the second request. A failed
    // rollup hides one: it stays failed, through an advisory check, whatever a required status does. Unchanged is a 304.
    const statuses = !unchanged || rollup === 'failure' || unexplained() || before.some((row) => row.context !== undefined && isRunning(row));
    if (last && unexplained()) {
      // Until they answer, the finished rows are not the whole truth.
      state.checks.set(number, { ...last, statusUnknown: true });
      this.#touch(repository);
    }
    const startedAt = Date.now();
    const { commit, ...read } = await readCommitChecks(repository, sha, (request) => this.#request(request, asked), { statuses });
    store.applyChecksRead(repository, sha, read, startedAt);
    commit();
    const same = unchanged && JSON.stringify(store.checkRows(record)) === JSON.stringify(before);
    state.checks.set(number, { sha, rollup, at: startedAt, quiet: same ? last.quiet + 1 : 0, statusUnknown: !statuses && unexplained() });
    this.#touch(repository);
  }
}
