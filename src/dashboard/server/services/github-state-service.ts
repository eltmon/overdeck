/**
 * PAN-6698 phase 4: runs the GitHub state store in the primary dashboard.
 *
 * `github_reader.mode`, read once at start:
 * - `off`: nothing runs.
 * - `shadow` (default): webhooks and the reader fill the store, and it is
 *   compared with the PR listing and the CI head. Nothing is served from it:
 *   CI goes to a ring of its own, and waits keep their existing source.
 * - `serve`: PR waits read the store, and CI goes to the ring waits read.
 *
 * The comparison's record is `lib/github-state/soak-log.ts`, printed by
 * `pan doctor github-quota`.
 */
import { loadConfigNoMigration } from '../../../lib/config-yaml.js';
import { appCoversRepo } from '../../../lib/github-app-installations.js';
import { eventsFor } from '../../../lib/github-app-requirements.js';
import { repoInstallationAccess } from '../../../lib/github-issue-comments.js';
import { resolveProjectForRepo } from '../../../lib/ci/project-ci-observation.js';
import { withGitHubCaller } from '../../../lib/github-quota/caller-context.js';
import { githubRest, type GitHubRestRequest } from '../../../lib/github-quota/github-rest.js';
import { setActiveGitHubState } from '../../../lib/github-state/active.js';
import type { GitHubReaderMode } from '../../../lib/github-state/config.js';
import { InterestSet, isPipelineBranch } from '../../../lib/github-state/interest.js';
import { GitHubStateReader, type ReaderRequest, type ReaderUsage } from '../../../lib/github-state/reader.js';
import { reduceGitHubWebhook, type GitHubStateSink } from '../../../lib/github-state/reducers.js';
import { readReviewDecisions } from '../../../lib/github-state/review-batch.js';
import { ShadowComparison } from '../../../lib/github-state/shadow-compare.js';
import { appendSoakEntry, pruneSoakLog, SOAK_HEARTBEAT_MS } from '../../../lib/github-state/soak-log.js';
import { GitHubStateStore } from '../../../lib/github-state/store.js';
import { gitHubListingPaths, gitHubRepoForListing } from '../../../lib/overdeck/github-listing-repos.js';
import { shouldListPullRequests } from '../../../lib/overdeck/pr-cache-policy.js';
import { setOpenListingObserver } from '../../../lib/overdeck/pr-listing.js';
import { listPullRequestWatches } from '../../../lib/overdeck/pull-request-watches.js';
import { listProjectsAsync } from '../../../lib/projects.js';
import { getEventStore } from '../event-store.js';
import { hasUnidentifiedSuite, readBranchRuns } from './github-wait/ci-reader.js';
import { ciHeadOf, ciSuitesOf, commitRecord, liveRing, readBranchRecord, recordCiCheck, recordCommitSuite, shadowRing } from './github-wait/commit-ring.js';
import { readProjectCi } from './github-wait/project-ci-view.js';
import { ciViewOf, existingDataSource, serveGitHubStateFrom } from './github-wait/sources.js';
import { prViewOf, storeSource } from './github-wait/store-source.js';
import { isWebhookRelayRunningInLastSample } from './system-health-service.js';

/** Boot traffic settles first. Webhooks are taken from the start. */
export const READER_START_DELAY_MS = 60_000;
/** A repository counts as sending webhooks while one arrived this recently. */
const WEBHOOK_RECEIPT_MS = 24 * 60 * 60_000;
const CI_COMPARE_MS = 60_000;
/** With the heartbeat that records it, a change of the App's events shows within an hour. */
const EVENTS_CHECK_MS = 30 * 60_000;

/** The webhook events the store can use. Without one, the reader's REST reads stand in for it. */
export const STORE_WEBHOOK_EVENTS: readonly string[] = eventsFor('state-store').map((event) => event.name);

/** The repositories whose PRs today's listings read. */
async function trackedRepositories(): Promise<string[]> {
  const paths = (await listProjectsAsync()).flatMap(({ config }) => gitHubListingPaths(config.path, config));
  const repositories = await Promise.all(paths.map(async (path) => {
    try {
      return await shouldListPullRequests(path) ? await gitHubRepoForListing(path) : null;
    } catch {
      return null; // Git failed here; the next refresh asks again.
    }
  }));
  return [...new Set(repositories.filter((repository): repository is string => repository !== null))];
}

export interface GitHubStateServiceDeps {
  readMode?: () => Promise<GitHubReaderMode>;
  rest?: (request: GitHubRestRequest) => ReturnType<typeof githubRest>;
  readReviews?: (repository: string, page: () => void) => Promise<ReadonlyMap<number, string | null>>;
  listRepositories?: () => Promise<readonly string[]>;
  relayRunning?: () => boolean;
  coversRepo?: (repository: string) => Promise<boolean>;
  installationEvents?: (repository: string) => Promise<readonly string[] | null>;
}

class NotModified extends Error {}

