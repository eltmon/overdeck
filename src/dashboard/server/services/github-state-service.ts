/**
 * PAN-6698, PAN-7396: runs the GitHub state store and its one reader in the
 * primary dashboard, and answers `gitHubLocalState()` there.
 *
 * `github_reader.mode`, read once at start:
 * - `serve` (default): webhooks and the reader fill the store; waits, and every
 *   reader of `gitHubLocalState()`, are answered from it.
 * - `off`: nothing runs, and there is no local state.
 *
 * What was known before the start is shown from disk until GitHub confirms it
 * (`lib/github-state/saved.ts`).
 */
import type { GitHubQuotaCaller } from '@overdeck/contracts';

import { listAgentStatesAsync } from '../../../lib/agents/agent-state-read.js';
import { doubtMainRuns, mainRunsMoved } from '../../../lib/ci/main-runs.js';
import { resolveProjectForRepo } from '../../../lib/ci/project-ci-observation.js';
import { loadConfigNoMigration } from '../../../lib/config-yaml.js';
import { getBotIdentity } from '../../../lib/github-app.js';
import { appCoversRepo } from '../../../lib/github-app-installations.js';
import { githubRest, type GitHubRestRequest } from '../../../lib/github-quota/github-rest.js';
import { githubGraphqlPartial } from '../../../lib/github-quota/graphql-partial.js';
import { setActiveGitHubState } from '../../../lib/github-state/active.js';
import { checkPlanOf } from '../../../lib/github-state/check-plans.js';
import { setDeferred } from '../../../lib/github-state/deferred.js';
import type { GitHubReaderMode } from '../../../lib/github-state/config.js';
import { onHostReachabilityChange } from '../../../lib/network/breaker.js';
import { isLastingFailure } from '../../../lib/github-state/check-problem.js';
import { doubtIssueEvents } from '../../../lib/github-state/issue-events.js';
import { doubtPrEvents } from '../../../lib/github-state/pr-events.js';
import { pulseWanted, pulseWantedByEvent } from '../../../lib/github-state/pulse-askers.js';
import { InterestSet, isPipelineBranch } from '../../../lib/github-state/interest.js';
import { setGitHubLocalState } from '../../../lib/github-state/local-state.js';
import { type GitHubLocalStateSnapshot, type GitHubReaderStatus, localStateFrom } from '../../../lib/github-state/local-view.js';
import type { PulseGraphql } from '../../../lib/github-state/pulse.js';
import type { TakenPulseCounts } from '../../../lib/github-state/pulse-counts.js';
import { GitHubStateReader, HELD_PULSE_MS, type GitHubStateReaderDeps } from '../../../lib/github-state/reader.js';
import { reduceGitHubWebhook, type GitHubStateSink } from '../../../lib/github-state/reducers.js';
import { readSavedState, type SavedState, StateSaver } from '../../../lib/github-state/saved.js';
import { GitHubStateStore } from '../../../lib/github-state/store.js';
import { listStandingManagedBotItems } from '../../../lib/overdeck/managed-bot-item-records.js';
import { listPullRequestWatches } from '../../../lib/overdeck/pull-request-watches.js';
import { firstAnswer, firstAnswerCame } from '../../../lib/network/first-answer.js';
import { asAsked, isDeliberate } from '../../../lib/network/network-call.js';
import { isRepositoryResting, onWoken } from '../../../lib/projects/resting.js';
import { settleWithin } from '../../../lib/time-limit.js';
import { getEventStore } from '../event-store.js';
import { followedOpenPullRequests, MAX_FOLLOWED_REPOSITORIES } from './pr-sync-local.js';
import { hasUnidentifiedSuite, readBranchRuns } from './github-wait/ci-reader.js';
import { ciHeadOf, ciSuitesOf, doubtPushedCommits, eventsAgree, notePushedCommit, readBranchRecord, recordCiCheck, recordCommitSuite } from './github-wait/commit-ring.js';
import { ciViewOf, existingDataSource, serveGitHubStateFrom } from './github-wait/sources.js';
import { prViewOf, storeSource } from './github-wait/store-source.js';
import { isPageOpen, onPageOpened } from './page-open.js';
import { projectRepositories } from './project-repositories.js';
import { isWebhookRelayRunningInLastSample } from './system-health-service.js';
import { workBranches } from './work-branches.js';

