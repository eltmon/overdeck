/**
 * What is in an epic, and where each ticket stands (PAN-7137). The reader
 * behind `GET /api/epics/:key`.
 *
 * It joins the tracker's children, Overdeck's derived state and the pull
 * requests that count for each ticket; `epicTicketState` decides from those.
 * Nothing is written: every result is held in memory and a restart drops it.
 *
 * Holds, per epic: the tracker read 60 s, or 15 s after a failure; the derived
 * states and counting pull requests 15 s. All reads of one epic share one
 * flight. A tracker failure answers 502 with the last good answer, when there
 * is one, marked stale.
 */
import { Effect } from 'effect';
import type { DerivedIssueState, EpicReadError, EpicReadResponse, EpicTicket, EpicTracker } from '@overdeck/contracts';

import { withConcurrencyLimit } from '../../../lib/concurrency.js';
import { epicCounts, epicTicketState } from '../../../lib/epics/epic-state.js';
import { parseIssueId } from '../../../lib/issue-id.js';
import type { TrackerIssueFacts } from '../../../lib/overdeck/derived-issue-state.js';
import { readStoredMergedPrs } from '../../../lib/overdeck/stored-merged-prs.js';
import { listProjectsAsync, type ProjectConfig } from '../../../lib/projects.js';
import { parseTicketKey } from '../../../lib/tickets/ticket-key.js';
import { ticketHomeFor } from '../../../lib/tickets/ticket-work-search.js';
import { parseGitHubRepos } from '../../../lib/tracker-utils.js';
import { createJiraTrackerForProject, createTracker } from '../../../lib/tracker/factory.js';
import type { AnyTrackerError, Issue, IssueTracker } from '../../../lib/tracker/interface.js';
import { loadIssueStatesForIssues } from './derived-issue-state.js';
import { readCountingPullRequests } from './epic-pull-requests.js';
import { classifyTrackerError, resolveProjectTracker, TRACKER_TIMEOUT, type ProjectTrackerDeps } from './project-tracker.js';

const TRACKER_HOLD_MS = 60_000;
const TRACKER_FAILURE_HOLD_MS = 15_000;
const STATES_HOLD_MS = 15_000;
const MAX_EPICS = 50;
const MAX_CHILDREN = 100;
const COUNTING_CONCURRENCY = 8;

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
  loadStates: (keys: readonly string[], issues: Record<string, TrackerIssueFacts>) => Promise<Map<string, DerivedIssueState>>;
  readCounting: (key: string, derived: DerivedIssueState | undefined) => ReturnType<typeof readCountingPullRequests>;
}

