/**
 * What is in an epic, and where each ticket stands (PAN-7137). The reader
 * behind `GET /api/epics/:key`, and behind `GET /api/epics`, the kept epics.
 *
 * It joins the tracker's children, Overdeck's derived state and the pull
 * requests that count for each ticket; `epicTicketState` decides from those.
 * Nothing is written: every result is held in memory and a restart drops it.
 * The operator's answers about found pull requests (PAN-7138) are read from
 * `epic_items` for each answer: a confirmed one counts, a refused one is in
 * `leftOut`, both also when no search has found them. So are its attached pull
 * requests, waits and marks (`epic-overlay.ts`).
 *
 * The search for other pull requests that name a ticket runs in the background,
 * in rounds of 24 keys, two repositories at a time and those of the tickets' own
 * projects first, and a read never waits for it. What it finds decides
 * nothing: it is shown as `found` or `mentions`, unless it is on the ticket's
 * own repository and branch.
 *
 * A page that opens reads the tracker. While it stays open, the epic and its
 * tickets follow the issue poller (PAN-7396), and the tracker is read again only
 * when the poller shows a change of the epic itself, which can change its list of
 * tickets, or after 15 minutes, because not every tracker marks the epic then.
 *
 * Holds, per epic: a failed tracker read 15 s; the derived states and counting
 * pull requests 15 s; the key search 10 minutes. The search reads the branches of
 * a repository once in 5 minutes for all epics, and `?refresh=1` does not skip
 * that hold. All reads of one epic share one flight. A tracker failure answers 502
 * with the last good answer, when there is one, marked stale.
 *
 * The list waits for nothing: it answers each kept epic's last summary, and
 * reads in the background those older than 15 minutes, or 60 s after a failure,
 * two at a time and without the key search. A page read follows such a flight.
 */
import { Effect } from 'effect';
import type {
  DerivedIssueState, EpicListedPullRequest, EpicListResponse, EpicMention, EpicPrSearch, EpicReadError, EpicReadResponse, EpicSummary, EpicTicket, EpicTracker,
} from '@overdeck/contracts';

import { createPromiseConcurrencyLimiter, withConcurrencyLimit } from '../../../lib/concurrency.js';
import { epicTicketSubject, parseEpicKey, type EpicKey } from '../../../lib/epics/epic-key.js';
import { epicCounts, epicSignal, epicTicketState, isReadyToMerge } from '../../../lib/epics/epic-state.js';
import { parsePullRequestRefText, pullRequestRefOf } from '../../../lib/epics/pull-request-ref.js';
import { withGitHubCaller } from '../../../lib/github-quota/caller-context.js';
import { isLowData } from '../../../lib/network/data-mode.js';
import { withNetworkLane } from '../../../lib/network/network-call.js';
import { parseIssueId } from '../../../lib/issue-id.js';
import type { TrackerIssueFacts } from '../../../lib/overdeck/derived-issue-state.js';
import { listAnswers, listEpicItems, listKeptEpics, type StoredEpicItem } from '../../../lib/overdeck/epic-items.js';
import { readStoredMergedPrs } from '../../../lib/overdeck/stored-merged-prs.js';
import { listProjectsAsync, type ProjectConfig } from '../../../lib/projects.js';
import { buildTicketWorkSources } from '../../../lib/tickets/ticket-forge-sources.js';
import { searchGitHubRepositories } from '../../../lib/tickets/ticket-github-source.js';
import { readHeldRemoteBranches } from '../../../lib/tickets/ticket-remote-branches.js';
import { parseTicketKey } from '../../../lib/tickets/ticket-key.js';
import {
  epicProjectFor, findTicketWorkForKeys, ticketHomeFor,
  type TicketKeysSourceWork, type TicketKeysWorkDeps, type TicketPrMatch, type TicketWorkSource,
} from '../../../lib/tickets/ticket-work-search.js';
import { parseGitHubRepos } from '../../../lib/tracker-utils.js';
import { createJiraTrackerForProject, createTracker } from '../../../lib/tracker/factory.js';
import type { AnyTrackerError, Issue, IssueTracker } from '../../../lib/tracker/interface.js';
import { loadIssueStatesForIssues } from './derived-issue-state.js';
import { noteEpicFinished } from './epic-finished.js';
import { loadEpicOverlay, looseAttachments, pullRequestId, waitsBySubject, type EpicAttachment, type EpicOverlay } from './epic-overlay.js';
import { countingFromSearch, isOwnSearchResult, newestFirst, readConfirmedPullRequest, readCountingPullRequests } from './epic-pull-requests.js';
import { createDeployProofs, pullRequestPreview, ticketNamedBy, type DeployProofs } from './epic-waits.js';
import { polledIssues, type PolledIssue } from './polled-issues.js';
import { classifyTrackerError, resolveProjectTracker, TRACKER_TIMEOUT, type ProjectTrackerDeps } from './project-tracker.js';