const CALLER: GitHubQuotaCaller = 'github-state';
/** A repository counts as sending webhooks while one arrived this recently. */
const WEBHOOK_RECEIPT_MS = 24 * 60 * 60_000;
/** The deacon renews what it holds with each request; a hold it stops renewing ends after this. */
export const REMOTE_HOLD_MS = 90_000;

/**
 * The repositories of the projects (`project-repositories.ts`), and those of
 * followed PRs (PAN-7396): without them those stay unknown.
 */
async function trackedRepositories(): Promise<string[]> {
  const tracked = new Map<string, string>();
  const add = (repository: string) => {
    if (!tracked.has(repository.toLowerCase())) tracked.set(repository.toLowerCase(), repository);
  };
  for (const repositories of (await projectRepositories()).values()) repositories.forEach(add);
  const watched = (await listPullRequestWatches().catch(() => [])).filter((watch) => watch.host === 'github.com');
  const limit = tracked.size + MAX_FOLLOWED_REPOSITORIES;
  for (const { repository } of [...watched, ...followedPullRequests()]) if (tracked.size < limit) add(repository);
  return [...tracked.values()];
}

function followedPullRequests(): ReturnType<typeof followedOpenPullRequests> {
  try {
    return followedOpenPullRequests();
  } catch (error) {
    console.warn(`[github-state] the followed pull requests could not be read: ${error instanceof Error ? error.message : String(error)}`);
    return [];
  }
}

/** An item of a bot that waits for a pull request goes on when its checks are over, whatever its branch is called (PAN-8445). */
const awaitedByBots = (repository: string): number[] => listStandingManagedBotItems().flatMap(({ wait, pullRequest }) =>
  (wait?.on.kind === 'pull-request' && pullRequest?.host === 'github.com' && pullRequest.repository.toLowerCase() === repository ? [pullRequest.number] : []));

export interface GitHubStateServiceDeps {
  readMode?: () => Promise<GitHubReaderMode>;
  graphql?: PulseGraphql;
  rest?: (request: GitHubRestRequest) => ReturnType<typeof githubRest>;
  readSaved?: () => Promise<SavedState>;
  writeSaved?: (state: SavedState) => Promise<void>;
  listRepositories?: () => Promise<readonly string[]>;
  relayRunning?: () => boolean;
  coversRepo?: (repository: string) => Promise<boolean>;
  attended?: () => Promise<boolean>;
  workBranches?: GitHubStateReaderDeps['workBranches'];
  /** Awaited before the first pulse, for at most 5 seconds: what rests (PAN-7684), and how often each repository is asked about (PAN-7683). */
  beforeStart?: () => Promise<void>;
}

const BEFORE_START_LIMIT_MS = 5_000;

class NotModified extends Error {}

/** They change what a page shows about a pull request, but nothing the store holds. */
const DISCUSSION_EVENTS: ReadonlySet<string> = new Set(['issue_comment', 'pull_request_review', 'pull_request_review_comment', 'pull_request_review_thread']);

function emit(type: 'github.pr_state_changed' | 'github.ci_state_changed', payload: unknown): void {
  try {
    getEventStore().emitOnly({ type, timestamp: new Date().toISOString(), payload } as never);
  } catch {
    // The event store is not ready yet; the next change is published.
  }
}

const defaultAttended = async (): Promise<boolean> => (
  isPageOpen() || (await listAgentStatesAsync()).some((state) => state.status === 'running' || state.status === 'starting')
);

interface RunningService {
  reader: GitHubStateReader;
  stop: () => void;
  snapshot: (request: SnapshotRequest) => Promise<GitHubLocalStateSnapshot>;
  status: () => GitHubReaderStatus;
  waitedOn: () => string[];
}