function emit(type: 'github.pr_state_changed' | 'github.ci_state_changed', payload: unknown): void {
  try {
    getEventStore().emitOnly({ type, timestamp: new Date().toISOString(), payload } as never);
  } catch {
    // The event store is not ready yet; the next change is published.
  }
}

function run(mode: Exclude<GitHubReaderMode, 'off'>, deps: GitHubStateServiceDeps): () => void {
  const rest = deps.rest ?? githubRest;
  const coversRepo = deps.coversRepo ?? ((repository: string) => {
    const [owner = '', name = ''] = repository.split('/');
    return appCoversRepo(owner, name);
  });
  const installationEvents = deps.installationEvents ?? (async (repository: string) => {
    const [owner = '', name = ''] = repository.split('/');
    return (await withGitHubCaller('github-state', () => repoInstallationAccess(owner, name)))?.events ?? null;
  });
  const ring = mode === 'serve' ? liveRing : shadowRing;
  const store = new GitHubStateStore();
  const interest = new InterestSet();
  const receipts = new Map<string, number>();
  const webhooksArrive = (repository: string): boolean => (deps.relayRunning ?? isWebhookRelayRunningInLastSample)()
    && Date.now() - (receipts.get(repository.toLowerCase()) ?? 0) < WEBHOOK_RECEIPT_MS;
  const ciBranch = (repository: string): string | null => resolveProjectForRepo(repository)?.branch ?? null;

  /** Publish the branch's CI when `write` changed it. */
  const publishingCi = <T>(repository: string, branch: string, write: () => T): T => {
    const before = readBranchRecord(repository, branch, ring)?.version ?? 0;
    const publish = () => {
      if ((readBranchRecord(repository, branch, ring)?.version ?? 0) === before) return;
      const view = ciViewOf(repository, branch, undefined, null, ring);
      if (view) emit('github.ci_state_changed', view);
    };
    const result = write();
    if (result instanceof Promise) return result.finally(publish) as T;
    publish();
    return result;
  };

  const readCi = (repository: string, branch: string, request: ReaderRequest): Promise<void> => publishingCi(repository, branch, async () => {
    const at = Date.now();
    try {
      await readBranchRuns(repository, branch, async (path) => {
        const answer = await request<unknown>({ repo: repository, path, etagKey: `ci:${path}` });
        if (answer.status === 304) throw new NotModified();
        if (answer.status === 404) throw new Error('HTTP 404');
        return answer.body;
      }, ring);
    } catch (error) {
      if (!(error instanceof NotModified)) throw error;
      recordCiCheck(repository, branch, { at }, ring);
    }
  });

  const reader = new GitHubStateReader({
    store,
    rest: (request) => rest({ ...request, caller: 'github-state' }) as never,
    readReviews: deps.readReviews ?? readReviewDecisions,
    readCi,
    ci: (repository) => {
      const branch = ciBranch(repository);
      if (branch === null) return null;
      const record = readBranchRecord(repository, branch, ring);
      const head = ciHeadOf(record);
      const running = Boolean(record && head && ciSuitesOf(record, head).some((suite) => suite.status !== 'completed'));
      return { branch, urgent: record !== undefined && (hasUnidentifiedSuite(record) || (running && !webhooksArrive(repository))) };
    },
    listRepositories: deps.listRepositories ?? trackedRepositories,
    interest: async (repository) => {
      const watched = (await listPullRequestWatches().catch(() => []))
        .filter((watch) => watch.host === 'github.com' && watch.repository.toLowerCase() === repository).map((watch) => watch.number);
      const pipeline = store.listOpenPrs(repository).filter((record) => !record.fromFork && isPipelineBranch(record.headBranch)).map((record) => record.key.number);
      return new Set([...interest.heldNumbers(repository), ...watched, ...pipeline]);
    },
    webhooksArrive,
    poolOf: async (repository) => (await coversRepo(repository) ? 'app' : 'user'),
  });
  interest.onHold = (repository) => reader.wake(repository);

  const sink: GitHubStateSink = {
    store,
    ciBranch,
    recordSuite: (repository, branch, sha, suite) => publishingCi(repository, branch, () => recordCommitSuite(repository, branch, sha, suite, Date.now(), ring)),
    recordPush: (repository, branch, sha) => publishingCi(repository, branch, () => void commitRecord(repository, branch, sha, Date.now(), ring)),
    wantMergeable: (repository, number) => reader.wantMergeable(repository, number),
    wantReviews: (repository) => reader.wantReviews(repository),
  };

  const comparison = new ShadowComparison(store, (divergence) => void appendSoakEntry(divergence));
  const compareCi = () => {
    for (const repository of reader.repositories()) {
      const project = resolveProjectForRepo(repository);
      const live = project ? readProjectCi(project.projectKey) : null;
      if (!project || !live) continue;
      const record = readBranchRecord(repository, project.branch, shadowRing);
      // With no CI workflow the two sides mean different heads: the branch's, and the newest commit with a run.
      if (record?.hasCiWorkflow === false) continue;
      const head = ciHeadOf(record);
      const held = head ? {
        headSha: head.sha, at: head.firstSeenAt,
        suites: Object.fromEntries([...head.suites.values()].map(({ id, status, conclusion, updatedAt }) => [id, { status, conclusion, at: Date.parse(updatedAt) }])),
      } : null;
      const updatedAt = Date.parse(live.updatedAt);
      comparison.compareCi(`${repository}@${project.branch}`, {
        headSha: live.headSha, at: updatedAt,
        suites: Object.fromEntries(Object.entries(live.suites).map(([id, { status, conclusion, observedAt }]) => (
          [id, { status, conclusion, at: observedAt ? Date.parse(observedAt) : updatedAt }]
        ))),
      }, held, webhooksArrive(repository));
    }
  };

  const missingEvents: Record<string, string[]> = {};
  const checkEvents = async (): Promise<void> => {
    for (const repository of reader.repositories()) {
      try {
        if (!await coversRepo(repository)) continue;
        const events = await installationEvents(repository);
        const missing = events === null ? [] : STORE_WEBHOOK_EVENTS.filter((event) => !events.includes(event));
        if (missing.length > 0) missingEvents[repository] = missing;
        else delete missingEvents[repository];
      } catch (error) {
        console.warn(`[github-state] could not read the GitHub App's events on ${repository}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  };

  let beatAt = Date.now();
  let usage: ReaderUsage = reader.usage();
  const heartbeat = () => {
    const now = Date.now();
    const current = reader.usage();
    const repositories = reader.repositories();
    void appendSoakEntry({
      ts: new Date(now).toISOString(), kind: 'heartbeat', mode, coversMs: now - beatAt, ...comparison.takeCounts(),
      requests: {
        app: current.app - usage.app, user: current.user - usage.user,
        graphql: current.graphql - usage.graphql, notModified: current.notModified - usage.notModified,
      },
      repositories: { tracked: repositories.length, seeded: repositories.filter((repository) => store.isSeeded(repository)).length },
      missingEvents: { ...missingEvents },
    });
    beatAt = now;
    usage = current;
  };

  const timers: NodeJS.Timeout[] = [];
  const every = (ms: number, work: () => void) => { timers.push(setInterval(work, ms)); };
  timers.push(setTimeout(() => {
    beatAt = Date.now();
    reader.start();
    every(SOAK_HEARTBEAT_MS, heartbeat);
    // In `serve` mode both sides read the live ring.
    if (mode === 'shadow') every(CI_COMPARE_MS, compareCi);
    timers.push(setTimeout(() => void checkEvents(), CI_COMPARE_MS));
    every(EVENTS_CHECK_MS, () => void checkEvents());
    for (const timer of timers) timer.unref();
  }, READER_START_DELAY_MS));
  timers[0]!.unref();

  void pruneSoakLog();
  setOpenListingObserver(({ projectPath, rows, startedAt }) => {
    const settledAt = Date.now();
    void gitHubRepoForListing(projectPath).then((repository) => {
      if (repository) comparison.comparePullRequests({ repository: repository.toLowerCase(), rows, startedAt }, webhooksArrive(repository), settledAt);
    }).catch(() => undefined);
  });
  const stops = [
    setActiveGitHubState({
      onWebhook: (event, payload) => {
        const repository = payload.repository?.full_name;
        if (repository) receipts.set(repository.toLowerCase(), Date.now());
        reduceGitHubWebhook(event, payload, sink);
      },
      headBranchOf: (repository, number) => {
        const record = store.getPrByNumber(repository, number);
        return record?.headBranch ? { branch: record.headBranch, fromFork: record.fromFork } : null;
      },
    }),
    store.onChange('*', (record) => emit('github.pr_state_changed', prViewOf(store, record))),
    ...(mode === 'serve' ? [serveGitHubStateFrom(storeSource(store, interest, existingDataSource()))] : []),
  ];
  console.log(`[github-state] store started in ${mode} mode`);

  return () => {
    setOpenListingObserver(null);
    for (const timer of timers) clearTimeout(timer);
    reader.stop();
    for (const stop of stops) stop();
  };
}

/** Starts the store unless `github_reader.mode` is `off`. A peer dashboard never runs one (D-1). Returns the stop function. */
export function startGitHubStateService(options: { readonly isPeerDashboard: boolean }, deps: GitHubStateServiceDeps = {}): () => void {
  if (options.isPeerDashboard) return () => undefined;
  let stop: (() => void) | null = null;
  let stopped = false;
  const readMode = deps.readMode ?? (async () => (await loadConfigNoMigration()).config.githubReader.mode);
  void readMode().then((mode) => {
    if (!stopped && mode !== 'off') stop = run(mode, deps);
  }).catch((error: unknown) => {
    console.warn(`[github-state] not started: ${error instanceof Error ? error.message : String(error)}`);
  });
  return () => {
    stopped = true;
    stop?.();
  };
}