/** A page asks every 30 s, so a read after a longer pause is a page that opens. It takes a tracker read this young. */
const OPENED_AFTER_MS = 60_000;
/** An open page reads the tracker at least this often. */
const TRACKER_HOLD_MS = 15 * 60_000;
const TRACKER_FAILURE_HOLD_MS = 15_000;
const STATES_HOLD_MS = 15_000;
const SEARCH_HOLD_MS = 10 * 60_000;
/** Four GitHub searches; more would not fit in one source's 20 s budget (D-13). */
const EPIC_KEYS_PER_ROUND = 24;
/** PAN-7388: nobody waits for this search, so it reads fewer repositories at once than a ticket's. */
const SEARCH_CONCURRENCY = 2;
const MAX_EPICS = 50;
const MAX_CHILDREN = 100;
const COUNTING_CONCURRENCY = 8;
const LIST_READ_EVERY_MS = 15 * 60_000;
const LIST_RETRY_MS = 60_000;
const LIST_CONCURRENCY = 2;

const TRACKER_NAMES: Record<EpicTracker, string> = { jira: 'Jira', linear: 'Linear', github: 'GitHub', rally: 'Rally', gitlab: 'GitLab' };

export type EpicReadResult =
  | { ok: true; epic: EpicReadResponse }
  | { ok: false; status: 400 | 404 | 502; body: EpicReadError };

type Projects = Array<{ key: string; config: ProjectConfig }>;

export interface EpicReadDeps {
  now: () => number;
  listProjects: () => Promise<Projects>;
  /** Overrides of how `resolveProjectTracker` builds the client. */
  projectTracker: Partial<ProjectTrackerDeps>;
  gitHubRepos: typeof parseGitHubRepos;
  polledIssues: typeof polledIssues;
  loadStates: (keys: readonly string[], issues: Record<string, TrackerIssueFacts>) => Promise<Map<string, DerivedIssueState>>;
  readCounting: (key: string, derived: DerivedIssueState | undefined) => ReturnType<typeof readCountingPullRequests>;
  buildSources: () => Promise<TicketWorkSource[]>;
  findWork: (keys: readonly string[], deps: TicketKeysWorkDeps) => Promise<TicketKeysSourceWork[]>;
  isOwnSearchResult: typeof isOwnSearchResult;
  /** The operator's answers for these tickets, whichever epic they were given in. */
  listAnswers: (ticketKeys: readonly string[]) => StoredEpicItem[];
  /** Every other row of an epic. */
  listEpicItems: (epicKey: string) => StoredEpicItem[];
  listKept: () => StoredEpicItem[];
  readConfirmed: (...args: Parameters<typeof readConfirmedPullRequest>) => ReturnType<typeof readConfirmedPullRequest>;
  deployProofs: DeployProofs;
  ticketNamedBy: (snapshot: StoredEpicItem['snapshot']) => string | null;
}

const liveDeps: EpicReadDeps = {
  now: () => Date.now(),
  listProjects: listProjectsAsync,
  projectTracker: {},
  gitHubRepos: parseGitHubRepos,
  polledIssues,
  loadStates: (keys, issues) => loadIssueStatesForIssues(keys, { issues, readStoredMergedPrs }),
  readCounting: (key, derived) => readCountingPullRequests(key, derived),
  buildSources: () => buildTicketWorkSources({ remoteBranches: readHeldRemoteBranches }),
  findWork: (keys, searchDeps) => withGitHubCaller('ui', () => findTicketWorkForKeys(keys, { ...searchDeps, searchTogether: searchGitHubRepositories })),
  isOwnSearchResult,
  listAnswers,
  listEpicItems,
  listKept: listKeptEpics,
  readConfirmed: (ref, stored) => readConfirmedPullRequest(ref, stored),
  deployProofs: createDeployProofs(),
  ticketNamedBy: (snapshot) => ticketNamedBy(snapshot),
};

interface EpicChild {
  key: string;
  issue: Issue;
  projectKey: string | null;
}

/** One successful tracker read. */
interface TrackerRead {
  tracker: EpicTracker;
  epic: Issue;
  children: EpicChild[];
  truncated: boolean;
  at: number;
}

interface TrackerFailure {
  status: 404 | 502;
  message: string;
  at: number;
}

type Counting = Awaited<ReturnType<typeof readCountingPullRequests>>;

interface StatesRead {
  /** The children these states were read for. */
  children: EpicChild[];
  derived: Map<string, DerivedIssueState>;
  counting: Map<string, Counting>;
  at: number;
}

/** One key search over all registered repositories. */
interface KeySearch {
  /** The keys it was asked for, whether or not every source reached them. */
  asked: ReadonlySet<string>;
  /** Null while it runs. */
  finishedAt: number | null;
  sources: number;
  rounds: number;
  /** Sources finished, summed over the rounds. */
  finished: number;
  /** Repository to its last error. */
  errors: Map<string, string>;
  /** Keys that a source did not reach; the next search starts with them. */
  unsearched: Set<string>;
}

/** What one repository's searches found, by key. It outlives the search that found it. */
interface RepositoryFinds {
  source: Pick<TicketKeysSourceWork, 'forge' | 'repository' | 'repoPath'>;
  prsByKey: Map<string, TicketPrMatch[]>;
}

interface ReadOptions {
  refresh: boolean;
  /** Start the key search when it is due. */
  search: boolean;
}