export interface SnapshotRequest {
  /** Ask GitHub first: about one repository, or about all. */
  refresh?: string | true | undefined;
  /** Something changed that the state cannot have yet. Without it the asker only lacks an answer, and gets the one that is here while it is fresh (PAN-7615). */
  changed?: boolean | undefined;
  /** Repositories the asking process holds, until its next request. */
  hold?: readonly string[] | undefined;
  /** Wait for GitHub's first answer after the start, for at most 10 seconds (PAN-7441). */
  first?: boolean | undefined;
}

let running: RunningService | null = null;
let switchedOff = false;

/** What the deacon reads over localhost. Null while the reader has not started. */
export async function gitHubLocalStateSnapshot(request: SnapshotRequest = {}): Promise<GitHubLocalStateSnapshot | 'off' | null> {
  if (request.first) await firstAnswer('api.github.com');
  return running ? running.snapshot(request) : switchedOff ? 'off' : null;
}

/** How current the GitHub data is. Null while no reader runs here. */
export function gitHubReaderStatus(): GitHubReaderStatus | null {
  return running?.status() ?? null;
}

/** What the reader asked since the last call (PAN-7683). */
export function takeGitHubPulseCounts(): TakenPulseCounts {
  return running?.reader.takePulseCounts() ?? { requests: 0, whole: 0, short: 0, lateMs: 0 };
}

/** The repositories on which a wait, the Deacon or a merge waits now (PAN-7680). */
export function gitHubRepositoriesWaitedOn(): string[] {
  return running?.waitedOn() ?? [];
}