const liveDeps: EpicReadDeps = {
  now: () => Date.now(),
  listProjects: listProjectsAsync,
  projectTracker: {},
  gitHubRepos: parseGitHubRepos,
  loadStates: (keys, issues) => loadIssueStatesForIssues(keys, { issues, readStoredMergedPrs }),
  readCounting: (key, derived) => readCountingPullRequests(key, derived),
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

/** Everything held for one epic. */
interface HeldEpic {
  good?: TrackerRead;
  failure?: TrackerFailure;
  states?: StatesRead;
  flight?: { refresh: boolean; result: Promise<EpicReadResult> };
}

interface EpicKey {
  key: string;
  prefix: string;
}

function parseEpicKey(text: string): EpicKey | null {
  const ticket = parseTicketKey(text);
  if (ticket) return ticket;
  const issue = parseIssueId(text.trim());
  return issue?.format === 'rally' ? { key: issue.raw.toUpperCase(), prefix: issue.prefix } : null;
}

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

export function createEpicReader(overrides: Partial<EpicReadDeps> = {}) {
  const deps: EpicReadDeps = { ...liveDeps, ...overrides };
  /** Least recently used first. */
  const epics = new Map<string, HeldEpic>();

  function heldEpic(key: string): HeldEpic {
    const held = epics.get(key) ?? {};
    epics.delete(key);
    epics.set(key, held);
    if (epics.size > MAX_EPICS) epics.delete(epics.keys().next().value!);
    return held;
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
      const home = parsed ? ticketHomeFor(parsed.prefix, projects) : null;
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
      // Two clients report any failure of getIssue as "not found". For Rally nothing
      // tells them apart (D-21); for Linear the child read does.
      if (type === 'rally') return failed(`Rally has no ticket ${epic.key}, or it could not be reached`);
      if (type === 'linear' && children.ok) return failed(`Linear did not answer for ${epic.key}`);
      if (type === 'linear' && !children.ok && !children.notFound) return failed(children.message);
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

  function ticketOf(child: EpicChild, tracker: EpicTracker, states: StatesRead): EpicTicket {
    const { key, issue, projectKey } = child;
    const derived = states.derived.get(key);
    const counting = states.counting.get(key);
    const pullRequests = counting?.pullRequests ?? [];
    const status = trackerStatusOf(tracker, issue);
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
      pullRequests,
      agentLive,
      overdeckReady: derived?.state === 'ready',
      attention: derived?.attention,
    });
    return {
      key, title: issue.title, url: issue.url, projectKey, trackerStatus: status, assignee: issue.assignee ?? null,
      state, stateText: text, agentLive,
      pullRequests, pullRequestsIncomplete: counting?.incomplete ?? false,
      found: [], mentions: [],
    };
  }

  async function answer(epic: EpicKey, held: HeldEpic, read: TrackerRead, refresh: boolean, staleReason?: string): Promise<EpicReadResponse> {
    const states = await readStates(held, read, refresh);
    const children = read.children.map((child) => ticketOf(child, read.tracker, states));
    return {
      key: epic.key,
      tracker: read.tracker,
      title: read.epic.title,
      url: read.epic.url,
      trackerStatus: trackerStatusOf(read.tracker, read.epic),
      finished: read.epic.state === 'closed',
      children,
      childrenTruncated: read.truncated,
      counts: epicCounts(children.map((child) => child.state)),
      foundCount: children.reduce((sum, child) => sum + child.found.length, 0),
      prSearch: { state: 'done', done: 0, total: 0, errors: [], unsupportedKeys: [] },
      readAt: new Date(read.at).toISOString(),
      stale: staleReason !== undefined,
      ...(staleReason !== undefined ? { staleReason } : {}),
    };
  }

  function unsupportedAnswer(epic: EpicKey): EpicReadResponse {
    return {
      key: epic.key, tracker: 'gitlab', title: null, url: null, trackerStatus: null, finished: false,
      children: 'unsupported', childrenTruncated: false, counts: epicCounts([]), foundCount: 0,
      prSearch: { state: 'done', done: 0, total: 0, errors: [], unsupportedKeys: [] },
      readAt: new Date(deps.now()).toISOString(), stale: false,
    };
  }

  async function run(epic: EpicKey, held: HeldEpic, project: { key: string; config: ProjectConfig }, projects: Projects, refresh: boolean): Promise<EpicReadResult> {
    const age = (at: number) => deps.now() - at;
    const isHeld = !refresh && (held.failure
      ? age(held.failure.at) < TRACKER_FAILURE_HOLD_MS
      : held.good !== undefined && age(held.good.at) < TRACKER_HOLD_MS);
    if (!isHeld) {
      const built = trackerFor(project.key, project.config);
      if ('unsupported' in built) return { ok: true, epic: unsupportedAnswer(epic) };
      const read = 'message' in built
        ? { status: 502 as const, message: built.message }
        : await readTracker(epic, built.type, built.tracker, projects);
      if ('status' in read) {
        held.failure = { ...read, at: deps.now() };
      } else {
        held.good = read;
        held.failure = undefined;
      }
    }

    const { failure, good } = held;
    if (!failure) return { ok: true, epic: await answer(epic, held, good!, refresh) };
    return {
      ok: false,
      status: failure.status,
      body: {
        error: failure.message,
        ...(failure.status === 502 && good ? { lastGood: await answer(epic, held, good, refresh, failure.message) } : {}),
      },
    };
  }

  /** Read one epic by any ticket key. Never waits for the key search. */
  async function read(text: string, options: { refresh?: boolean } = {}): Promise<EpicReadResult> {
    const epic = parseEpicKey(text);
    if (!epic) return { ok: false, status: 400, body: { error: 'Invalid ticket key' } };
    const projects = await deps.listProjects();
    const home = ticketHomeFor(epic.prefix, projects);
    if ('error' in home) return { ok: false, status: 404, body: { error: home.error } };
    const project = projects.find((candidate) => candidate.key === home.projectKey)!;

    const refresh = options.refresh === true;
    const held = heldEpic(epic.key);
    // A refresh does not join a read that may answer from the holds; it follows it.
    while (refresh && held.flight && !held.flight.refresh) await held.flight.result.catch(() => {});
    if (held.flight) return held.flight.result;
    const result = run(epic, held, project, projects, refresh).finally(() => { held.flight = undefined; });
    held.flight = { refresh, result };
    return result;
  }

  return { read };
}

/** The dashboard's one reader; its holds live as long as the server. */
export const readEpic = createEpicReader().read;