/** What the list knows of one epic. Not limited to `MAX_EPICS`. */
interface ListedEpic {
  facts?: Omit<EpicSummary, 'key' | 'id' | 'waits'>;
  readAt?: number;
  /** The last read failed at this time. */
  failedAt?: number;
  /** Pull request ref to the ticket it counts for. */
  countedBy?: ReadonlyMap<string, string>;
  reading?: boolean;
}

/** Everything held for one epic. */
interface HeldEpic {
  search?: KeySearch;
  finds?: Map<string, RepositoryFinds>;
  good?: TrackerRead;
  /** The poller's row of the epic (`rowMark`) when the tracker was last asked. */
  askedAtRow?: string;
  /** The tracker is asked for a change once low-data mode is off. */
  owed?: boolean;
  /** When a page last asked for the epic. */
  pageAt?: number;
  failure?: TrackerFailure;
  states?: StatesRead;
  /** What the operator can answer about, as the last answer showed it. By `epicPairKey`. */
  pairs?: Map<string, EpicMention>;
  flight?: ReadOptions & { result: Promise<EpicReadResult> };
}

/** What an epic's last answer found, for the check of an answer to it. */
export interface EpicCandidates {
  /** The key search has not ended. */
  searching: boolean;
  /** By `epicPairKey`. */
  pairs: ReadonlyMap<string, EpicMention>;
}

/** A ticket and a pull request, both in their stored forms. */
export const epicPairKey = (ticket: string, ref: string) => `${ticket} ${ref}`;

/**
 * What the operator can answer about: the finds and mentions of each ticket,
 * and an attached pull request that counts for it only because it names it.
 */
function pairsOf(tickets: readonly EpicTicket[], attachmentIds: ReadonlySet<number>): Map<string, EpicMention> {
  const pairs = new Map<string, EpicMention>();
  for (const { key, pullRequests, found, mentions } of tickets) {
    const attached = pullRequests.flatMap(({ itemId, url, repository, number, title, state, headRef }): EpicMention[] =>
      (itemId !== undefined && attachmentIds.has(itemId) && state !== 'unknown'
        ? [{ url, repository, number, title: title ?? '', state, headRef: headRef ?? '', author: null, matchedBy: [] }] : []));
    for (const pr of [...found, ...mentions, ...attached]) {
      const ref = pullRequestRefOf(pr.url);
      if (ref) pairs.set(epicPairKey(subjectOf(key), ref), pr);
    }
  }
  return pairs;
}

/** The stored form of a child's key. */
const subjectOf = (key: string) => epicTicketSubject(key) ?? key;

type PullRequestLists = Pick<EpicTicket, 'pullRequests' | 'found' | 'mentions' | 'leftOut'>;

type Settled<A> = { ok: true; value: A } | { ok: false; notFound: boolean; message: string };

/** One tracker call under its deadline. Errors are classified inside the Effect, where their tags are reliable. */
function settle<A>(trackerName: string, call: () => Effect.Effect<A, AnyTrackerError>): Promise<Settled<A>> {
  return Effect.runPromise(
    Effect.suspend(call).pipe(
      Effect.timeout(TRACKER_TIMEOUT),
      Effect.map((value): Settled<A> => ({ ok: true, value })),
      Effect.catch((error) => Effect.succeed<Settled<A>>({
        ok: false,
        notFound: error._tag === 'IssueNotFoundError',
        message: error._tag === 'TimeoutError'
          ? `${trackerName} did not answer within ${TRACKER_TIMEOUT}`
          : classifyTrackerError(error).message,
      })),
    ),
  ).catch((): Settled<A> => ({ ok: false, notFound: false, message: `${trackerName} could not be read` }));
}

/** The tracker's own status name. GitHub has none (D-8). */
function trackerStatusOf(tracker: EpicTracker, issue: Issue): string | null {
  if (tracker !== 'github') return issue.rawState || null;
  if (issue.state === 'closed') return 'Closed';
  return issue.state === 'in_progress' ? 'In progress' : 'Open';
}

/** Changes when the poller sees a change of the epic itself. */
const rowMark = (row: PolledIssue | undefined) => (row ? `${row.updatedAt} ${row.subIssues ?? 0}` : undefined);

/** A tracker's answer with what the poller has seen since. The poller's own list can be older than the answer. */
function followed(issue: Issue, row: PolledIssue | undefined): Issue {
  if (!row || !(Date.parse(row.updatedAt) > Date.parse(issue.updatedAt))) return issue;
  const { subIssues: _total, canonicalState, ...fields } = row;
  // Only some clients fill it: a followed ticket must not read differently from a freshly read one.
  return { ...issue, ...fields, ...(issue.canonicalState === undefined ? {} : { canonicalState }) };
}

const sourceId = (source: Pick<TicketWorkSource, 'projectKey' | 'repoKey' | 'forge'>) => `${source.forge}:${source.projectKey}/${source.repoKey}`;

const searchableKeys = (children: readonly EpicChild[]) => children.map((child) => child.key).filter((key) => parseTicketKey(key));