function run(saved: SavedState, deps: GitHubStateServiceDeps, onChange: (repositories: readonly string[]) => void): RunningService {
  const rest = deps.rest ?? githubRest;
  const coversRepo = deps.coversRepo ?? ((repository: string) => {
    const [owner = '', name = ''] = repository.split('/');
    return appCoversRepo(owner, name);
  });
  const store = new GitHubStateStore();
  const interest = new InterestSet();
  const receipts = new Map<string, number>();
  const webhooksArrive = (repository: string): boolean => (deps.relayRunning ?? isWebhookRelayRunningInLastSample)()
    && Date.now() - (receipts.get(repository.toLowerCase()) ?? 0) < WEBHOOK_RECEIPT_MS;
  const ciBranch = (repository: string): string | null => resolveProjectForRepo(repository)?.branch ?? null;
  const watched = async () => (await listPullRequestWatches().catch(() => [])).filter((watch) => watch.host === 'github.com');

  /** Publish the branch's CI when `write` changed it. */
  const publishingCi = <T>(repository: string, branch: string, write: () => T): T => {
    const before = readBranchRecord(repository, branch)?.version ?? 0;
    const publish = () => {
      if ((readBranchRecord(repository, branch)?.version ?? 0) === before) return;
      const view = ciViewOf(repository, branch, undefined, null);
      if (view) emit('github.ci_state_changed', view);
    };
    const result = write();
    if (result instanceof Promise) return result.finally(publish) as T;
    publish();
    return result;
  };

  const readCi: GitHubStateReaderDeps['readCi'] = (repository, branch, request) => publishingCi(repository, branch, async () => {
    const at = Date.now();
    try {
      await readBranchRuns(repository, branch, async (path) => {
        const answer = await request<unknown>({ repo: repository, path, etagKey: `ci:${path}` });
        if (answer.status === 304) throw new NotModified();
        if (answer.status === 404) throw new Error('HTTP 404');
        return answer.body;
      }, (error) => error instanceof NotModified);
    } catch (error) {
      if (!(error instanceof NotModified)) throw error;
      recordCiCheck(repository, branch, { at });
    }
  });

  const reader = new GitHubStateReader({
    store, saved, readCi, ciBranch, webhooksArrive,
    graphql: deps.graphql ?? ((query, signal) => githubGraphqlPartial(query, {}, { caller: CALLER, ...(signal ? { signal } : {}) })),
    rest: (request) => rest({ ...request, caller: CALLER }) as never,
    ciUnsettled: (repository) => {
      const branch = ciBranch(repository);
      const record = branch === null ? undefined : readBranchRecord(repository, branch);
      const head = ciHeadOf(record);
      return {
        running: Boolean(record && head && ciSuitesOf(record, head).some((suite) => suite.status !== 'completed')),
        unidentified: record !== undefined && hasUnidentifiedSuite(record),
      };
    },
    ciEventsAgree: (repository, sha, rollup) => {
      const branch = ciBranch(repository);
      return branch !== null && eventsAgree(repository, branch, sha, rollup);
    },
    listRepositories: deps.listRepositories ?? trackedRepositories,
    planOf: checkPlanOf,
    noteDeferred: setDeferred,
    interest: async (repository) => {
      const watches = (await watched()).filter((watch) => watch.repository.toLowerCase() === repository).map((watch) => watch.number);
      const pipeline = store.listOpenPrs(repository).filter((record) => !record.fromFork && isPipelineBranch(record.headBranch)).map((record) => record.key.number);
      const followed = followedPullRequests().filter((key) => key.repository.toLowerCase() === repository).map((key) => key.number);
      return new Set([...interest.heldNumbers(repository), ...watches, ...pipeline, ...followed, ...awaitedByBots(repository)]);
    },
    heldPullRequests: (repository) => interest.heldNumbers(repository),
    heldRepositories: async () => [...interest.heldRepositories(), ...(await watched()).map((watch) => watch.repository)],
    workBranches: deps.workBranches ?? workBranches,
    attended: deps.attended ?? defaultAttended,
    poolOf: async (repository) => (await coversRepo(repository) ? 'app' : 'user'),
  });
  interest.onHold = (repository) => void reader.interestChanged(repository);

  const askSoon = (repository: string, why: string): void => {
    pulseWantedByEvent(repository, why);
    reader.askSoon(repository);
  };
  const sink: GitHubStateSink = {
    store,
    ciBranch,
    recordSuite: (repository, branch, sha, suite) => {
      mainRunsMoved(repository, branch, sha, suite);
      publishingCi(repository, branch, () => recordCommitSuite(repository, branch, sha, suite));
      reader.ciChanged(repository);
      // The branch's rolled-up state moved, and no webhook says to what.
      if (suite.status === 'completed') askSoon(repository, 'suite completed');
    },
    recordPush: (repository, branch, sha) => {
      mainRunsMoved(repository, branch, sha);
      publishingCi(repository, branch, () => notePushedCommit(repository, branch, sha));
      askSoon(repository, 'push');
    },
    wantMergeable: (repository, number) => {
      pulseWantedByEvent(repository, `mergeable #${number}`);
      reader.wantMergeable(repository, number);
    },
    wantReviews: (repository, mergeWaits) => {
      pulseWantedByEvent(repository, 'review');
      reader.askSoon(repository, mergeWaits);
      // A person who waits, such as `pan pr wait`, has it at once.
      if (mergeWaits && reader.isAskedFor(repository)) void asAsked(() => reader.refresh(repository)).catch(() => undefined);
    },
    isOwnBot: (login) => login === getBotIdentity().name,
    issuesChanged: (repository, updatedAt) => reader.issuesChanged(repository, updatedAt),
  };

  // A restart must not continue a version the deacon already holds.
  const boot = Date.now().toString(36);
  let revision = 0;
  const remoteHolds = new Map<string, { release: () => void; timer: NodeJS.Timeout }>();
  const holdForRemote = (repository: string) => {
    const held = remoteHolds.get(repository);
    if (held) clearTimeout(held.timer);
    const release = held?.release ?? reader.hold(repository);
    const timer = setTimeout(() => {
      remoteHolds.delete(repository);
      release();
    }, REMOTE_HOLD_MS);
    timer.unref();
    remoteHolds.set(repository, { release, timer });
  };

  const saver = new StateSaver(() => reader.toSave(), deps.writeSaved);
  const stops = [
    reader.onChange((repositories) => {
      revision += 1;
      saver.schedule();
      onChange(repositories);
    }),
    setActiveGitHubState({
      onWebhook: (event, payload) => {
        const repository = payload.repository?.full_name;
        if (repository) receipts.set(repository.toLowerCase(), Date.now());
        reduceGitHubWebhook(event, payload, sink);
        if (repository) reader.webhookApplied(repository);
        const discussed = DISCUSSION_EVENTS.has(event) ? payload.pull_request?.number ?? payload.issue?.number : undefined;
        const record = repository && discussed !== undefined ? store.getPrByNumber(repository, discussed) : null;
        // The same version, newly observed: an open page then reads the discussion again.
        if (record) emit('github.pr_state_changed', { ...prViewOf(store, record), observedAt: new Date().toISOString() });
      },
      headBranchOf: (repository, number) => {
        const record = store.getPrByNumber(repository, number);
        return record?.headBranch ? { branch: record.headBranch, fromFork: record.fromFork } : null;
      },
    }),
    store.onChange('*', (record) => emit('github.pr_state_changed', prViewOf(store, record))),
    onPageOpened(() => reader.pageOpened()),
    // One pulse takes them all.
    onWoken(({ repositories }) => { for (const repository of repositories) askSoon(repository, 'woke up'); }),
    serveGitHubStateFrom(storeSource(store, interest, reader, existingDataSource({
      ci: { keptCurrent: (repository, branch) => reader.tracks(repository) && ciBranch(repository) === branch },
    }))),
  ];
  let wasOffline = false;
  stops.push(onHostReachabilityChange((host, reachability) => {
    if (host !== 'api.github.com') return;
    // Events that came meanwhile are lost (PAN-7574).
    if (wasOffline && reachability === 'online') {
      doubtIssueEvents();
      doubtPrEvents();
      doubtMainRuns();
      doubtPushedCommits();
    }
    wasOffline = reachability === 'offline' || (wasOffline && reachability !== 'online');
  }));
  reader.start();
  // Also while the reader waits, or the list would count for nothing.
  const renewal = setInterval(() => reader.noteDeferred(), 60_000);
  renewal.unref();
  stops.push(() => { clearInterval(renewal); setDeferred([], 0); });

  /** Whether GitHub confirmed the open pull requests of all of these, or the own ones where only those are tracked, within the last minute, and the finished ones since the start. Never before the reader knows its repositories. */
  const isFresh = (repositories: readonly string[]): boolean => reader.repositories().length > 0 && repositories.every((repository) => {
    const { open, own, finished } = reader.view(repository) ?? {};
    const known = open ?? own;
    return known != null && !known.restored && Date.now() - known.confirmedAt < HELD_PULSE_MS && finished != null && !finished.restored;
  });

  return {
    reader,
    stop: () => {
      for (const { timer } of remoteHolds.values()) clearTimeout(timer);
      void saver.flush();
      reader.stop();
      for (const stop of stops) stop();
    },
    status: () => reader.status(),
    waitedOn: () => [...new Set([
      ...reader.holds.keys(), ...interest.heldRepositories(), ...reader.repositories().filter((repository) => reader.isAskedFor(repository)),
    ])],
    snapshot: async ({ refresh, changed, hold = [] }) => {
      for (const repository of hold) if (reader.tracks(repository)) holdForRemote(repository.toLowerCase());
      const about = refresh === true ? undefined : refresh;
      // Of all only those that such a refresh asks about: the others are never this fresh together (PAN-7683).
      if (refresh !== undefined && !isLeftAlone(reader, about, changed) && (changed || !isFresh(about === undefined ? reader.requiredRepositories() : [about]))) {
        await reader.refresh(about, changed).finally(pulseWanted(about, 'the Deacon'));
      }
      const status = reader.status();
      return {
        // The ages move with every pulse, whether or not an answer changed.
        version: `${boot}.${revision}.${Math.max(0, ...Object.values(status.repositories).map((state) => state.confirmedAt ?? 0))}`,
        status,
        repositories: Object.fromEntries(reader.repositories().flatMap((repository) => {
          const view = reader.view(repository);
          return view ? [[repository, view]] : [];
        })),
        ...(firstAnswer('api.github.com') ? { waiting: true as const } : {}),
      };
    },
  };
}

/**
 * Nobody asked and nothing changed, so that an answer lacks is no reason to ask: the repository rests (PAN-7684), only
 * its own part is tracked and asking cannot bring the whole list (PAN-7902), or its last check failed for a reason that
 * asking again cannot change (PAN-7746). The full pulse still reads it.
 */
function isLeftAlone(reader: GitHubStateReader | undefined, repository: string | undefined, changed = false): boolean {
  if (repository === undefined || changed || isDeliberate()) return false;
  if (isRepositoryResting(repository) || reader?.view(repository)?.own?.restored === false) return true;
  const failure = reader?.status().repositories[repository.toLowerCase()]?.failure;
  return failure != null && isLastingFailure(failure.reason);
}

/** Starts the store unless `github_reader.mode` is `off`. A peer dashboard never runs one (D-1). Returns the stop function. */
export function startGitHubStateService(options: { readonly isPeerDashboard: boolean }, deps: GitHubStateServiceDeps = {}): () => void {
  if (options.isPeerDashboard) return () => undefined;
  let stopped = false;
  let service: RunningService | null = null;
  let markReady = (): void => undefined;
  /** The reader runs, or never will. */
  const ready = new Promise<void>((resolve) => { markReady = resolve; });
  const listeners = new Set<(repositories: readonly string[]) => void>();
  // One provider from the first moment, before the reader runs: a consumer that finds none would ask GitHub itself.
  const withdraw = setGitHubLocalState(localStateFrom((repository) => service?.reader.view(repository) ?? null, {
    refresh: async (about) => {
      if (isLeftAlone(service?.reader, about?.repository, about?.changed || about?.soon)) return;
      const answered = pulseWanted(about?.repository);
      try {
        await ready;
        if (about?.soon && about.repository) {
          // Only an approval by Overdeck asks so. Its own name, because the one who asks is gone when the pulse leaves.
          pulseWantedByEvent(about.repository, 'approval');
          service?.reader.askSoon(about.repository, true);
        } else await service?.reader.refresh(about?.repository, about?.changed);
      } finally {
        answered();
      }
    },
    readChecks: async (repository, number) => {
      await ready;
      await service?.reader.wantChecks(repository, number);
    },
    hold: (repository) => {
      let release: (() => void) | undefined;
      let released = false;
      void ready.then(() => { if (!released) release = service?.reader.hold(repository); });
      return () => {
        released = true;
        release?.();
      };
    },
    onChange: (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  }));
  const notify = (repositories: readonly string[]): void => {
    for (const listener of listeners) {
      try {
        listener(repositories);
      } catch (error) {
        console.warn(`[github-state] a change listener failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  };
  const readMode = deps.readMode ?? (async () => (await loadConfigNoMigration()).config.githubReader.mode);
  void (async () => {
    const mode = await readMode().catch((error: unknown): GitHubReaderMode => {
      console.warn(`[github-state] the reader mode could not be read, so it serves: ${error instanceof Error ? error.message : String(error)}`);
      return 'serve';
    });
    const saved = mode === 'off' ? {} : await (deps.readSaved ?? readSavedState)();
    if (stopped) return;
    switchedOff = mode === 'off';
    if (switchedOff) {
      withdraw();
      firstAnswerCame('api.github.com'); // PAN-7441: no pulse will come, so nobody waits for one.
      return;
    }
    if (deps.beforeStart) await settleWithin(deps.beforeStart(), BEFORE_START_LIMIT_MS, () => new Error('no answer in time')).catch(() => undefined);
    if (stopped) return;
    service = run(saved, deps, notify);
    running = service;
    console.log('[github-state] the store serves GitHub state');
  })().catch((error: unknown) => {
    console.warn(`[github-state] not started: ${error instanceof Error ? error.message : String(error)}`);
    firstAnswerCame('api.github.com');
  }).finally(markReady);
  return () => {
    stopped = true;
    withdraw();
    service?.stop();
    if (running === service) running = null;
    markReady();
  };
}