export function createEpicReader(overrides: Partial<EpicReadDeps> = {}) {
  const deps: EpicReadDeps = { ...liveDeps, ...overrides };
  /** Least recently used first. */
  const epics = new Map<string, HeldEpic>();
  const listed = new Map<string, ListedEpic>();
  const listLimiter = createPromiseConcurrencyLimiter(LIST_CONCURRENCY);

  function heldEpic(key: string): HeldEpic {
    const held = epics.get(key) ?? {};
    epics.delete(key);
    epics.set(key, held);
    if (epics.size > MAX_EPICS) epics.delete(epics.keys().next().value!);
    return held;
  }

  function listedEpic(key: string): ListedEpic {
    const entry = listed.get(key) ?? {};
    listed.set(key, entry);
    return entry;
  }

  function noteForList(epic: EpicReadResponse, readAt: number, countedBy: ReadonlyMap<string, string>): void {
    const { title, url, tracker, finished, counts, needed, signal, children } = epic;
    const ticketKeys = children === 'unsupported' ? [] : children.map((child) => child.key);
    Object.assign(listedEpic(epic.key), {
      facts: { title, url, tracker, finished, counts, needed, signal, ticketKeys, readAt: epic.readAt }, readAt, countedBy,
    } satisfies ListedEpic);
  }

  /** `resolveProjectTracker` drops the text of a sign-in error; the 502 needs it. */
  function trackerFor(projectKey: string, project: ProjectConfig):
    { tracker: IssueTracker; type: EpicTracker } | { unsupported: true } | { message: string } {
    let buildError: string | undefined;
    const keepingError = <Args extends unknown[], T>(build: (...args: Args) => T) => (...args: Args): T => {
      try {
        return build(...args);
      } catch (error) {
        buildError = classifyTrackerError(error).message;
        throw error;
      }
    };
    const resolved = resolveProjectTracker(projectKey, project, {
      ...deps.projectTracker,
      createTracker: keepingError(deps.projectTracker.createTracker ?? createTracker),
      createJiraTrackerForProject: keepingError(deps.projectTracker.createJiraTrackerForProject ?? createJiraTrackerForProject),
    });
    if (resolved.ok) return { tracker: resolved.tracker, type: resolved.type };
    if (resolved.reason === 'unsupported-tracker') return { unsupported: true };
    return { message: buildError ?? `No issue tracker is configured for project ${projectKey}` };
  }

  /** D-6: a GitHub child's ref names its repository; the other trackers' refs are the keys. */
  function childrenOf(epic: EpicKey, tracker: EpicTracker, issues: readonly Issue[], projects: Projects): EpicChild[] {
    const repos = tracker === 'github' ? deps.gitHubRepos() : [];
    const keyOf = (ref: string): string => {
      const github = tracker === 'github' ? /^(?:([^/#]+)\/([^/#]+))?#(\d+)$/.exec(ref) : null;
      if (!github) return ref.toUpperCase();
      const [, owner, name, number] = github;
      if (!owner) return `${epic.prefix}-${number}`;
      const known = repos.find((repo) => `${repo.owner}/${repo.repo}`.toLowerCase() === `${owner}/${name}`.toLowerCase());
      return known ? `${known.prefix}-${number}` : ref;
    };
    const children = new Map<string, EpicChild>();
    for (const issue of issues.slice(0, MAX_CHILDREN)) {
      const key = keyOf(issue.ref);
      if (key === epic.key || children.has(key)) continue;
      const parsed = parseEpicKey(key);
      const home = parsed ? ticketHomeFor(parsed.key, projects) : null;
      children.set(key, { key, issue, projectKey: home && 'projectKey' in home ? home.projectKey : null });
    }
    return [...children.values()];
  }

  async function readTracker(epic: EpicKey, type: EpicTracker, tracker: IssueTracker, projects: Projects): Promise<TrackerRead | Omit<TrackerFailure, 'at'>> {
    const name = TRACKER_NAMES[type];
    const missing = { status: 404 as const, message: `${name} has no ticket ${epic.key}` };
    const failed = (message: string) => ({ status: 502 as const, message });
    const [issue, children] = await Promise.all([
      settle(name, () => tracker.getIssue(epic.key)),
      settle(name, () => tracker.getChildIssues(epic.key)),
    ]);
    if (!issue.ok) {
      if (!issue.notFound) return failed(issue.message);
      return missing;
    }
    if (!children.ok) return children.notFound ? missing : failed(children.message);
    return {
      tracker: type,
      epic: issue.value,
      children: childrenOf(epic, type, children.value, projects),
      // Jira's client stops at 100 and does not say whether more exist (D-5).
      truncated: children.value.length > MAX_CHILDREN || (type === 'jira' && children.value.length === MAX_CHILDREN),
      at: deps.now(),
    };
  }

  /** Bring the last good answer up to the poller's rows. No I/O. Returns the poller's row of the epic. */
  function follow(epic: EpicKey, held: HeldEpic): PolledIssue | undefined {
    const { good } = held;
    const rows = deps.polledIssues([epic.key, ...(good?.children ?? []).map((child) => child.key)]);
    const own = rows.get(epic.key);
    if (!good) return own;
    const issue = followed(good.epic, own);
    const children = good.children.map((child) => {
      const next = followed(child.issue, rows.get(child.key.toUpperCase()));
      return next === child.issue ? child : { ...child, issue: next };
    });
    const isChanged = children.some((child, index) => child !== good.children[index]);
    if (issue === good.epic && !isChanged) return own;
    // The states are held for one list of children: a new list reads them again.
    held.good = { ...good, epic: issue, children: isChanged ? children : good.children };
    noteEpicFinished(epic.key, issue.state === 'closed');
    return own;
  }

  async function readStates(held: HeldEpic, read: TrackerRead, refresh: boolean): Promise<StatesRead> {
    const kept = held.states;
    if (kept && !refresh && kept.children === read.children && deps.now() - kept.at < STATES_HOLD_MS) return kept;

    const known = read.children.filter((child) => parseIssueId(child.key));
    const issues = Object.fromEntries(known.map(({ key, issue }): [string, TrackerIssueFacts] => {
      const status = trackerStatusOf(read.tracker, issue);
      return [key, { open: issue.state !== 'closed', labels: issue.labels, title: issue.title, ...(status ? { status } : {}) }];
    }));
    const derived = known.length === 0 ? new Map<string, DerivedIssueState>()
      : await deps.loadStates(known.map((child) => child.key), issues).catch((error: unknown) => {
        console.warn(`[epic-read] the derived states could not be read: ${error instanceof Error ? error.message : String(error)}`);
        return new Map<string, DerivedIssueState>();
      });
    const counting = new Map<string, Counting>();
    await withConcurrencyLimit(read.children.filter((child) => parseEpicKey(child.key)).map(({ key }) => async () => {
      counting.set(key, await deps.readCounting(key, derived.get(key)));
    }), COUNTING_CONCURRENCY);
    held.states = { children: read.children, derived, counting, at: deps.now() };
    return held.states;
  }

  /**
   * Search `keys` in rounds, the repositories of `ownProjects` first. Every
   * finished source is shown at once. Never rejects.
   */
  async function runSearch(held: HeldEpic, search: KeySearch, keys: readonly string[], ownProjects: ReadonlySet<string>): Promise<void> {
    const finds = (held.finds ??= new Map());
    const pending = new Set(keys);
    try {
      const own = (source: TicketWorkSource) =>
        Number([source.projectKey, ...(source.sharedProjectKeys ?? [])].some((key) => ownProjects.has(key)));
      const sources = [...await deps.buildSources()].sort((a, b) => own(b) - own(a));
      search.sources = sources.length;
      const current = new Set(sources.map(sourceId));
      for (const id of finds.keys()) if (!current.has(id)) finds.delete(id);

      for (let start = 0; start < keys.length; start += EPIC_KEYS_PER_ROUND) {
        const round = keys.slice(start, start + EPIC_KEYS_PER_ROUND);
        await deps.findWork(round, {
          sources: async () => sources,
          concurrency: SEARCH_CONCURRENCY,
          onProgress: ({ latest }) => {
            if (!latest) return;
            search.finished += 1;
            if (latest.error) search.errors.set(latest.repository, latest.error);
            const { forge, repository, repoPath } = latest;
            const kept = finds.get(sourceId(latest))?.prsByKey ?? new Map<string, TicketPrMatch[]>();
            const missed = new Set(latest.unsearchedKeys);
            for (const [key, prs] of latest.prsByKey) {
              if (missed.has(key)) search.unsearched.add(key);
              // An earlier search's answer for a missed key is better than half of this one's.
              if (!missed.has(key) || !kept.has(key)) kept.set(key, prs);
            }
            finds.set(sourceId(latest), { source: { forge, repository, repoPath }, prsByKey: kept });
          },
        });
        for (const key of round) pending.delete(key);
      }
    } catch (error) {
      search.errors.set('all repositories', classifyTrackerError(error).message);
      for (const key of pending) search.unsearched.add(key);
    } finally {
      search.finishedAt = deps.now();
    }
  }

  /** Start a search when none is held, it is old, a new child appeared, or on refresh. A running one is joined. */
  function ensureSearch(held: HeldEpic, children: readonly EpicChild[], refresh: boolean): void {
    const keys = searchableKeys(children);
    const last = held.search;
    if (keys.length === 0 || (last && last.finishedAt === null)) return;
    if (last && !refresh && deps.now() - last.finishedAt! < SEARCH_HOLD_MS && keys.every((key) => last.asked.has(key))) return;

    const missed = keys.filter((key) => last?.unsearched.has(key));
    const ordered = [...missed, ...keys.filter((key) => !last?.unsearched.has(key))];
    held.search = {
      asked: new Set(ordered), finishedAt: null, sources: 0, rounds: Math.ceil(ordered.length / EPIC_KEYS_PER_ROUND), finished: 0,
      errors: new Map(), unsearched: new Set(),
    };
    const ownProjects = new Set(children.flatMap((child) => (child.projectKey ? [child.projectKey] : [])));
    void runSearch(held, held.search, ordered, ownProjects).catch(() => {});
  }

  function prSearchOf(held: HeldEpic, children: readonly EpicChild[]): EpicPrSearch {
    const unsupportedKeys = children.map((child) => child.key).filter((key) => !parseTicketKey(key));
    const { search } = held;
    if (!search || searchableKeys(children).length === 0) return { state: 'done', done: 0, total: 0, errors: [], unsupportedKeys };
    return {
      state: search.finishedAt === null ? 'running' : 'done',
      done: Math.floor(search.finished / search.rounds),
      total: search.sources,
      errors: [...search.errors].map(([repository, message]) => ({ repository, message })),
      unsupportedKeys,
    };
  }

  /**
   * Put every pull request of a ticket into exactly one list. Overdeck's own
   * comes first, then the operator's answer, then an attached one that names the ticket.
   */
  async function listsOf(
    held: HeldEpic, key: string, counting: Counting | undefined, answers: readonly StoredEpicItem[], attached: readonly EpicAttachment[],
  ): Promise<PullRequestLists> {
    const pullRequests: EpicListedPullRequest[] = (counting?.pullRequests ?? []).map((pr) => ({ ...pr, waits: [] }));
    const found: EpicTicket['found'] = [];
    const mentions: EpicMention[] = [];
    const listed = new Set(pullRequests.map((pr) => pullRequestId(pr.url)));
    const answered = new Set(answers.map((item) => item.target));
    const attachedRefs = new Set(attached.map((item) => item.ref));
    const finds = new Map<string, TicketPrMatch>();
    for (const { source, prsByKey } of held.finds?.values() ?? []) {
      for (const pr of prsByKey.get(key) ?? []) {
        const id = pullRequestId(pr.url);
        if (listed.has(id)) continue;
        if (await deps.isOwnSearchResult(source, pr, counting?.sources ?? [])) {
          listed.add(id);
          pullRequests.push({ ...countingFromSearch(pr), waits: [] });
          continue;
        }
        if (answered.has(id)) {
          finds.set(id, pr);
          continue;
        }
        if (attachedRefs.has(id)) continue;
        listed.add(id);
        const mention: EpicMention = {
          url: pr.url, repository: source.repository, number: pr.number, title: pr.title, state: pr.state, headRef: pr.headRef, author: pr.author,
          matchedBy: pr.matchedBy,
        };
        if (pr.matchedBy.includes('branch') || pr.matchedBy.includes('title')) found.push({ ...mention, confirmed: false });
        else mentions.push(mention);
      }
    }

    // An answer holds whether or not a search has found the pull request.
    const leftOut: EpicTicket['leftOut'] = [];
    await Promise.all(answers.map(async ({ id: itemId, kind, target, snapshot }) => {
      const ref = parsePullRequestRefText(target ?? '');
      if (!ref || listed.has(target!)) return;
      if (kind === 'confirmed') {
        pullRequests.push({ ...await deps.readConfirmed(ref, snapshot), itemId, waits: [] });
        return;
      }
      const find = finds.get(target!);
      leftOut.push({
        ...pullRequestPreview(target!, snapshot),
        ...(find ? { title: find.title, state: find.state, headRef: find.headRef, author: find.author ?? snapshot?.author ?? null } : {}),
        itemId,
      });
    }));
    for (const { id: itemId, ref, pullRequest } of attached) {
      if (!listed.has(ref) && !answered.has(ref)) pullRequests.push({ ...pullRequest, itemId, waits: [] });
    }
    return { pullRequests: newestFirst(pullRequests), found, mentions, leftOut };
  }

  function ticketOf(child: EpicChild, tracker: EpicTracker, states: StatesRead, lists: PullRequestLists, overlay: EpicOverlay): EpicTicket {
    const { key, issue, projectKey } = child;
    const derived = states.derived.get(key);
    const status = trackerStatusOf(tracker, issue);
    const marks = overlay.marksOf(subjectOf(key));
    // Only `agentLive` proves an agent: a leftover branch derives `working` too (PAN-7130).
    const agentLive = derived?.agentLive === true;
    const { state, text } = epicTicketState({
      trackerName: TRACKER_NAMES[tracker],
      tracker: status === null ? null : {
        done: issue.state === 'closed',
        cancelled: issue.canonicalState === 'canceled',
        started: issue.state === 'in_progress' || issue.state === 'in_review',
        status,
      },
      // Found pull requests and mentions decide nothing.
      pullRequests: lists.pullRequests.map((pr) => ({ ...pr, waiting: pr.waits.some((wait) => !wait.done) })),
      agentLive,
      overdeckReady: derived?.state === 'ready',
      attention: derived?.attention,
      waitsForDockerRoom: derived?.workStart?.waitsFor === 'docker-network',
      ...(marks.replaced ? { replacedBy: marks.replaced.by } : {}),
    });
    return {
      key, title: issue.title, url: issue.url, projectKey, trackerStatus: status, assignee: issue.assignee ?? null,
      state, stateText: text, agentLive,
      ...lists, pullRequestsIncomplete: states.counting.get(key)?.incomplete ?? false,
      ...marks,
    };
  }

  /** The lists of all tickets first, then what is attached to none, then the waits, which name a ticket from the lists. */
  async function answer(epic: EpicKey, held: HeldEpic, read: TrackerRead, { refresh, search }: ReadOptions, staleReason?: string): Promise<EpicReadResponse> {
    if (search) ensureSearch(held, read.children, refresh);
    const states = await readStates(held, read, refresh);
    const answers = deps.listAnswers(read.children.map((child) => subjectOf(child.key)));
    const overlay = loadEpicOverlay(epic.key, deps.listEpicItems);
    const lists = await Promise.all(read.children.map(({ key }) => {
      const subject = subjectOf(key);
      return listsOf(held, key, states.counting.get(key), answers.filter((item) => item.subject === subject), overlay.attachedTo(subject));
    }));

    const countedBy = new Map<string, string>();
    lists.forEach(({ pullRequests }, index) => {
      for (const { url } of pullRequests) if (!countedBy.has(pullRequestId(url))) countedBy.set(pullRequestId(url), read.children[index]!.key);
    });
    const waits = waitsBySubject(overlay, deps.deployProofs, (ref, snapshot) => countedBy.get(ref) ?? deps.ticketNamedBy(snapshot));
    const attached = looseAttachments(overlay, waits, countedBy);
    const attachedIds = new Set(attached.map((item) => pullRequestId(item.pullRequest.url)));

    const children = read.children.map((child, index) => {
      const { pullRequests, found, mentions, leftOut } = lists[index]!;
      return ticketOf(child, read.tracker, states, {
        pullRequests: pullRequests.map((pr) => ({
          ...pr,
          waits: waits.get(pullRequestId(pr.url)) ?? [],
          ...(isReadyToMerge(pr, states.derived.get(child.key)?.state === 'ready') ? { ready: true as const } : {}),
        })),
        found,
        mentions: mentions.filter((pr) => !attachedIds.has(pullRequestId(pr.url))),
        leftOut,
      }, overlay);
    });
    held.pairs = pairsOf(children, new Set(overlay.attachments.map((item) => item.id)));

    const finished = read.epic.state === 'closed';
    const needed = epicCounts(children.filter((ticket) => !ticket.optional && !ticket.replaced).map((ticket) => ticket.state));
    const response: EpicReadResponse = {
      key: epic.key,
      tracker: read.tracker,
      title: read.epic.title,
      url: read.epic.url,
      trackerStatus: trackerStatusOf(read.tracker, read.epic),
      finished,
      children,
      childrenTruncated: read.truncated,
      counts: epicCounts(children.map((child) => child.state)),
      needed,
      signal: epicSignal({ finished, needed, states: [...children, ...attached].map((item) => item.state) }),
      kept: overlay.kept,
      attached,
      foundCount: children.reduce((sum, child) => sum + child.found.length, 0),
      prSearch: prSearchOf(held, read.children),
      readAt: new Date(read.at).toISOString(),
      stale: staleReason !== undefined,
      ...(staleReason !== undefined ? { staleReason } : {}),
    };
    noteForList(response, read.at, countedBy);
    return response;
  }

  function unsupportedAnswer(epic: EpicKey): EpicReadResponse {
    const overlay = loadEpicOverlay(epic.key, deps.listEpicItems);
    const waits = waitsBySubject(overlay, deps.deployProofs, (_ref, snapshot) => deps.ticketNamedBy(snapshot));
    const attached = looseAttachments(overlay, waits, new Map());
    const none = epicCounts([]);
    const at = deps.now();
    const response: EpicReadResponse = {
      key: epic.key, tracker: 'gitlab', title: null, url: null, trackerStatus: null, finished: false,
      children: 'unsupported', childrenTruncated: false, counts: none, needed: none,
      signal: epicSignal({ finished: false, needed: none, states: attached.map((item) => item.state) }),
      kept: overlay.kept, attached, foundCount: 0,
      prSearch: { state: 'done', done: 0, total: 0, errors: [], unsupportedKeys: [] },
      readAt: new Date(at).toISOString(), stale: false,
    };
    noteForList(response, at, new Map());
    return response;
  }

  async function run(epic: EpicKey, held: HeldEpic, project: { key: string; config: ProjectConfig }, projects: Projects, options: ReadOptions): Promise<EpicReadResult> {
    const { refresh, search: isPage } = options;
    const age = (at: number) => deps.now() - at;
    const isOpened = isPage && (held.pageAt === undefined || age(held.pageAt) >= OPENED_AFTER_MS);
    if (isPage) held.pageAt = deps.now();
    // Before `follow` brings the answer up to the row.
    const seen = held.good?.epic.updatedAt ?? '';
    const row = follow(epic, held);
    const mark = rowMark(row);
    // A row that only caught up with what the tracker answered is no change.
    const [, total] = (held.askedAtRow ?? '').split(' ');
    const isChanged = held.owed === true || row !== undefined && mark !== held.askedAtRow
      && (!(Date.parse(row.updatedAt) <= Date.parse(seen)) || (total !== undefined && Number(total) !== (row.subIssues ?? 0)));
    const isHeld = !refresh && (held.failure
      ? age(held.failure.at) < TRACKER_FAILURE_HOLD_MS
      : held.good !== undefined && !isChanged && age(held.good.at) < (isOpened ? OPENED_AFTER_MS : TRACKER_HOLD_MS));
    // Low-data mode sends no background read: the last answer stays, and follows the poller.
    const isPostponed = !isHeld && !refresh && !isOpened && held.good !== undefined && !held.failure && isLowData();
    if (isPostponed) held.owed = true;
    if (!isHeld && !isPostponed) {
      const built = trackerFor(project.key, project.config);
      if ('unsupported' in built) return { ok: true, epic: unsupportedAnswer(epic) };
      const read = 'message' in built
        ? { status: 502 as const, message: built.message }
        // A person waits for a page that opens; what an open page reads by itself is background work.
        : await withNetworkLane(refresh || isOpened ? 'foreground' : 'background', () => readTracker(epic, built.type, built.tracker, projects));
      if ('status' in read) {
        held.failure = { ...read, at: deps.now() };
        listedEpic(epic.key).failedAt = held.failure.at;
      } else {
        held.good = read;
        held.failure = undefined;
        held.askedAtRow = mark;
        held.owed = false;
        listedEpic(epic.key).failedAt = undefined;
        noteEpicFinished(epic.key, read.epic.state === 'closed');
      }
    }

    const { failure, good } = held;
    if (!failure) return { ok: true, epic: await answer(epic, held, good!, options) };
    return {
      ok: false,
      status: failure.status,
      body: {
        error: failure.message,
        ...(failure.status === 502 && good ? { lastGood: await answer(epic, held, good, options, failure.message) } : {}),
      },
    };
  }

  /** Read one epic by any ticket key. Never waits for the key search. */
  async function read(text: string, { refresh = false, search = true }: Partial<ReadOptions> = {}): Promise<EpicReadResult> {
    const epic = parseEpicKey(text);
    if (!epic) return { ok: false, status: 400, body: { error: 'Invalid ticket key' } };
    const projects = await deps.listProjects();
    const home = epicProjectFor(epic.prefix, projects);
    if ('error' in home) return { ok: false, status: 404, body: { error: home.error } };
    const project = projects.find((candidate) => candidate.key === home.projectKey)!;

    const held = heldEpic(epic.key);
    // A refresh does not join a read that may answer from the holds, nor a read
    // with a search one without; it follows that read.
    while (held.flight && ((refresh && !held.flight.refresh) || (search && !held.flight.search))) await held.flight.result.catch(() => {});
    if (held.flight) return held.flight.result;
    const result = run(epic, held, project, projects, { refresh, search }).finally(() => {
      held.flight = undefined;
      // The page's next request comes 30 s after this answer, however long it took.
      if (search) held.pageAt = deps.now();
    });
    held.flight = { refresh, search, result };
    return result;
  }

  /** The pairs of an epic's last answer; null when it was not answered since boot. No I/O. */
  function candidates(epicKey: string): EpicCandidates | null {
    const held = epics.get(epicKey);
    if (!held?.pairs) return null;
    const searching = held.search ? held.search.finishedAt === null : searchableKeys(held.good?.children ?? []).length > 0;
    return { searching, pairs: held.pairs };
  }

  /** Read one epic for the list, unless its last read is recent enough. */
  function readForList(key: string, entry: ListedEpic): void {
    const isRecent = entry.failedAt !== undefined
      ? deps.now() - entry.failedAt < LIST_RETRY_MS
      : entry.readAt !== undefined && deps.now() - entry.readAt < LIST_READ_EVERY_MS;
    if (isRecent || entry.reading) return;
    entry.reading = true;
    void listLimiter(() => read(key, { search: false }))
      .then((result) => { if (!result.ok) entry.failedAt = deps.now(); })
      .catch((error: unknown) => {
        entry.failedAt = deps.now();
        console.warn(`[epic-read] ${key} could not be read for the list: ${error instanceof Error ? error.message : String(error)}`);
      })
      .finally(() => { entry.reading = false; });
  }

  /** The kept epics, newest first, from memory and the table. The waits are complete also before the first read. */
  function list(): EpicListResponse {
    const kept = deps.listKept();
    const keptKeys = new Set(kept.map((item) => item.epicKey));
    for (const key of listed.keys()) if (!keptKeys.has(key)) listed.delete(key);
    return {
      epics: kept.map(({ id, epicKey: key }): EpicSummary => {
        const entry = listedEpic(key);
        readForList(key, entry);
        const waits = waitsBySubject(loadEpicOverlay(key, deps.listEpicItems), deps.deployProofs, (ref, snapshot) =>
          entry.countedBy?.get(ref) ?? deps.ticketNamedBy(snapshot));
        const unread = { title: null, url: null, tracker: null, finished: null, counts: null, needed: null, signal: null, ticketKeys: null, readAt: null };
        return { key, id, ...(entry.facts ?? unread), waits: [...waits.values()].flat() };
      }),
    };
  }

  return { read, list, candidates };
}

/** The dashboard's one reader; its holds live as long as the server. */
export const epicReader = createEpicReader();
export const readEpic = epicReader.read;
